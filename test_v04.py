import unittest
from unittest.mock import patch
import server

class FiveStageTests(unittest.TestCase):
    def setUp(self):
        server.SESSIONS.clear()
    def test_exact_five_steps_and_no_sixth_question(self):
        with patch.object(server,'API_KEY','fake'), patch.object(server,'FOLDER','fake'), patch.object(server,'model_query',return_value='Спасибо. Назови один конкретный пример?') as model:
            state=server.new_session('A03');sid=state['session_id'];self.assertEqual(state['mode'],'live')
            for i in range(5):
                state=server.reply(sid,'Моя позиция: пример и аргумент.',i,i==4)
                self.assertEqual(state['count'],i+1)
            # Four intermediate AI calls; final student response is saved without generating sixth question.
            self.assertEqual(model.call_count,4)
            self.assertEqual(state['messages'][-1]['role'],'user')
            with self.assertRaises(ValueError):server.reply(sid,'Шестая реплика',5)
            state=server.finish(sid)
            self.assertTrue(state['finished'])
            self.assertEqual(model.call_count,5)
            self.assertEqual(state['messages'][-1].get('kind'),'feedback')
    def test_phase_mismatch_rejected(self):
        s=server.new_session('A03')
        with self.assertRaises(ValueError):server.reply(s['session_id'],'Тезис',3)
    def test_source_reference_not_fabricated(self):
        s=server.new_session('A03')
        self.assertIsInstance(s['sources'],list)
        self.assertGreaterEqual(len(s['sources']),1)
if __name__=='__main__':unittest.main()
