'use strict';

const STORAGE_KEY = 'socrates-v02-sessions';
const ID_KEY = 'socrates-v02-id';
const MAX_TURNS = 8;
const REQUEST_TIMEOUT_MS = 90_000;

const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
}[char]));

function makeId() {
    if (window.crypto?.randomUUID) {
        return window.crypto.randomUUID().replace(/-/g, '');
    }
    return `sc-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`;
}

function readStorage(key, fallback) {
    try {
        const value = localStorage.getItem(key);
        return value === null ? fallback : value;
    } catch {
        return fallback;
    }
}

function writeStorage(key, value) {
    try {
        localStorage.setItem(key, value);
    } catch {
        toast('Браузер не разрешил сохранить локальную историю. Текущий диалог останется доступен до закрытия страницы.');
    }
}

const anonymousId = readStorage(ID_KEY, makeId());
writeStorage(ID_KEY, anonymousId);

let sessions = [];
try {
    sessions = JSON.parse(readStorage(STORAGE_KEY, '[]'));
    if (!Array.isArray(sessions)) sessions = [];
} catch {
    sessions = [];
}

let importedSessions = [];
let state = null;
let pending = false;
let serverAvailable = false;
let serverMode = 'demo';
let retryLocked = false;
let pendingRequestId = null;
let pendingRequestText = null;

class ClientError extends Error {
    constructor(message, options = {}) {
        super(message);
        this.name = 'ClientError';
        this.status = options.status ?? 0;
        this.code = options.code ?? '';
        this.retryable = Boolean(options.retryable);
        this.ambiguous = Boolean(options.ambiguous);
    }
}

function toast(message) {
    $('#hint').textContent = message || '';
}

function getTopic() {
    return D.cards.find((card) => card.id === $('#topic').value) || D.cards[0];
}

function renderSidebar() {
    const card = getTopic();

    $('#topicSector').textContent = card.sector_label;
    $('#topicName').textContent = card.title;
    $('#topicQuestion').textContent = card.discussion_question;
    $('#topicIntro').textContent = card.learn.intro;
    $('#themeExample').textContent = card.learn.example;
    $('#themeTension').textContent = card.learn.tension;
    $('#chosenQuestion').textContent = card.discussion_question;

    $('#concepts').innerHTML = card.concepts.map((concept) => `
        <div class="concept">
            <b>${escapeHtml(concept.term)}</b>
            <p>${escapeHtml(concept.definition)}</p>
            <p class="example"><strong>Например:</strong> ${escapeHtml(concept.example)}</p>
        </div>
    `).join('');
}

function addMessage(role, text, style = '') {
    const message = document.createElement('div');
    message.className = `msg ${role === 'Вы' ? 'me' : style}`.trim();

    if (role === 'Собеседник') {
        message.classList.add('bot-quote');
    }
    if (style === 'intro') {
        message.classList.add('intro-quote');
    }

    const author = document.createElement('b');
    author.textContent = role === 'Собеседник' ? 'СОБЕСЕДНИК' : role;

    const content = document.createElement('span');
    content.textContent = String(text ?? '');

    message.append(author, content);
    $('#messages').append(message);
    $('#messages').scrollTop = $('#messages').scrollHeight;
}

function renderConversation(messages) {
    $('#messages').replaceChildren();

    messages.forEach((message, index) => {
        if (message.kind === 'feedback') return;

        const role = message.role === 'user' ? 'Вы' : 'Собеседник';
        addMessage(role, message.text, index === 0 ? 'intro' : '');
    });
}

function setProgress() {
    const count = state?.count ?? 0;
    const finished = Boolean(state?.finished);

    $('#stepName').textContent = finished
        ? 'Беседа завершена'
        : `Реплики: ${count} из ${MAX_TURNS}`;

    $('#stepBars').replaceChildren();

    for (let index = 0; index < MAX_TURNS; index += 1) {
        const bar = document.createElement('div');
        bar.className = index < count ? 'done' : index === count && !finished ? 'current' : '';
        bar.setAttribute('aria-label', `Реплика ${index + 1}`);
        $('#stepBars').append(bar);
    }

    if (state?.reverseActive) {
        $('#stepName').textContent = 'Второй раунд · Вы ведёте разговор';
        $('#stepBars').replaceChildren();
        $('#progrInfo').textContent = 'Теперь вы задаёте вопросы, уточняете ответы и проверяете аргументы собеседника.';
    } else if (finished) {
        $('#progrInfo').textContent = 'Вы можете посмотреть итог беседы или начать новый разговор.';
    } else {
        $('#progrInfo').textContent = 'Разговор развивается по вашим ответам. Можно начать с короткой мысли и завершить беседу в любой момент.';
    }
}

function setControls() {
    const reverseActive = Boolean(state?.reverseActive);
    const active = Boolean(state) && (
        reverseActive ? !state.reverseClosed : !state.finished
    );

    $('#answer').disabled = !active || pending || retryLocked;
    $('#send').disabled = !active || pending;
    $('#skip').disabled = !active || pending || retryLocked;
    $('#end').disabled = !active || pending || reverseActive || !state?.count;
    $('#start').disabled = pending;

    $('#skip').classList.toggle('hidden', reverseActive);
    $('#end').classList.toggle('hidden', reverseActive);
    $('#finishReverse').classList.toggle('hidden', !reverseActive || state?.reverseClosed);
    $('#finishReverse').disabled = !active || pending;

    $('#answer').placeholder = reverseActive
        ? 'Ваш вопрос, уточнение или возражение…'
        : retryLocked
            ? 'Отправка не подтверждена. Повторите отправку того же текста.'
            : 'Начните с того, что думаете сейчас. Можно коротко…';

    $('#send').textContent = retryLocked
        ? 'Повторить отправку'
        : reverseActive
            ? 'Задать вопрос'
            : 'Отправить';

    $('#skip').textContent = 'Нужна подсказка';
}

function statusMessageFor(status) {
    const messages = {
        400: 'Не удалось прочитать сообщение. Проверьте текст и попробуйте ещё раз.',
        401: 'Не удалось подтвердить доступ. Обновите страницу и войдите снова.',
        403: 'У вас нет доступа к этому действию.',
        404: 'Нужный раздел не найден. Обновите страницу.',
        409: 'Состояние беседы изменилось. Обновите страницу и попробуйте снова.',
        410: 'Эта беседа больше недоступна. Начните новый разговор.',
        413: 'Сообщение слишком большое. Сократите текст и попробуйте снова.',
        429: 'Слишком много запросов. Подождите немного и повторите попытку.',
        500: 'Что-то пошло не так на сервере. Попробуйте ещё раз.',
        502: 'Не удалось получить ответ от собеседника. Попробуйте ещё раз.',
        503: 'Собеседник временно недоступен. Попробуйте немного позже.',
        504: 'Ответ задерживается. Попробуйте повторить отправку.',
    };

    return messages[status] || 'Не удалось выполнить действие. Попробуйте ещё раз.';
}

async function requestJson(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);
    let response;

    try {
        response = await fetch(url, {
            ...options,
            signal: controller.signal,
        });
    } catch (error) {
        const timedOut = error?.name === 'AbortError';
        throw new ClientError(
            timedOut
                ? 'Ответ задерживается. Повторите отправку того же текста — система проверит, не был ли он уже обработан.'
                : 'Не удалось связаться с сервером. Проверьте соединение и повторите попытку.',
            { ambiguous: true, retryable: true },
        );
    } finally {
        window.clearTimeout(timeoutId);
    }

    let data;
    try {
        data = await response.json();
    } catch {
        throw new ClientError(
            'Сервер вернул неполный ответ. Повторите отправку того же текста.',
            { status: response.status, ambiguous: true, retryable: true },
        );
    }

    if (!response.ok || data.error) {
        throw new ClientError(data.error || statusMessageFor(response.status), {
            status: response.status,
            code: data.code,
            retryable: data.retryable,
            ambiguous: Boolean(data.retryable),
        });
    }

    return data;
}

function apiCall(route, body, timeoutMs = REQUEST_TIMEOUT_MS) {
    return requestJson(`/api/${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    }, timeoutMs);
}

async function probeServer() {
    try {
        const result = await requestJson('/api/topics', { method: 'GET' }, 5000);
        serverAvailable = true;
        serverMode = result.mode || 'demo';
    } catch {
        serverAvailable = false;
        serverMode = 'demo';
    }
}

function resetRetryState() {
    retryLocked = false;
    pendingRequestId = null;
    pendingRequestText = null;
}

async function start() {
    if (pending) return;

    if (state && !state.finished && state.count > 0) {
        const confirmed = window.confirm('Начать новый диалог? Текущая беседа не будет включена в завершённые результаты.');
        if (!confirmed) return;
    }

    pending = true;
    setControls();
    toast('');

    const card = getTopic();

    state = {
        id: makeId(),
        studentId: anonymousId,
        topicId: card.id,
        topic: card.title,
        question: card.discussion_question,
        at: new Date().toISOString(),
        timepoint: $('#timepoint').value,
        messages: [],
        answers: [],
        reverseTurns: [],
        reverseActive: false,
        reverseClosed: false,
        finished: false,
        count: 0,
        mode: 'local-demo',
        serverId: null,
    };

    resetRetryState();
    $('#messages').replaceChildren();
    $('#feedbackBox').classList.add('hidden');
    $('#feedbackBox').replaceChildren();
    $('#reverseCta').classList.add('hidden');
    $('#reverseStatus').classList.add('hidden');
    $('#reverseStatus').textContent = '';
    $('#dialogTitle').textContent = card.title;
    $('#answer').value = '';
    $('#counter').textContent = '0';

    try {
        if (!serverAvailable) {
            await probeServer();
        }

        if (serverAvailable) {
            const result = await apiCall('start', { topic_id: card.id }, 15000);
            state.serverId = result.session_id;
            state.mode = result.mode || serverMode;
            state.count = result.count || 0;
            state.messages = result.messages || [];
            renderConversation(state.messages);

            if (state.mode !== 'live') {
                toast('Сейчас включён демонстрационный режим: ответы шаблонные, языковая модель не подключена.');
            }
        } else {
            const opening = `Давайте начнём с вопроса.\n\n${card.discussion_question}\n\nМожно ответить коротко — с первого впечатления, сомнения или примера.`;
            state.messages.push({ role: 'assistant', text: opening });
            addMessage('Собеседник', opening, 'intro');
            toast('Сервер недоступен. Открыт локальный демонстрационный режим без языковой модели.');
        }
    } catch (error) {
        state = null;
        toast(error.message || 'Не удалось начать беседу. Обновите страницу и попробуйте снова.');
    } finally {
        pending = false;
        setProgress();
        setControls();
        renderSidebar();
    }
}

function localDemoResponse(turnNumber) {
    const responses = [
        'Понял вашу мысль. Что в ней для вас самое важное? Можно пояснить на простом примере.',
        'А если посмотреть на это с другой стороны: какое ещё объяснение здесь возможно?',
        'Какой пример лучше всего поддерживает вашу мысль? Что именно он позволяет увидеть?',
        'Попробуем проверить границы этой идеи. В какой ситуации она могла бы не сработать?',
        'Как вам кажется, после этого обсуждения исходную мысль стоит уточнить или вы бы оставили её без изменений?',
        'Если перенести рассуждение в другой культурный контекст, сохранится ли ваш вывод?',
        'Что в разговоре оказалось для вас самым убедительным, а что осталось под вопросом?',
        'Спасибо. На этом можно остановиться и подвести итог нашей беседы.',
    ];

    return responses[Math.min(turnNumber - 1, responses.length - 1)];
}

function rememberMessage(role, text, extra = {}) {
    state.messages.push({ role, text, ...extra });
}

function latestAssistantMessage(result) {
    return [...(result.messages || [])]
        .reverse()
        .find((message) => message.role === 'assistant' && message.kind !== 'feedback');
}

async function send() {
    if (state?.reverseActive) {
        return sendReverse();
    }
    if (!state || state.finished || pending) return;

    const text = $('#answer').value.trim();
    if (!text) {
        toast('Напишите хотя бы одну мысль. Можно ответить коротко.');
        return;
    }
    if (text.length > 2500) {
        toast('Сократите сообщение до 2500 символов.');
        return;
    }

    if (retryLocked && text !== pendingRequestText) {
        toast('Сначала повторите отправку предыдущей реплики или начните новый диалог.');
        return;
    }

    pendingRequestId ||= makeId();
    pendingRequestText ||= text;

    pending = true;
    setControls();
    toast('Собеседник готовит ответ…');

    let finishAfterReply = false;

    try {
        let reply;

        if (state.serverId) {
            const result = await apiCall('chat', {
                session_id: state.serverId,
                text,
                request_id: pendingRequestId,
            });
            const assistantMessage = latestAssistantMessage(result);

            if (!assistantMessage?.text) {
                throw new ClientError(
                    'Ответ не удалось подтвердить. Повторите отправку того же текста.',
                    { ambiguous: true, retryable: true },
                );
            }

            reply = assistantMessage.text;
            state.count = result.count ?? state.count + 1;
        } else {
            state.count += 1;
            reply = localDemoResponse(state.count);
        }

        rememberMessage('user', text);
        rememberMessage('assistant', reply);
        state.answers.push({ turn: state.count, text });
        addMessage('Вы', text);
        addMessage('Собеседник', reply);

        if ($('#answer').value.trim() === text) {
            $('#answer').value = '';
            $('#counter').textContent = '0';
        }

        resetRetryState();
        finishAfterReply = state.count >= MAX_TURNS;
        setProgress();
        toast(finishAfterReply ? 'Достигнута рекомендуемая длина беседы. Готовим итог…' : '');
    } catch (error) {
        if (error.ambiguous || error.retryable) {
            retryLocked = true;
            pendingRequestText = text;
            toast('Не удалось подтвердить, обработана ли реплика. Нажмите «Повторить отправку»: повтор с тем же идентификатором не создаст дубль.');
        } else {
            resetRetryState();
            toast(error.message || 'Не удалось отправить сообщение. Попробуйте ещё раз.');
        }
    } finally {
        pending = false;
        setProgress();
        setControls();
    }

    if (finishAfterReply) {
        await finish(false);
    }
}

async function requestHint() {
    if (!state || state.finished || pending || retryLocked) return;

    if ($('#answer').value.trim()) {
        toast('Сначала отправьте написанную реплику. Затем можно будет попросить подсказку.');
        return;
    }

    $('#answer').value = 'Мне пока сложно начать. Помогите разобраться с вопросом на простом примере.';
    $('#counter').textContent = String($('#answer').value.length);
    await send();
}

function normalize(text) {
    return String(text || '').toLowerCase().replace(/ё/g, 'е');
}

function tokens(text) {
    return normalize(text).match(/[а-яa-z]{3,}/g) || [];
}

function termMatches(text, term) {
    const normalizedText = normalize(text);
    const normalizedTerm = normalize(term);
    if (!normalizedTerm) return false;

    if (normalizedTerm.includes(' ')) {
        return normalizedText.includes(normalizedTerm);
    }

    const root = normalizedTerm.length >= 7
        ? normalizedTerm.slice(0, -2)
        : normalizedTerm;

    return tokens(normalizedText).some((word) => word.startsWith(root));
}

function safeDivide(numerator, denominator) {
    return denominator ? numerator / denominator : 0;
}

function analyzeText(text) {
    const words = tokens(text);
    const sentences = String(text).split(/[.!?]+/).map((part) => part.trim()).filter(Boolean);
    const hits = D.lexicon.filter((item) => termMatches(text, item.term));

    const components = D.lexComponents.map((component) => {
        const componentHits = hits.filter((item) => item.component === component);
        return {
            name: component,
            count: componentHits.length,
            unique: [...new Set(componentHits.map((item) => item.term))].length,
        };
    });

    const abstractHits = hits.filter((item) => item.component !== 'Наследие и объекты').length;
    const markers = [
        'потому что', 'поскольку', 'следовательно', 'поэтому', 'однако',
        'но ', 'если ', 'таким образом', 'это означает', 'с одной стороны',
        'с другой стороны', 'например', 'причина', 'влияет', 'приводит',
    ];

    const markerCount = markers.filter((marker) => normalize(text).includes(marker)).length;
    const interpretedSentences = sentences.filter((sentence) =>
        markers.some((marker) => normalize(sentence).includes(marker))
    ).length;

    const sentenceTermSets = sentences.map((sentence) => new Set(
        hits.filter((item) => termMatches(sentence, item.term)).map((item) => item.term)
    ));

    const termPairs = new Set();
    sentenceTermSets.forEach((set) => {
        const terms = [...set];
        for (let first = 0; first < terms.length; first += 1) {
            for (let second = first + 1; second < terms.length; second += 1) {
                termPairs.add([terms[first], terms[second]].sort().join('|'));
            }
        }
    });

    const termTypes = new Set(hits.map((item) => item.term)).size;
    const possiblePairs = termTypes > 1 ? termTypes * (termTypes - 1) / 2 : 0;

    return {
        words: words.length,
        unique: new Set(words).size,
        conceptHits: hits.length,
        termTypes,
        conceptCoverage: safeDivide(hits.length, words.length),
        abstractRatio: safeDivide(abstractHits, hits.length),
        markers: markerCount,
        interpretativity: safeDivide(interpretedSentences, sentences.length),
        edges: termPairs.size,
        conceptConnectivity: safeDivide(termPairs.size, possiblePairs),
        components,
    };
}

// Эти эвристики предназначены только для исследовательской сводки,
// а не для автоматической оценки качества мышления студента.
function heuristicRating(answers) {
    const text = answers.map((answer) => answer.text || '').join(' ');
    const metrics = analyzeText(text);
    const answered = answers.filter((answer) => answer.text).length;

    const specificity = Number(answers.some((answer) =>
        /например|скажем|случай|в \d{3,4} году|в школе|на занятии|в музее|в обществе/i.test(answer.text || '')
    ));
    const argumentsFound = Number(/потому что|поскольку|так как|поэтому|следовательно/i.test(text));
    const objections = Number(/однако|но |в то же время|хотя|с другой стороны/i.test(text));
    const score = Math.min(10, Math.round(
        (answered / MAX_TURNS) * 4 + specificity * 2 + argumentsFound * 2 + objections * 2
    ));

    return {
        score,
        answered,
        signals: { specificity, argumentsFound, objections },
        metrics,
    };
}

function feedbackFallback() {
    return 'Беседа завершена. В демонстрационном режиме подробный разбор аргументов языковой моделью недоступен. Попробуйте пройти тему в режиме AI Studio, чтобы получить содержательную обратную связь.';
}

// Model output is untrusted text. Render only a small Markdown subset using DOM nodes.
function appendFeedbackInline(parent, text) {
    const pattern = /\*\*([^*\n]+)\*\*|__([^_\n]+)__/g;
    let offset = 0;

    for (const match of text.matchAll(pattern)) {
        parent.append(document.createTextNode(text.slice(offset, match.index)));

        const strong = document.createElement('strong');
        strong.textContent = match[1] ?? match[2];
        parent.append(strong);
        offset = match.index + match[0].length;
    }

    parent.append(document.createTextNode(text.slice(offset)));
}

function renderFeedbackContent(text) {
    const content = document.createElement('div');
    content.className = 'feedback-content';

    let list = null;
    let paragraph = null;

    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) {
            list = null;
            paragraph = null;
            continue;
        }

        const heading = line.match(/^#{1,6}\s+(.+)$/)
            || line.match(/^\*\*([^*]+)\*\*$/)
            || line.match(/^__([^_]+)__$/);
        if (heading) {
            list = null;
            paragraph = null;

            const title = document.createElement('h4');
            appendFeedbackInline(title, heading[1]);
            content.append(title);
            continue;
        }

        const item = line.match(/^([-+*]|\d+[.)])\s+(.+)$/);
        if (item) {
            paragraph = null;
            const tag = /^\d/.test(item[1]) ? 'ol' : 'ul';

            if (!list || list.localName !== tag) {
                list = document.createElement(tag);
                content.append(list);
            }

            const li = document.createElement('li');
            appendFeedbackInline(li, item[2]);
            list.append(li);
            continue;
        }

        list = null;
        if (!paragraph) {
            paragraph = document.createElement('p');
            content.append(paragraph);
        } else {
            paragraph.append(document.createElement('br'));
        }

        appendFeedbackInline(paragraph, line);
    }

    return content;
}

function renderFeedback(text) {
    const box = $('#feedbackBox');
    box.replaceChildren();

    const heading = document.createElement('h3');
    heading.textContent = 'Итог беседы';

    const content = renderFeedbackContent(String(text || feedbackFallback()));

    const note = document.createElement('p');
    note.className = 'dim feedback-note';
    note.textContent = 'Формирующая обратная связь. Не является академической оценкой.';

    box.append(heading, content, note);
    box.classList.remove('hidden');
}

async function finish(early = true) {
    if (!state || state.finished || pending) return;

    if (!state.count) {
        toast('Сначала отправьте хотя бы одну реплику. Можно начать с короткого ответа.');
        return;
    }

    pending = true;
    setControls();
    toast('Подводим итог беседы…');

    let feedback = null;

    try {
        if (state.serverId) {
            const result = await apiCall('finish', { session_id: state.serverId });
            const feedbackMessage = [...(result.messages || [])]
                .reverse()
                .find((message) => message.kind === 'feedback');

            feedback = feedbackMessage?.text || null;
        } else {
            feedback = feedbackFallback();
        }
    } catch (error) {
        toast(error.message || 'Не удалось подготовить итог. Попробуйте ещё раз.');
        return;
    } finally {
        pending = false;
        setControls();
    }

    state.early = Boolean(early);
    state.completedAt = new Date().toISOString();
    state.finished = true;
    state.assessment = heuristicRating(state.answers);
    state.feedback = { modelFeedback: feedback };
    sessions.push(state);
    persist();

    renderFeedback(feedback);
    $('#reverseCta').classList.remove('hidden');
    toast('');
    $('#feedbackBox').scrollIntoView({ block: 'start', behavior: 'smooth' });

    setProgress();
    setControls();
    showStats();
}

function persist() {
    writeStorage(STORAGE_KEY, JSON.stringify(sessions));
}

function showStats() {
    const recent = sessions.filter((session) => session.studentId === anonymousId);
    const lastAssessment = recent.at(-1)?.assessment;

    $('#sessionCount').textContent = String(recent.length);
    $('#lastScore').textContent = lastAssessment ? `${lastAssessment.score}/10` : '—';
    $('#deviceId').textContent = anonymousId;

    const components = lastAssessment?.metrics?.components || [];
    $('#profile').innerHTML = components.map((component) => {
        const uniqueCount = component.unique ?? component.uniq ?? 0;
        return `
            <div class="line">
                <span>${escapeHtml(component.name)} · ${uniqueCount} понятий</span>
                <div class="meter"><i style="width:${Math.min(100, uniqueCount * 14)}%"></i></div>
            </div>
        `;
    }).join('') || '<p class="dim">Профиль появится после диалога.</p>';

    $('#profileNote').textContent = 'Профиль отражает приблизительное использование понятий, а не полноту знаний.';
}

function downloadFile(filename, content, type) {
    const link = document.createElement('a');
    const url = URL.createObjectURL(new Blob([content], { type }));

    link.href = url;
    link.download = filename;
    link.click();

    window.setTimeout(() => URL.revokeObjectURL(url), 600);
}

function exportJson() {
    downloadFile(
        'socrates-anonymous-sessions.json',
        JSON.stringify({
            schema: 'socrates-v0.3',
            exportedAt: new Date().toISOString(),
            sessions,
        }, null, 2),
        'application/json',
    );
}

function csvCell(value) {
    return `"${String(value ?? '').replaceAll('"', '""')}"`;
}

function exportCsv() {
    const columns = [
        'studentId', 'topicId', 'timepoint', 'at', 'completedAt',
        'score', 'answered', 'words', 'conceptCoverage', 'abstractRatio',
        'conceptConnectivity', 'interpretativity',
    ];

    const rows = [columns.join(',')];

    [...sessions, ...importedSessions].forEach((session) => {
        const assessment = session.assessment || {};
        const metrics = assessment.metrics || {};

        rows.push([
            session.studentId,
            session.topicId,
            session.timepoint,
            session.at,
            session.completedAt,
            assessment.score,
            assessment.answered ?? assessment.covered,
            metrics.words,
            metrics.conceptCoverage,
            metrics.abstractRatio,
            metrics.conceptConnectivity,
            metrics.interpretativity,
        ].map(csvCell).join(','));
    });

    downloadFile('socrates-aggregate.csv', `\ufeff${rows.join('\r\n')}`, 'text/csv;charset=utf-8');
}

function renderTeacher() {
    const allSessions = [...sessions, ...importedSessions];
    const completed = allSessions.filter((session) => session.finished);
    const studentIds = new Set(allSessions.map((session) => session.studentId));
    const average = completed.length
        ? (completed.reduce((sum, session) => sum + (session.assessment?.score || 0), 0) / completed.length).toFixed(1)
        : '—';

    $('#teacherStats').innerHTML = `
        <div><b>${allSessions.length}</b><small>Диалогов в сводке</small></div>
        <div><b>${studentIds.size}</b><small>Кодов участников</small></div>
        <div><b>${average}</b><small>Индекс полноты, 0–10</small></div>
        <div><b>${completed.filter((session) => !session.early).length}</b><small>Завершённых без досрочного выхода</small></div>
    `;

    const checkpoints = ['T0', 'T1', 'T2', 'T3', 'practice'];
    $('#timeTable').innerHTML = checkpoints.map((point) => {
        const group = completed.filter((session) => session.timepoint === point);
        const mean = group.length
            ? (group.reduce((sum, session) => sum + (session.assessment?.score || 0), 0) / group.length).toFixed(1)
            : '—';
        const lexical = group.length
            ? `${(group.reduce((sum, session) => sum + (session.assessment?.metrics?.conceptCoverage || 0), 0) / group.length * 100).toFixed(1)}%`
            : '—';

        return `<tr><td>${point === 'practice' ? 'Практика' : point}</td><td>${group.length}</td><td>${mean}</td><td>${lexical}</td></tr>`;
    }).join('');

    $('#profileTeacher').innerHTML = D.lexComponents.map((component) => {
        const count = completed.reduce((sum, session) => {
            const row = (session.assessment?.metrics?.components || [])
                .find((item) => item.name === component);
            return sum + (row?.unique ?? row?.uniq ?? 0);
        }, 0);

        const averageCount = completed.length ? (count / completed.length).toFixed(1) : '—';
        return `<tr><td>${escapeHtml(component)}</td><td>${averageCount}</td></tr>`;
    }).join('');
}

async function importFiles(files) {
    try {
        const parsed = await Promise.all([...files].map(async (file) => JSON.parse(await file.text())));
        const candidates = parsed.flatMap((item) => Array.isArray(item) ? item : (item.sessions || []))
            .filter((item) => item && item.studentId && item.id && item.assessment);

        const knownIds = new Set([...sessions, ...importedSessions].map((session) => session.id));
        const newItems = candidates.filter((item) => !knownIds.has(item.id));
        importedSessions = [...importedSessions, ...newItems];

        toast(`Добавлено записей: ${newItems.length}.`);
        renderTeacher();
    } catch {
        toast('Не удалось прочитать один из файлов. Проверьте, что это корректная JSON-выгрузка Socrates.Lab.');
    }
}

function changeTab(tab) {
    $('.commandbar').style.display = tab === 'student' ? '' : 'none';
    $('#goDialogue').innerHTML = tab === 'student'
        ? 'Перейти к диалогу <b>↓</b>'
        : 'Перейти к результатам <b>↓</b>';

    $('#studentTab').classList.toggle('active', tab === 'student');
    $('#teacherTab').classList.toggle('active', tab === 'teacher');
    $('#studentView').classList.toggle('hidden', tab !== 'student');
    $('#teacherView').classList.toggle('hidden', tab !== 'teacher');

    if (tab === 'teacher') renderTeacher();
}

function beginReverse() {
    if (!state?.finished) return;

    state.reverseActive = true;
    state.reverseClosed = false;
    resetRetryState();

    $('#reverseCta').classList.add('hidden');
    $('#reverseStatus').classList.remove('hidden');
    $('#reverseStatus').innerHTML = `
        <b>Теперь вы ведёте беседу.</b>
        Задайте вопрос по теме «${escapeHtml(state.topic)}». После ответа можно уточнить его или возразить.
        Доступно до четырёх вопросов; оценки за этот раунд нет.
    `;

    $('#answer').value = '';
    $('#counter').textContent = '0';
    setProgress();
    setControls();
    $('#answer').focus();
}

function closeReverse() {
    if (!state?.reverseActive || state.reverseClosed) return;

    state.reverseClosed = true;
    state.reverseActive = false;
    $('#reverseStatus').classList.remove('hidden');
    $('#reverseStatus').textContent = 'Второй раунд завершён. Ваши вопросы сохранены в локальной истории диалога.';
    persist();
    setProgress();
    setControls();
}

function skipReverse() {
    if (!state) return;

    state.reverseActive = false;
    state.reverseClosed = true;
    $('#reverseCta').classList.add('hidden');
    $('#reverseStatus').classList.remove('hidden');
    $('#reverseStatus').textContent = 'Основная беседа завершена. Вы можете начать новый разговор.';
    persist();
    setProgress();
    setControls();
}

function localReverseResponse() {
    return 'В демонстрационном режиме я не могу полноценно разобрать новый вопрос. Для содержательного ответа по выбранной теме нужно подключение языковой модели.';
}

async function sendReverse() {
    if (!state?.reverseActive || state.reverseClosed || pending) return;

    const question = $('#answer').value.trim();
    if (!question) {
        toast('Напишите вопрос или уточнение. Можно начать с одного предложения.');
        return;
    }
    if (question.length > 2500) {
        toast('Сократите вопрос до 2500 символов.');
        return;
    }
    if (retryLocked && question !== pendingRequestText) {
        toast('Повторите отправку предыдущего вопроса или начните новый диалог.');
        return;
    }

    pendingRequestId ||= makeId();
    pendingRequestText ||= question;

    pending = true;
    setControls();
    toast('Готовлю ответ…');

    try {
        let answer;

        if (state.serverId) {
            const result = await apiCall('reverse', {
                session_id: state.serverId,
                text: question,
                request_id: pendingRequestId,
            });
            answer = result.answer;
        } else {
            answer = localReverseResponse();
        }

        if (!answer) {
            throw new ClientError(
                'Ответ не удалось подтвердить. Повторите отправку того же вопроса.',
                { ambiguous: true, retryable: true },
            );
        }

        addMessage('Вы', question);
        addMessage('Собеседник', answer);
        state.reverseTurns.push({
            question,
            answer,
            at: new Date().toISOString(),
        });
        rememberMessage('user', question, { reverse: true });
        rememberMessage('assistant', answer, { reverse: true });

        if ($('#answer').value.trim() === question) {
            $('#answer').value = '';
            $('#counter').textContent = '0';
        }

        resetRetryState();

        if (state.reverseTurns.length >= 4) {
            state.reverseActive = true;
            closeReverse();
        } else {
            $('#reverseStatus').innerHTML = `
                <b>Ваш ход.</b>
                Задайте следующий уточняющий вопрос, возразите или завершите второй раунд.
                Осталось вопросов: ${4 - state.reverseTurns.length}.
            `;
        }

        persist();
        toast('');
    } catch (error) {
        if (error.ambiguous || error.retryable) {
            retryLocked = true;
            pendingRequestText = question;
            toast('Не удалось подтвердить, обработан ли вопрос. Нажмите «Повторить отправку»: повтор с тем же идентификатором не создаст дубль.');
        } else {
            resetRetryState();
            toast(error.message || 'Не удалось получить ответ. Попробуйте ещё раз.');
        }
    } finally {
        pending = false;
        setProgress();
        setControls();
    }
}

$('#topic').innerHTML = ['Прикладная культурология', 'История культуры']
    .map((category) => {
        const options = D.cards
            .filter((card) => card.sector_label === category)
            .map((card) => `<option value="${card.id}">${escapeHtml(card.title)}</option>`)
            .join('');

        return `<optgroup label="${category}">${options}</optgroup>`;
    })
    .join('');

$('#topic').value = 'A03';
$('#topic').addEventListener('change', renderSidebar);

$('#start').addEventListener('click', start);
$('#send').addEventListener('click', send);
$('#skip').addEventListener('click', requestHint);
$('#end').addEventListener('click', () => finish(true));
$('#finishReverse').addEventListener('click', closeReverse);

$('#answer').addEventListener('input', () => {
    $('#counter').textContent = String($('#answer').value.length);
});

$('#answer').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        send();
    }
});

$('#studentTab').addEventListener('click', () => changeTab('student'));
$('#teacherTab').addEventListener('click', () => changeTab('teacher'));
$('#exportJson').addEventListener('click', exportJson);
$('#exportCsv').addEventListener('click', exportCsv);
$('#files').addEventListener('change', (event) => importFiles(event.target.files));

$('#clear').addEventListener('click', () => {
    if (!window.confirm('Удалить все данные этого браузера?')) return;

    sessions = [];
    persist();
    showStats();
    renderTeacher();
    toast('Локальные данные очищены.');
});

$('#dataMethod').addEventListener('click', () => {
    $('#method').classList.toggle('hidden');
});

$('#beginReverse').addEventListener('click', beginReverse);
$('#skipReverse').addEventListener('click', skipReverse);

renderSidebar();
showStats();
probeServer().then(start);


// Drawer navigation and keyboard accessibility.
(function initializeNavigation() {
    const byId = (id) => document.getElementById(id);
    const panels = {
        topics: byId('topicsDrawer'),
        method: byId('methodDrawer'),
        progress: byId('progressDrawer'),
    };

    let activePanel = null;
    let previousFocus = null;

    function closePanel() {
        if (!activePanel) return;

        panels[activePanel].classList.remove('drawer-open');
        byId('drawerScrim').hidden = true;
        document.body.style.overflow = '';
        activePanel = null;

        if (previousFocus?.focus) previousFocus.focus();
    }

    function openPanel(name) {
        if (!panels[name]) return;
        if (activePanel) closePanel();

        previousFocus = document.activeElement;
        activePanel = name;
        panels[name].classList.add('drawer-open');
        byId('drawerScrim').hidden = false;
        document.body.style.overflow = '';
        document.body.style.overflow = 'hidden';
        panels[name].querySelector('.drawer-close')?.focus();
    }

    byId('mosaicTheme').addEventListener('click', () => openPanel('topics'));
    byId('mosaicMethod').addEventListener('click', () => openPanel('method'));
    byId('mosaicProgress').addEventListener('click', () => openPanel('progress'));
    byId('openTopicInline').addEventListener('click', () => openPanel('topics'));

    ['Topics', 'Method', 'Progress'].forEach((name) => {
        byId(`close${name}`).addEventListener('click', closePanel);
    });

    byId('drawerScrim').addEventListener('click', closePanel);

    byId('goDialogue').addEventListener('click', () => {
        const target = byId('teacherView').classList.contains('hidden')
            ? byId('studentView')
            : byId('teacherView');

        target.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });

    byId('restartTop').addEventListener('click', () => {
        byId('start').click();
        byId('studentView').scrollIntoView({ block: 'start', behavior: 'smooth' });
    });

    byId('start').addEventListener('click', () => {
        closePanel();
        byId('studentView').scrollIntoView({ block: 'start', behavior: 'smooth' });
    });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') closePanel();
        if (!activePanel || event.key !== 'Tab') return;

        const focusable = [...panels[activePanel].querySelectorAll('button, select, input, textarea')]
            .filter((element) => !element.disabled && element.offsetParent !== null);

        if (!focusable.length) return;

        const first = focusable[0];
        const last = focusable[focusable.length - 1];

        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    });

    function syncTopicLabel() {
        byId('miniTopic').textContent = byId('topicName').textContent || 'Выберите тему беседы';
    }

    byId('topic').addEventListener('change', syncTopicLabel);
    syncTopicLabel();

    window.addEventListener('load', () => {
        if (!location.hash && history.scrollRestoration) {
            history.scrollRestoration = 'manual';
        }
        if (!location.hash) {
            requestAnimationFrame(() => window.scrollTo(0, 0));
        }
    });
})();
