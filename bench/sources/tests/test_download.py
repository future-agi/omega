import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import download


class Downloads(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.addCleanup(self.temp.cleanup)
        self.payload = b'pinned benchmark bytes\n'
        self.asset = {'path': 'example/data.json', 'url': 'https://example.org/data.json',
                      'sha256': hashlib.sha256(self.payload).hexdigest()}

    def test_publish_verified_bytes_and_reuse_without_network(self):
        with patch('download.urllib.request.build_opener') as opener:
            opener.return_value.open.return_value = io.BytesIO(self.payload)
            receipt = download.fetch_file(self.asset, self.root)
        self.assertEqual((self.root / self.asset['path']).read_bytes(), self.payload)
        with patch('download.urllib.request.build_opener', side_effect=AssertionError('network')):
            self.assertEqual(download.fetch_file(self.asset, self.root), receipt)

    def test_checksum_failure_never_publishes_a_file(self):
        with patch('download.urllib.request.build_opener') as opener:
            opener.return_value.open.return_value = io.BytesIO(b'wrong data')
            with self.assertRaisesRegex(ValueError, 'SHA-256'):
                download.fetch_file(self.asset, self.root)
        self.assertFalse((self.root / self.asset['path']).exists())
        self.assertEqual(list((self.root / 'example').iterdir()), [])

    def test_existing_different_file_is_preserved(self):
        target = self.root / self.asset['path']
        target.parent.mkdir()
        target.write_bytes(b'unfinished local work')
        with self.assertRaisesRegex(ValueError, 'without overwrite'):
            download.fetch_file(self.asset, self.root)
        self.assertEqual(target.read_bytes(), b'unfinished local work')

    def test_traversal_and_symlink_escape_are_rejected(self):
        with self.assertRaises(ValueError):
            download.destination(self.root, '../escape')
        (self.root / 'outside').symlink_to(self.root.parent, target_is_directory=True)
        with self.assertRaises(ValueError):
            download.destination(self.root, 'outside/escape')

    def test_cross_host_redirect_drops_token_and_https_downgrade_fails(self):
        req = urllib.request.Request('https://huggingface.co/file', headers={'Authorization': 'Bearer test-only'})
        redirected = download.SafeRedirect().redirect_request(req, None, 302, 'Found', {}, 'https://cdn.example.org/file')
        self.assertIsNone(redirected.get_header('Authorization'))
        with self.assertRaises(ValueError):
            download.SafeRedirect().redirect_request(req, None, 302, 'Found', {}, 'http://cdn.example.org/file')

    def test_real_git_fetch_pins_commit_and_preserves_dirty_checkout(self):
        source = self.root / 'upstream'
        source.mkdir()
        subprocess.run(['git', 'init', '-q', source], check=True)
        (source / 'task.txt').write_text('pinned task')
        subprocess.run(['git', '-C', source, 'add', 'task.txt'], check=True)
        subprocess.run(['git', '-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
                        'commit', '-qm', 'fixture'], check=True)
        revision = subprocess.check_output(['git', '-C', source, 'rev-parse', 'HEAD'], text=True).strip()
        entry = {'url': str(source), 'revision': revision}
        download.git_checkout('fixture', entry, self.root / 'data')
        target = self.root / 'data/fixture/task.txt'
        self.assertEqual(target.read_text(), 'pinned task')
        target.write_text('unfinished work')
        with self.assertRaisesRegex(ValueError, 'without reset'):
            download.git_checkout('fixture', entry, self.root / 'data')
        self.assertEqual(target.read_text(), 'unfinished work')

    def test_plan_makes_no_data_directory(self):
        target = self.root / 'no-download'
        result = subprocess.run(['python3', str(download.HERE / 'download.py'), 'plan', 'jobbench',
                                 '--data-dir', str(target)], capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(result.stdout)['benchmark'], 'jobbench')
        self.assertFalse(target.exists())


if __name__ == '__main__':
    unittest.main()
