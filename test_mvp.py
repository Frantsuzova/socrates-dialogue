"""Socrates.Lab v2: core contract, corpus, and AI-adapter tests.

Run: python3 -m unittest -v test_mvp test_v04
Tests never call the real Yandex AI Studio service.
"""

import json
import unittest
import urllib.error
from unittest.mock import patch

import server


class CorpusAndPolicyTests(unittest.TestCase):
    def test_topic_and_card_catalogue(self):
        self.assertEqual(len(server.CARDS), 22)
        self.assertEqual(len(server.TOPICS), 22)
        self.assertEqual(set(server.CARD_BY_ID), set(server.TOPIC_BY_ID))

    def test_retrieval_uses_original_excerpts(self):
        excerpts = server.retrieve_sources(server.CARD_BY_ID['A03'], 'образование и прогресс')
        self.assertTrue(excerpts)
        self.assertTrue(all(item.get('excerpt') for item in excerpts))
        self.assertTrue(all('file' in item and 'slide' in item for item in excerpts))

    def test_model_context_keeps_internal_filenames_out(self):
        card = server.CARD_BY_ID['A03']
        context = server.build_learning_context(card, 'культурная практика')
        self.assertTrue(context)
        for source in server.retrieve_sources(card, 'культурная практика'):
            self.assertNotIn(source['file'], context)
        policy = server.build_policy(1, card, 'Как вы думаете?', context)
        self.assertIn('не более одного содержательного вопроса', policy.lower())

    def test_public_session_hides_source_metadata(self):
        with patch.object(server, 'API_KEY', ''), patch.object(server, 'FOLDER_ID', ''):
            state = server.create_session('A03')
        self.assertEqual(state['sources'], [])
        self.assertNotIn('source_file', json.dumps(state, ensure_ascii=False))
        self.assertEqual(state['max_turns'], 8)
        self.assertEqual(state['count'], 0)
        self.assertEqual(state['mode'], 'demo')
        self.assertLess(len(state['messages'][0]['text']), 550)


class ModelAdapterTests(unittest.TestCase):
    def test_extract_response_text(self):
        data = {'output': [{'type': 'message', 'content': [
            {'type': 'output_text', 'text': 'Первая мысль.'},
            {'type': 'output_text', 'text': 'Продолжение.'},
        ]}]}
        self.assertEqual(server.extract_response_text(data), 'Первая мысль.\nПродолжение.')

    def test_yandex_auth_header_and_payload(self):
        class MockResponse:
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False
            def read(self, *args):
                return b'{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"Test answer"}]}]}'

        with patch.object(server, 'API_KEY', 'example-secret'), \
             patch.object(server, 'FOLDER_ID', 'example-folder'), \
             patch('urllib.request.urlopen', return_value=MockResponse()) as urlopen:
            text = server.query_model([{'role': 'user', 'content': 'Question'}])

        self.assertEqual(text, 'Test answer')
        request = urlopen.call_args.args[0]
        self.assertEqual(request.headers['Authorization'], 'Api-Key example-secret')
        self.assertEqual(request.headers['Openai-project'], 'example-folder')
        payload = json.loads(request.data)
        self.assertFalse(payload['store'])
        self.assertEqual(payload['input'][0]['content'], 'Question')

    def test_invalid_or_empty_provider_response_is_safe(self):
        with patch.object(server, 'API_KEY', 'fake'), patch.object(server, 'FOLDER_ID', 'fake'):
            with patch('urllib.request.urlopen') as urlopen:
                urlopen.return_value.__enter__.return_value.read.return_value = b'{"status":"completed","output":[]}'
                with self.assertRaises(server.AppError) as raised:
                    server.query_model([{'role': 'user', 'content': 'hi'}])
                self.assertEqual(raised.exception.code, 'AI_EMPTY_RESPONSE')
                self.assertEqual(raised.exception.status, 503)

    def test_provider_timeout_is_mapped_to_gateway_timeout(self):
        with patch.object(server, 'API_KEY', 'fake'), \
             patch.object(server, 'FOLDER_ID', 'fake'), \
             patch('urllib.request.urlopen', side_effect=TimeoutError('provider detail')):
            with self.assertRaises(server.AppError) as raised:
                server.query_model([{'role': 'user', 'content': 'hi'}])
            self.assertEqual(raised.exception.status, 504)
            self.assertNotIn('provider detail', raised.exception.message)


if __name__ == '__main__':
    unittest.main()
