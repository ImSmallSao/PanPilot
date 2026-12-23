import tempfile
from unittest.mock import patch
from pathlib import Path
import unittest
import app


class SetupTests(unittest.TestCase):
    def test_admin_session(self):
        c = app.app.test_client()
        self.assertEqual(c.get('/api/tasks').status_code, 401)
        self.assertEqual(c.post('/api/session', json={}).status_code, 403)
        c.environ_base['HTTP_X_PANPILOT'] = '1'
        with patch.object(app, 'ADMIN_PASSWORD', b'test-only'):
            self.assertTrue(c.post('/api/session', json={'password': 'test-only'}).json['authenticated'])
        with patch.object(app, 'run_bpcs', return_value=(0, '当前帐号 uid: 0, 用户名: ', '')):
            self.assertFalse(c.get('/api/auth/status').json['authorized'])
        c.delete('/api/session')
        self.assertEqual(c.get('/api/tasks').status_code, 401)

    def test_paths(self):
        with tempfile.TemporaryDirectory() as d:
            files = Path(d) / 'downloads'
            backup = Path(d) / 'backup'
            files.mkdir()
            backup.mkdir()
            (files / 'link').symlink_to(d)
            with patch.multiple(app, DOWNLOADS=str(files), BACKUP=str(backup)):
                self.assertFalse(app._is_safe_server_path(d))
                self.assertFalse(app._is_safe_server_path(str(files / 'link')))
                self.assertTrue(app._is_safe_server_path(str(backup)))
                self.assertFalse(app._is_writeable_server_path(str(backup)))
                self.assertTrue(app._is_writeable_server_path(str(files)))
