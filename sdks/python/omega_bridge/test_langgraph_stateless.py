"""Deterministic installed Python-child stateless tests; no external provider calls."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

import _pg_reads as P

SOURCE = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt
from pathlib import Path
import asyncio
class State(TypedDict):
    value: str
    mode: str
async def step(state):
    if state['mode'] == 'hold':
        Path(__file__).with_name('started').touch()
        await asyncio.Event().wait()
    if state['mode'] == 'interrupt':
        interrupt('approval')
    if state['mode'] == 'error':
        raise ValueError('fixture failure')
    return {'value': state['value'] + '-native'}
builder = StateGraph(State)
builder.add_node('step', step)
builder.add_edge(START, 'step')
builder.add_edge('step', END)
agent = builder.compile()
'''
S = None

def request(runtime, run, thread=None, mode='ok'):
    return runtime.request('POST', 'runs', {
        'runId': run, 'entryId': 'chosen', 'threadId': thread,
        'input': {'value': run, 'mode': mode}, 'previous': None,
        'history': [], 'resume': None, 'traceparent': '', 'contentLane': True})

def pg_rows(root, thread):
    """Rows the child's Postgres checkpointer holds for the thread (checkpoints + checkpoint_writes + checkpoint_blobs)."""
    with P.sync_conn(root / '.data') as connection:
        count = 0
        for table in ('checkpoints', 'checkpoint_writes', 'checkpoint_blobs'):
            if connection.execute('SELECT to_regclass(%s) AS t', (table,)).fetchone()['t'] is not None:
                count += connection.execute(f'SELECT count(*) AS n FROM {table} WHERE thread_id = %s', (thread,)).fetchone()['n']
        return count


def rows(root, thread):
    if P.is_pg():
        return pg_rows(root, thread)
    count = 0
    for database in root.rglob('checkpoints.sqlite3'):
        if database.suffix in {'.sqlite', '.sqlite3'}:
            with sqlite3.connect(database) as db:
                for table in ('checkpoints', 'writes'):
                    count += db.execute(f'SELECT count(*) FROM {table} WHERE thread_id=?', (thread,)).fetchone()[0]
    return count

class Stateless(unittest.TestCase):
    def execute(self, mode='ok'):
        with S.project(SOURCE, graphs={'chosen': './selected.py:agent'}) as root:
            with S.child(root) as runtime:
                status, frames = request(runtime, 'temporary', mode=mode)
                self.assertEqual(status, 200)
            return frames, rows(root, 'temporary')

    def test_native_output_and_cleanup(self):
        frames, count = self.execute()
        self.assertEqual(frames[-1], {'kind': 'final', 'output': {'value': 'temporary-native', 'mode': 'ok'}})
        self.assertEqual(count, 0)

    def test_interrupt_is_kept_as_a_pause(self):
        # K3 replaces the old refusal: a stateless delete-run that ends at interrupt() keeps its pause.
        frames, count = self.execute('interrupt')
        self.assertEqual(frames[-1], {'kind': 'interrupt', 'value': 'approval', 'kept': 'paused', 'threadId': 'temporary'})
        self.assertGreater(count, 0)

    def test_error_cleanup(self):
        frames, count = self.execute('error')
        self.assertEqual(frames[-1]['kind'], 'error')
        self.assertEqual(count, 0)

    def test_cancel_cleanup(self):
        import time
        with S.project(SOURCE, graphs={'chosen': './selected.py:agent'}) as root:
            with S.child(root) as runtime, ThreadPoolExecutor(1) as pool:
                future = pool.submit(request, runtime, 'cancelled-run', None, 'hold')
                try:
                    deadline = time.monotonic() + 10
                    while not (root / 'started').exists() and time.monotonic() < deadline:
                        time.sleep(0.01)
                    self.assertTrue((root / 'started').exists())
                finally:
                    runtime.request('POST', 'runs/cancelled-run/cancel', {})
                status, frames = future.result(timeout=10)
                self.assertEqual(status, 200)
                self.assertEqual(frames[-1]['kind'], 'cancelled')
                self.assertEqual(rows(root, 'cancelled-run'), 0)

    async def reach_deletion(self, saver, task):
        """Bounded rendezvous: an early body failure or a missed deletion fails instead of hanging."""
        import asyncio
        entered = asyncio.create_task(saver.entered.wait())
        await asyncio.wait({entered, task}, timeout=10, return_when=asyncio.FIRST_COMPLETED)
        if entered.done() and not task.done():
            return
        # Release first so teardown cannot park forever in the shielded cleanup loop.
        entered.cancel()
        saver.release.set()
        if task.done():
            task.result()  # Surfaces the body's own early failure.
            self.fail('stateless cleanup settled before adelete_thread was released')
        task.cancel()
        self.fail('stateless cleanup never reached adelete_thread')

    def test_cleanup_survives_repeated_cancellation(self):
        import asyncio

        class Saver:
            def __init__(self):
                self.entered, self.release, self.deleted = asyncio.Event(), asyncio.Event(), []

            async def setup(self):
                pass

            async def adelete_thread(self, thread):
                self.entered.set()
                await self.release.wait()
                self.deleted.append(thread)

        async def scenario():
            saver = Saver()

            async def body():
                async with S.ADAPTER._stateless_checkpoints(saver, {'threadId': None, 'runId': 'shielded-run'}):
                    pass

            task = asyncio.create_task(body())
            await self.reach_deletion(saver, task)
            # A second cancellation lands while the first is already waiting on cleanup.
            for _ in range(2):
                task.cancel()
                for _ in range(5):
                    await asyncio.sleep(0)
            self.assertFalse(task.done())
            saver.release.set()
            with self.assertRaises(asyncio.CancelledError):
                await task
            return saver.deleted

        self.assertEqual(asyncio.run(scenario()), ['shielded-run'])

    def test_deletion_error_outranks_racing_cancellation(self):
        import asyncio

        class Saver:
            def __init__(self):
                self.entered, self.release = asyncio.Event(), asyncio.Event()

            async def setup(self):
                pass

            async def adelete_thread(self, thread):
                self.entered.set()
                await self.release.wait()
                raise ValueError('deletion failed: ' + thread)

        async def scenario():
            saver = Saver()

            async def body():
                async with S.ADAPTER._stateless_checkpoints(saver, {'threadId': None, 'runId': 'failed-delete'}):
                    pass

            task = asyncio.create_task(body())
            await self.reach_deletion(saver, task)
            # No await between these: deletion fails first, then the body wakes with the cancellation.
            saver.release.set()
            accepted = task.cancel()
            try:
                await task
            except BaseException as error:
                return accepted, error
            return accepted, None

        accepted, error = asyncio.run(scenario())
        self.assertTrue(accepted)
        self.assertIsInstance(error, ValueError)
        self.assertEqual(str(error), 'deletion failed: failed-delete')
        # Witness that the error came through the cancelled-while-done branch, not the plain shield path.
        self.assertIsInstance(error.__context__, asyncio.CancelledError)

    def test_concurrent_isolation_and_durable_control(self):
        with S.project(SOURCE, graphs={'chosen': './selected.py:agent'}) as root:
            with S.child(root) as runtime:
                request(runtime, 'seed', thread='durable')
                before = rows(root, 'durable')
                self.assertGreater(before, 0)
                with ThreadPoolExecutor(2) as pool:
                    futures = [pool.submit(request, runtime, run) for run in ('one', 'two')]
                    for run, future in zip(('one', 'two'), futures):
                        status, frames = future.result()
                        self.assertEqual(status, 200)
                        self.assertEqual(frames[-1]['output']['value'], run + '-native')
                self.assertEqual(rows(root, 'durable'), before)
                self.assertEqual(rows(root, 'one') + rows(root, 'two'), 0)

def main():
    global S
    parser = argparse.ArgumentParser()
    for name in ('bridge-root', 'bootstrap', 'fixture', 'registry-sha256', 'bootstrap-sha256', 'adapter-sha256', 'out'):
        parser.add_argument('--' + name, required=True)
    parser.add_argument('--suite', default='all')
    args = parser.parse_args()
    # All generated fixture projects stay under the ignored evidence tree.
    scratch = Path(args.out).resolve().parent
    scratch.mkdir(parents=True, exist_ok=True)
    tempfile.tempdir = str(scratch)
    helper = Path(__file__).with_name('test_langgraph_selection.py')
    assert hashlib.sha256(helper.read_bytes()).hexdigest() == 'b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58'
    spec = importlib.util.spec_from_file_location('_stateless_selection', helper)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    S.preflight(args)
    S.HARNESS.TERMINALS.add('cancelled')
    class Result(S.Result):
        def addError(self, test, error):
            import traceback
            traceback.print_exception(*error)
            super().addError(test, error)
    result = Result()
    unittest.defaultTestLoader.loadTestsFromTestCase(Stateless).run(result)
    Path(args.out).write_text(json.dumps(result.rows, indent=2) + '\n')
    for row in result.rows:
        print(row['status'], row['id'])
    return int(any(row['status'] != 'PASS' for row in result.rows))

if __name__ == '__main__':
    sys.exit(main())
