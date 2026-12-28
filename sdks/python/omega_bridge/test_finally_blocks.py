"""No `return`, `break` or `continue` leaves a `finally` block of the bridge: it hides the error on its way, and Python 3.14 and
later print a SyntaxWarning for it at every start. And what the one block that had one did stays as it was.

Run: python test_finally_blocks.py     (no LangGraph and no database needed)
"""
import ast
import asyncio
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT.parent))
from omega_bridge.adapters import langgraph


def leaving(tree):
    """The lines of the statements that leave a `finally` block."""
    found = []

    def walk(node, loop):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)):
            return
        if isinstance(node, ast.Return) or (isinstance(node, (ast.Break, ast.Continue)) and not loop):
            found.append(node.lineno)
        for child in ast.iter_child_nodes(node):
            walk(child, loop or isinstance(node, (ast.For, ast.AsyncFor, ast.While)))

    for node in ast.walk(tree):
        if isinstance(node, ast.Try):
            for statement in node.finalbody:
                walk(statement, False)
    return found


class Saver:
    def __init__(self):
        self.deleted = []

    async def setup(self):
        pass

    async def adelete_thread(self, thread):
        self.deleted.append(thread)


class FinallyBlocks(unittest.TestCase):
    def test_none_is_left_by_a_statement(self):
        files = [file for file in ROOT.rglob("*.py") if not file.name.startswith("test_") and "fixtures" not in file.parts]
        self.assertGreater(len(files), 20)
        self.assertEqual({str(file.relative_to(ROOT)): lines for file in files if (lines := leaving(ast.parse(file.read_bytes())))}, {})

    def run_once(self, paused, error):
        saver = Saver()

        async def run():
            with tempfile.TemporaryDirectory() as directory:
                state = {"threadId": None, "runId": "run-1", "dataDir": directory}
                keep = {"paused": False}
                async with langgraph._stateless_checkpoints(saver, state, keep):
                    keep["paused"] = paused
                    if error is not None:
                        raise error

        asyncio.run(run())
        return saver.deleted

    def test_a_run_that_ended_removes_its_rows_and_keeps_its_error(self):
        self.assertEqual(self.run_once(False, None), ["run-1"])
        for error in (RuntimeError("cut"), asyncio.CancelledError()):
            with self.assertRaises(type(error)):
                self.run_once(False, error)

    def test_a_kept_pause_stands(self):
        for error in (None, RuntimeError("cut"), asyncio.CancelledError()):
            self.assertEqual(self.run_once(True, error), [])


if __name__ == "__main__":
    unittest.main()
