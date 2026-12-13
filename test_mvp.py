import os, unittest
from unittest.mock import patch
os.environ.pop('YANDEX_API_KEY',None)
os.environ.pop('YANDEX_FOLDER_ID',None)
import server
class MVPTests(unittest.TestCase):
 def test_topics(self):
  self.assertEqual(len(server.CARDS),22)
  self.assertEqual(len(server.TOPICS),22)
 def test_sources(self):
  src=server.sources_for(server.MAP['A03'],'ИИ прогресс в образовании')
  self.assertGreater(len(src),0)
  self.assertTrue(all('file' in x and 'slide' in x for x in src))
 def test_conversation(self):
  s=server.new_session('A03')
  self.assertEqual(s['mode'],'demo')
  sid=s['session_id']
  a=server.reply(sid,'ИИ сокращает время подготовки, но нужно проверять результаты.')
  self.assertEqual(a['count'],1)
  self.assertIn('?',a['messages'][-1]['text'])
  b=server.finish(sid)
  self.assertTrue(b['finished'])
  self.assertIn('ДЕМОНСТРАЦИОННЫЙ',b['messages'][-1]['text'])
 def test_bad_input(self):
  with self.assertRaises(ValueError):server.new_session('INVALID')
  sid=server.new_session('A03')['session_id']
  with self.assertRaises(ValueError):server.reply(sid,'x'*2401)
 def test_authorization_header(self):
  with patch.object(server,'API_KEY','fake-secret'),patch.object(server,'FOLDER','b1gfake'),patch('urllib.request.urlopen') as request:
   class Fake:
    def __enter__(self):return self
    def __exit__(self,*args):pass
    def read(self):return b'{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"Hello"}]}]}'
   request.return_value=Fake()
   self.assertEqual(server.model_query([{'role':'user','content':'hi'}]),'Hello')
   self.assertEqual(request.call_args[0][0].headers['Authorization'],'Api-Key fake-secret')
if __name__=='__main__':unittest.main()
