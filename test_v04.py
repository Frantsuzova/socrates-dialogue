"""Socrates.Lab: dialogue state, retries, limits, and HTTP-contract tests."""

import concurrent.futures
import json
import threading
import unittest
import urllib.error
import urllib.request
from unittest.mock import patch

import server


class DialogueTests(unittest.TestCase):
    def setUp(self):
        with server.SESSIONS_LOCK:
            server.SESSIONS.clear()
        self.live_patch = patch.object(server, 'API_KEY', '')
        self.folder_patch = patch.object(server, 'FOLDER_ID', '')
        self.live_patch.start()
        self.folder_patch.start()
        self.addCleanup(self.live_patch.stop)
        self.addCleanup(self.folder_patch.stop)

    def start(self):
        return server.create_session('A03')['session_id']

    def assert_code(self, code, function, *args):
        with self.assertRaises(server.AppError) as raised:
            function(*args)
        self.assertEqual(raised.exception.code, code)

    def test_conversation_eight_turns_then_feedback(self):
        sid = self.start()
        for index in range(1, 9):
            result = server.send_student_message(sid, 'Я думаю, это связано с культурным опытом.', f'request-{index:04d}')
            self.assertEqual(result['count'], index)
            self.assertEqual(result['messages'][-1]['role'], 'assistant')
        self.assertFalse(result['can_continue'])
        self.assert_code('MAX_TURNS_REACHED', server.send_student_message, sid, 'Ещё мысль.', 'request-9999')
        done = server.finish_session(sid)
        self.assertTrue(done['finished'])
        self.assertEqual(done['messages'][-1]['kind'], 'feedback')
        self.assertEqual(server.finish_session(sid), done)

    def test_short_answer_accepted_and_early_finish(self):
        sid = self.start()
        response = server.send_student_message(sid, 'Не знаю', 'short-answer-1')
        self.assertEqual(response['count'], 1)
        self.assertTrue(server.finish_session(sid)['finished'])

    def test_invalid_topic_and_message(self):
        self.assert_code('UNKNOWN_TOPIC', server.create_session, 'absent')
        sid = self.start()
        self.assert_code('EMPTY_MESSAGE', server.send_student_message, sid, '   ', 'request-0001')
        self.assert_code('MESSAGE_TOO_LONG', server.send_student_message, sid, 'а' * 2501, 'request-0002')
        self.assert_code('INVALID_REQUEST_ID', server.send_student_message, sid, 'Текст', 'bad')
        self.assertEqual(server.SESSIONS[sid]['count'], 0)

    def test_missing_and_expired_session(self):
        self.assert_code('SESSION_EXPIRED', server.send_student_message, 'not-a-session', 'text', 'request-0001')
        sid = self.start()
        server.SESSIONS[sid]['updated'] -= server.SESSION_TTL_SECONDS + 1
        server.cleanup_expired_sessions()
        self.assertNotIn(sid, server.SESSIONS)
        self.assert_code('SESSION_EXPIRED', server.finish_session, sid)

    def test_retry_returns_cached_result_without_new_turn(self):
        sid = self.start()
        first = server.send_student_message(sid, 'Культура меняется.', 'request-0001')
        second = server.send_student_message(sid, 'Культура меняется.', 'request-0001')
        self.assertEqual(first, second)
        self.assertEqual(server.SESSIONS[sid]['count'], 1)
        self.assertEqual(sum(m['role'] == 'user' for m in server.SESSIONS[sid]['messages']), 1)

    def test_simultaneous_retry_only_calls_model_once(self):
        sid = self.start()
        entered = threading.Event()
        release = threading.Event()
        counter = []

        def model(messages, **kwargs):
            counter.append(1)
            entered.set()
            self.assertTrue(release.wait(5))
            return 'Ваше замечание интересно. Почему вы так считаете?'

        with patch.object(server, 'API_KEY', 'fake'), patch.object(server, 'FOLDER_ID', 'fake'), \
             patch.object(server, 'query_model', side_effect=model):
            # Session was created in demo; switch only for this simulated exercise.
            server.SESSIONS[sid]['mode'] = 'live'
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                first = pool.submit(server.send_student_message, sid, 'Культурный пример.', 'request-0001')
                self.assertTrue(entered.wait(5))
                second = pool.submit(server.send_student_message, sid, 'Культурный пример.', 'request-0001')
                release.set()
                first_result = first.result(timeout=5)
                second_result = second.result(timeout=5)
        self.assertEqual(len(counter), 1)
        self.assertEqual(first_result, second_result)
        self.assertEqual(first_result['count'], 1)

    def test_provider_failure_does_not_consume_turn(self):
        sid = self.start()
        server.SESSIONS[sid]['mode'] = 'live'
        with patch.object(server, 'query_model', side_effect=server.AppError('Попробуйте ещё раз', 503, 'AI_UNAVAILABLE', True)):
            self.assert_code('AI_UNAVAILABLE', server.send_student_message, sid, 'Мой ответ.', 'request-0001')
        self.assertEqual(server.SESSIONS[sid]['count'], 0)
        self.assertEqual(len(server.SESSIONS[sid]['messages']), 1)
        self.assertFalse(server.SESSIONS[sid]['busy'])
        with patch.object(server, 'query_model', return_value='Уточните вашу мысль?'):
            self.assertEqual(server.send_student_message(sid, 'Мой ответ.', 'request-0001')['count'], 1)

    def test_finish_requires_student_message(self):
        self.assert_code('EMPTY_SESSION', server.finish_session, self.start())

    def test_feedback_policy_requires_evidence_and_readable_format(self):
        sid = self.start()
        server.send_student_message(sid, 'Культура меняется вместе с обществом.', 'request-0001')
        server.SESSIONS[sid]['mode'] = 'live'
        feedback = '### Ваша позиция\nКультура меняется вместе с обществом.\n\n- **Рефлексия** — не оценивалось.'
        with patch.object(server, 'query_model', return_value=feedback) as model:
            result = server.finish_session(sid)

        instructions = model.call_args.args[0][0]['content']
        self.assertIn('не оценивалось', instructions)
        self.assertIn('Не приписывай студенту', instructions)
        self.assertIn('Не используй таблицы и HTML', instructions)
        self.assertIn('каждый пункт списка', instructions)
        self.assertIn('НОМЕР РЕПЛИКИ СТУДЕНТА: 1 из 8', instructions)
        self.assertIn('Основной раунд завершён', instructions)
        self.assertNotIn('Мягко обозначь, что беседу можно завершить', instructions)
        self.assertEqual(result['messages'][-1]['text'], feedback)
        self.assertEqual(result['messages'][-1]['kind'], 'feedback')

    def test_reverse_round_requires_finish_then_four_questions(self):
        sid = self.start()
        self.assert_code('SESSION_NOT_FINISHED', server.reverse_turn, sid, 'Почему?', 'reverse-0001')
        server.send_student_message(sid, 'Вопрос о культуре.', 'request-0001')
        server.finish_session(sid)
        for index in range(1, 5):
            response = server.reverse_turn(sid, 'Что это означает?', f'reverse-{index:04d}')
            self.assertEqual(response['count'], index)
        self.assertTrue(response['finished'])
        self.assertEqual(server.reverse_turn(sid, 'Что это означает?', 'reverse-0004'), response)
        self.assert_code('REVERSE_LIMIT', server.reverse_turn, sid, 'Следующий вопрос', 'reverse-0005')

    def test_hint_updates_progress(self):
        sid = self.start()
        hint = server.skip_turn(sid, 0)
        self.assertTrue(hint['skipped'])
        self.assertEqual(hint['count'], 1)
        self.assert_code('TURN_MISMATCH', server.skip_turn, sid, 0)
        self.assertEqual(server.send_student_message(sid, 'Мой вариант', 'request-0001')['count'], 2)


class HttpApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = server.SocratesHTTPServer(('127.0.0.1', 0), server.Handler)
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f'http://127.0.0.1:{cls.httpd.server_address[1]}'

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.thread.join(timeout=5)

    def setUp(self):
        with server.SESSIONS_LOCK:
            server.SESSIONS.clear()
        self.key = patch.object(server, 'API_KEY', '')
        self.folder = patch.object(server, 'FOLDER_ID', '')
        self.key.start()
        self.folder.start()
        self.addCleanup(self.key.stop)
        self.addCleanup(self.folder.stop)

    def api(self, route, payload):
        request = urllib.request.Request(
            self.base + route,
            data=json.dumps(payload, ensure_ascii=False).encode('utf-8'),
            headers={'Content-Type': 'application/json'},
            method='POST',
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    def test_health_and_topics(self):
        with urllib.request.urlopen(self.base + '/api/health', timeout=5) as response:
            self.assertEqual(json.load(response), {'status': 'ok'})
        with urllib.request.urlopen(self.base + '/api/topics', timeout=5) as response:
            topics = json.load(response)
        self.assertEqual(len(topics['topics']), 22)
        self.assertEqual(topics['mode'], 'demo')

    def test_start_chat_finish_endpoints(self):
        status, opened = self.api('/api/start', {'topic_id': 'A03'})
        self.assertEqual(status, 200)
        status, answered = self.api('/api/chat', {
            'session_id': opened['session_id'], 'text': 'Не знаю', 'request_id': 'request-0001',
        })
        self.assertEqual(status, 200)
        self.assertEqual(answered['count'], 1)
        status, finished = self.api('/api/finish', {'session_id': opened['session_id']})
        self.assertEqual(status, 200)
        self.assertTrue(finished['finished'])

    def test_error_response_has_safe_code(self):
        status, error = self.api('/api/start', {'topic_id': 'INVALID'})
        self.assertEqual(status, 400)
        self.assertEqual(error['code'], 'UNKNOWN_TOPIC')
        self.assertNotIn('Traceback', json.dumps(error))
        status, error = self.api('/api/finish', {'session_id': 'missing'})
        self.assertEqual(status, 410)
        self.assertEqual(error['code'], 'SESSION_EXPIRED')

    def test_static_index_and_app_are_reachable(self):
        static_files = {
            '/': 'text/html',
            '/app.js': 'text/javascript',
            '/content.js': 'text/javascript',
            '/styles.css': 'text/css',
            '/assets/hero.png': 'image/png',
        }
        for path, content_type in static_files.items():
            with urllib.request.urlopen(self.base + path, timeout=5) as response:
                self.assertEqual(response.status, 200)
                self.assertEqual(response.headers.get_content_type(), content_type)
                self.assertGreater(len(response.read()), 1000)


if __name__ == '__main__':
    unittest.main()
