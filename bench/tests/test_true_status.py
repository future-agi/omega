"""True status: the root catalog's blocked suites state their status in neutral words,
and the behaviour matches: a blocked suite is never selected or run, and the README names exactly the blocked suites."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import re
import tempfile
import unittest
from unittest.mock import patch

ENTRY = Path(__file__).resolve().parents[1] / 'bench.py'
SPEC = importlib.util.spec_from_file_location('bench_entry_true_status', ENTRY)
bench = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bench)

PLANNING = re.compile(r'coming soon|roadmap|\byet\b|later phase|follow-up', re.IGNORECASE)
BLOCKED = sorted(name for name, row in bench.SUITES.items() if row['adapterStatus'] == 'blocked')


class BlockedSuitesStateTheirStatus(unittest.TestCase):
    def test_list_marks_every_blocked_suite_blocked_with_its_reason_in_neutral_words(self):
        self.assertGreater(len(BLOCKED), 0)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), patch.object(bench.subprocess, 'run', side_effect=AssertionError('list spawns nothing')):
            self.assertEqual(bench.main(['list']), 0)
        lines = {line.split()[0]: line for line in out.getvalue().splitlines() if line.strip()}
        for name in BLOCKED:
            self.assertRegex(lines[name], r'^\S+\s+blocked\s', name)
            self.assertIn(bench.SUITES[name]['limitations'], lines[name], name)
            self.assertNotRegex(bench.SUITES[name]['limitations'], PLANNING, name)

    def test_a_blocked_suite_is_never_selected_or_run(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            corpus = root / 'corpus.json'
            for name in BLOCKED:
                suite = bench.SUITES[name]
                rows = [{'id': name + '-1', 'family': suite['family'], 'category': 'x', 'prompt': 'p'}]
                corpus.write_text(json.dumps(rows))
                with patch.object(bench.subprocess, 'run', side_effect=AssertionError('a blocked suite spawns nothing')):
                    result = bench.prepare_selection(rows, suite, root / name, bench.digest(corpus.read_bytes()), corpus, 1, 1)
                self.assertEqual(result['status'], 'blocked', name)
                self.assertEqual(result['reason'], suite['limitations'], name)
                self.assertEqual((result['selectedCount'], result['executedCount'], result['evaluatedCount']), (0, 0, 0), name)
                self.assertFalse((root / name).exists(), name)

    def test_the_readme_names_exactly_the_blocked_suites(self):
        readme = (ENTRY.parent / 'README.md').read_text()
        table = {cells[0]: cells[3] for cells in (
            [cell.strip() for cell in line.strip().strip('|').split('|')] for line in readme.splitlines()
            if line.startswith('| ') and not line.startswith('| ---') and not line.startswith('| Catalog suite'))
            if len(cells) >= 4}
        self.assertEqual(sorted(name for name, status in table.items() if status == 'blocked'), BLOCKED)
        sentence = re.search(r'(\w+) adapters are currently blocked: ([^.]+)\.', readme)
        self.assertIsNotNone(sentence)
        words = {'six': 6, 'five': 5, 'seven': 7, 'four': 4, 'eight': 8}
        self.assertEqual(words[sentence.group(1).lower()], len(BLOCKED))
        self.assertEqual(len(re.split(r',\s*|\s+and\s+', sentence.group(2))), len(BLOCKED))


if __name__ == '__main__':
    unittest.main()
