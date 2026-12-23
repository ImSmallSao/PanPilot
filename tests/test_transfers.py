import io
import tempfile
import time
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

import app


class TransferTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        mocks = patch.multiple(app, verify_admin=lambda: True, DOWNLOADS=tmp.name, bpcs_ok=lambda: True,
                               THUMB_DIR=tmp.name, UPLOAD_DIR=tmp.name, tasks={})
        mocks.start()
        self.addCleanup(mocks.stop)
        self.client = app.app.test_client()
        self.client.environ_base["HTTP_X_PANPILOT"] = "1"

    def test_schedule(self):
        now = datetime(2026, 12, 24, 1, 5)
        sunday = app.parse_schedule('weekly@0@02:00').get_next_fire_time(None, now)
        self.assertEqual((sunday.weekday(), sunday.hour), (6, 2))
        hourly = app.parse_schedule('hourly@35').get_next_fire_time(None, now)
        self.assertEqual(hourly.minute, 35)
        with self.assertRaises(ValueError):
            app.parse_schedule('weekly@7@02:00')

    def test_server_folders(self):
        def change(name, **extra):
            return self.client.post('/api/server-folders', json={
                'parent': str(self.root), 'name': name, **extra})

        src = self.root / '视频 1'
        self.assertEqual(change(src.name).json['path'], str(src))
        (src / 'keep').write_text('data')
        self.assertEqual(change(src.name).status_code, 409)
        self.assertEqual(change('other').status_code, 200)
        self.assertEqual(change('other', old_name=src.name).status_code, 409)
        self.assertEqual(change('视频 2', old_name=src.name).status_code, 200)
        self.assertEqual((self.root / '视频 2' / 'keep').read_text(), 'data')
        self.assertFalse(src.exists())

    def test_server_folder_guards(self):
        def change(**extra):
            return self.client.post('/api/server-folders', json={
                'parent': str(self.root), 'name': 'new', **extra})

        for name in ('', '..', '../escape', '/absolute', 'a/b'):
            self.assertEqual(change(name=name).status_code, 400)
        self.assertEqual(change(parent='/').status_code, 403)
        (self.root / 'link').symlink_to(self.root)
        self.assertEqual(change(old_name='link').status_code, 400)
        (self.root / 'busy').mkdir()
        app.add_task('download', 'movie', local_path=str(self.root / 'busy/movie'))
        self.assertEqual(change(old_name='busy').status_code, 409)

    def test_cache_scope(self):
        thumb = self.root / ('a' * 32 + '.jpg')
        thumb.write_bytes(b'cache')
        keep = self.root / '照片.jpg'
        keep.write_bytes(b'photo')
        for key in ('downloads', 'uploads'):
            r = self.client.post('/api/cache/clear', json={'target': key})
            self.assertEqual(r.status_code, 400)
        r = self.client.post('/api/cache/clear', json={'target': 'thumbnails'})
        self.assertEqual(r.json['cleared'], 1)
        self.assertFalse(thumb.exists())
        self.assertTrue(keep.exists())

    def test_restore_by_id(self):
        with patch.object(app, 'run_bpcs', return_value=(0, '还原成功', '')) as run, \
                patch.object(app, 'parse_recycle', side_effect=[
                    ([{'fs_id': '11'}, {'fs_id': '12'}], ''), ([{'fs_id': '11'}], '')]):
            r = self.client.post('/api/restore', json={'fs_id': '12'})
            self.assertTrue(r.json['success'])
            run.assert_called_once_with(['recycle', 'restore', '12'])

    def test_zero_exit_error(self):
        with patch.object(app, 'run_bpcs', return_value=(0, '遇到错误，文件或目录不存在', '')):
            for op in ['move', 'copy', 'delete']:
                r = self.client.post('/api/' + op, json={'paths': ['/missing'], 'dest': '/tmp'})
                self.assertFalse(r.json['success'])

    def test_download_requires_complete_file(self):
        tid = app.add_task('download', 'movie')
        app.update_task(tid, status='running')
        for data in (None, b'12', b'123'):
            if data:
                (self.root / 'movie').write_bytes(data)
            with patch.object(app, 'run_bpcs', side_effect=[
                    (0, '文件大小 3, 3B', ''), (0, '下载完成, 保存位置: movie', '')]):
                if data == b'123':
                    app.verified_download(tid, '/movie', str(self.root))
                else:
                    with self.assertRaises(ValueError):
                        app.verified_download(tid, '/movie', str(self.root))

    def test_nested_share(self):
        outputs = [(0, '1  11  0  -  2026-01-01 00:00:00  2026-01-01 00:00:00  相册/', ''),
                   (0, '1  12  0  3B  2026-01-01 00:00:00  2026-01-01 00:00:00  照片  01.jpg', '')]
        with patch.object(app, 'run_bpcs', side_effect=outputs) as run:
            files, _ = app.parse_ls('/share', recursive=True)
            self.assertEqual(files[0]['path'], '/share/相册/照片  01.jpg')
            run.assert_called_with(['ls', '-l', '/share/相册'])

    def test_share_failure_and_cleanup(self):
        commands = []
        def fake(args, **kwargs):
            commands.append(args)
            if args[0] == 'pwd':
                return 0, '/' if len(commands) == 1 else commands[1][1], ''
            if args[0] == 'meta':
                return 0, '文件大小 100, 100B', ''
            return 0, '', ''

        def listing(root, recursive):
            return [{'name': 'video.mp4', 'path': root + '/video.mp4'}], ''

        with patch.object(app, 'run_bpcs', fake), patch.object(app, 'parse_ls', listing):
            r = self.client.post('/api/share-download-to-server', json={
                'url': 'https://pan.baidu.com/s/test?pwd=abcd', 'local_dir': str(self.root)})
            tid = r.json['task_id']
            self.wait_for(lambda: app.tasks[tid]['status'] in ('failed', 'done'))
            self.assertEqual(app.tasks[tid]['status'], 'failed')
            self.assertEqual(commands[-1], ['rm', commands[1][1]])
            self.assertNotIn('abcd', self.client.get('/api/tasks').get_data(as_text=True))

    def wait_for(self, condition):
        for _ in range(200):
            if condition():
                return
            time.sleep(.02)
        self.fail('task timeout')

    def test_upload_pause_and_resume(self):
        self.check_upload('resume')

    def test_cancel_paused_upload(self):
        self.check_upload('cancel')

    def check_upload(self, action):
        # Run a local stand-in for the CLI. No network access or real uploads.
        cli = self.root / 'fake_cli'
        cli.write_text('#!/usr/bin/env python3\nimport time\ntime.sleep(0.6)\nprint("上传文件成功")\n')
        cli.chmod(0o700)
        with patch.object(app, 'BPCS', str(cli)):
            r = self.client.post('/api/upload', data={'file': (io.BytesIO(b'abc'), '照片.jpg')})
            tid = r.json['task_id']
            task = app.tasks[tid]
            self.wait_for(lambda: task['proc'] is not None)
            path = Path(task['local_path'])
            self.assertEqual(path.name, '照片.jpg')
            route = '/api/tasks/' + tid
            try:
                self.assertEqual(self.client.post(route + '/pause').status_code, 200)
                self.assertTrue(path.exists())
                self.assertEqual(task['status'], 'paused')
                self.assertEqual(self.client.post(route + '/' + action).status_code, 200)
                expected = 'done' if action == 'resume' else 'failed'
                self.wait_for(lambda: task['status'] == expected and not path.exists())
                if action == 'cancel':
                    self.assertEqual(task['message'], '已取消')
            finally:
                if task['proc']:
                    task['proc'].kill()
