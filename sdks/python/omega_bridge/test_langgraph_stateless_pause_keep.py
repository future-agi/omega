"""Deterministic installed Python-child tests for K3: a stateless delete-after-run that ends at interrupt() keeps its pause.

Native oracle: langgraph-api deletes a temporary thread only when the run completes; one that is paused at interrupt()
keeps its checkpoints until it is answered. Bounds (fi-security): 100 kept pauses, 7 days. Real SDK, SQLite and child.
"""
import argparse
import asyncio
import hashlib
import http.client
import importlib.util
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
from urllib.parse import quote
import unittest
import os
import time

SOURCE = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt
class State(TypedDict):
    value: str
    mode: str
def step(state):
    if state['mode'] == 'interrupt':
        interrupt('approval')
    if state['mode'] == 'twice':
        interrupt('first')
        interrupt('second')
    return {'value': state['value'] + '-native'}
builder = StateGraph(State)
builder.add_node('step', step)
builder.add_edge(START, 'step')
builder.add_edge('step', END)
agent = builder.compile()
'''
import _pg_reads as P

S = None


def request(runtime, run, thread=None, mode='ok', **extra):
    return runtime.request('POST', 'runs', {
        'runId': run, 'entryId': 'chosen', 'threadId': thread,
        'input': {'value': run, 'mode': mode}, 'previous': None,
        'history': [], 'resume': None, 'traceparent': '', 'contentLane': True, **extra})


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
        with sqlite3.connect(database) as db:
            for table in ('checkpoints', 'writes'):
                count += db.execute(f'SELECT count(*) FROM {table} WHERE thread_id=?', (thread,)).fetchone()[0]
    return count


def history(runtime, thread):
    connection = http.client.HTTPConnection('127.0.0.1', runtime.port, timeout=15)
    try:
        connection.request('POST', '/omega-bridge/v1/threads/' + quote(thread, safe='') + '/history',
                           json.dumps({'entryId': 'chosen', 'limit': 100}).encode(),
                           {'Authorization': 'Bearer ' + runtime.token, 'Content-Type': 'application/json'})
        response = connection.getresponse()
        return response.status, json.loads(response.read(1048577))
    finally:
        connection.close()


def raw(runtime, body):
    """The response head and body of one run request, to read the thread id header."""
    connection = http.client.HTTPConnection('127.0.0.1', runtime.port, timeout=30)
    try:
        connection.request('POST', '/omega-bridge/v1/runs', json.dumps(body).encode(),
                           {'Authorization': 'Bearer ' + runtime.token, 'Content-Type': 'application/json'})
        response = connection.getresponse()
        return response.status, response.getheader('Omega-Bridge-Thread-Id'), response.read().decode()
    finally:
        connection.close()


def body_of(run, thread=None, mode='ok', **extra):
    return {'runId': run, 'entryId': 'chosen', 'threadId': thread, 'input': {'value': run, 'mode': mode}, 'previous': None,
            'history': [], 'resume': None, 'traceparent': '', 'contentLane': True, **extra}


def native(mode, resume=None):
    """The same graph on a real SQLite saver through the SDK alone: its final values and its history."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command

    async def go():
        namespace = {}
        exec(SOURCE.replace('agent = builder.compile()', 'agent = None'), namespace)
        with tempfile.TemporaryDirectory() as directory:
            async with AsyncSqliteSaver.from_conn_string(str(Path(directory) / 'native.sqlite3')) as saver:
                graph = namespace['builder'].compile(checkpointer=saver)
                config = {'configurable': {'thread_id': 't'}}
                values = await graph.ainvoke({'value': 'kept', 'mode': mode}, config)
                if resume is not None:
                    values = await graph.ainvoke(Command(resume=resume), config)
                states = [state async for state in graph.aget_state_history(config)]
                return values, [(state.next, state.values) for state in states]
    return asyncio.run(go())


def native(mode, resume=None):
    """The same graph on a real SQLite saver through the SDK alone: its final values and its history."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command

    async def go():
        namespace = {}
        exec(SOURCE.replace('agent = builder.compile()', 'agent = None'), namespace)
        with tempfile.TemporaryDirectory() as directory:
            async with AsyncSqliteSaver.from_conn_string(str(Path(directory) / 'native.sqlite3')) as saver:
                graph = namespace['builder'].compile(checkpointer=saver)
                config = {'configurable': {'thread_id': 't'}}
                values = await graph.ainvoke({'value': 'kept', 'mode': mode}, config)
                if resume is not None:
                    values = await graph.ainvoke(Command(resume=resume), config)
                states = [state async for state in graph.aget_state_history(config)]
                return values, [(state.next, state.values) for state in states]
    return asyncio.run(go())



def delete_thread(runtime, thread, entry=True):
    connection = http.client.HTTPConnection('127.0.0.1', runtime.port, timeout=15)
    try:
        payload = json.dumps({'entryId': 'chosen'}).encode() if entry else b''
        connection.request('DELETE', '/omega-bridge/v1/threads/' + quote(thread, safe=''), payload,
                           {'Authorization': 'Bearer ' + runtime.token, 'Content-Length': str(len(payload)),
                            **({'Content-Type': 'application/json'} if entry else {})})
        response = connection.getresponse()
        response.read()
        return response.status
    finally:
        connection.close()


def records(root):
    return sorted(root.rglob('kept-pause.json'))


class StatelessPauseKeep(unittest.TestCase):
    def project(self):
        return S.project(SOURCE, graphs={'chosen': './selected.py:agent'})

    def pause(self, runtime, run):
        status, frames = request(runtime, run, mode='interrupt')
        self.assertEqual(status, 200)
        return frames[-1]

    def test_KEPT_STATELESS_PAUSE_RESUMABLE(self):
        with self.project() as root, S.child(root) as runtime:
            last = self.pause(runtime, 'paused')
            # K3b: the terminal frame names the kept thread, the run's own id.
            self.assertEqual(last, {'kind': 'interrupt', 'value': 'approval', 'kept': 'paused', 'threadId': 'paused'})
            self.assertGreater(rows(root, 'paused'), 0)
            self.assertEqual(len(records(root)), 1)
            self.assertEqual(records(root)[0].parent.parent.name, 'threads')
            self.assertEqual(history(runtime, 'paused')[0], 200)  # The ordinary thread routes see it.
            # Answering goes through the thread route, with the thread id.
            status, frames = request(runtime, 'answer', thread='paused', mode='interrupt', resume='yes')
            self.assertEqual(status, 200)
            values, _ = native('interrupt', resume='yes')
            self.assertEqual(frames[-1], {'kind': 'final', 'output': {'value': 'paused-native', 'mode': 'interrupt'}})
            self.assertTrue(values['value'].endswith('-native'))

    def test_C71_invalid_resume_command_keeps_the_pause_for_a_corrected_answer(self):
        with self.project() as root, S.child(root) as runtime:
            self.assertEqual(self.pause(runtime, 'paused')['kind'], 'interrupt')
            before = history(runtime, 'paused')
            self.assertEqual(before[0], 200)
            self.assertTrue(before[1]['checkpoints'])
            marker, = records(root)
            marker_bytes = marker.read_bytes()

            async def persisted_pause():
                async with P.checkpoint_saver(marker.with_name('checkpoints.sqlite3')) as saver:
                    return [row async for row in saver.alist({'configurable': {'thread_id': 'paused'}})]

            saved = asyncio.run(persisted_pause())
            self.assertTrue(saved)
            status, frames = request(runtime, 'wrong', thread='paused', mode='interrupt',
                                     resume={'__omega_command__': {'resume_map': {'unknown-id': 'yes'}}})
            self.assertEqual(status, 200)
            self.assertEqual([(f['kind'], f.get('code')) for f in frames], [('error', 'invalid_resume_command')])
            self.assertEqual(history(runtime, 'paused'), before)
            self.assertEqual(asyncio.run(persisted_pause()), saved)
            self.assertEqual(records(root), [marker])
            self.assertEqual(marker.read_bytes(), marker_bytes)

            status, frames = request(runtime, 'corrected', thread='paused', mode='interrupt', resume='yes')
            self.assertEqual(status, 200)
            self.assertEqual(frames[-1], {'kind': 'final', 'output': {'value': 'paused-native', 'mode': 'interrupt'}})
            self.assertEqual((rows(root, 'paused'), records(root)), (0, []))

    def test_KEPT_ANSWER_THEN_DELETE(self):
        with self.project() as root, S.child(root) as runtime:
            self.pause(runtime, 'paused')
            self.assertGreater(rows(root, 'paused'), 0)
            status, frames = request(runtime, 'answer', thread='paused', mode='interrupt', resume='yes')
            self.assertEqual(frames[-1]['kind'], 'final')
            self.assertEqual(rows(root, 'paused'), 0)
            self.assertEqual(records(root), [])
            self.assertEqual(history(runtime, 'paused')[1].get('history', []), [])

    def test_KEPT_CANCEL_THEN_DELETE(self):
        with self.project() as root, S.child(root) as runtime:
            self.pause(runtime, 'paused')
            self.assertEqual(delete_thread(runtime, 'paused'), 200)
            self.assertEqual(rows(root, 'paused'), 0)
            self.assertEqual(records(root), [])

    def test_KEPT_TTL_EXPIRES_THEN_DELETE(self):
        with self.project() as root, S.child(root) as runtime:
            self.pause(runtime, 'old')
            self.pause(runtime, 'young')
            path = [p for p in records(root) if json.loads(p.read_text())['runId'] == 'old'][0]
            record = json.loads(path.read_text())
            record['createdAt'] = time.time() - 7 * 24 * 3600 - 60
            path.write_text(json.dumps(record))
            request(runtime, 'next')  # Every stateless start sweeps expired pauses.
            self.assertEqual(rows(root, 'old'), 0)
            self.assertGreater(rows(root, 'young'), 0)
            self.assertEqual(json.loads((path.parent / 'deleted-pause.json').read_text()),
                             {'runId': 'old', 'deleted': 'pause_expired'})
            self.assertFalse(path.exists())
            # K3b: a later answer gets 410 pause_expired with fixed text, and nothing runs.
            status, _, body = raw(runtime, body_of('late', thread='old', mode='interrupt', resume='yes'))
            self.assertEqual(status, 410)
            self.assertEqual(json.loads(body)['error'], 'pause_expired')
            self.assertEqual(rows(root, 'old'), 0)

    def test_KEPT_ANSWERED_INTO_A_NEW_PAUSE_IS_KEPT_AGAIN(self):
        with self.project() as root, S.child(root) as runtime:
            status, frames = request(runtime, 'again', mode='twice')
            self.assertEqual(frames[-1]['value'], 'first')
            created = json.loads(records(root)[0].read_text())['createdAt']
            # Answering a pause whose graph interrupts again keeps the pause, on the original clock.
            status, frames = request(runtime, 'answer', thread='again', mode='twice', resume='a')
            self.assertEqual(frames[-1]['kind'], 'interrupt')
            self.assertEqual((frames[-1]['value'], frames[-1].get('kept')), ('second', 'paused'))
            self.assertEqual(json.loads(records(root)[0].read_text())['createdAt'], created)
            self.assertGreater(rows(root, 'again'), 0)

    def test_KEPT_CAP_100_HOLDS_NO_EVICTION(self):
        with self.project() as root, S.child(root) as runtime:
            self.pause(runtime, 'first')
            runs = records(root)[0].parent.parent
            for index in range(99):
                directory = runs / hashlib.sha256(('filler-%d' % index).encode()).hexdigest()
                directory.mkdir(mode=0o700)
                (directory / 'kept-pause.json').write_text(json.dumps({'runId': 'filler-%d' % index, 'createdAt': time.time()}))
            self.assertEqual(len(records(root)), 100)
            last = self.pause(runtime, 'over')
            self.assertEqual(last['kind'], 'error')
            self.assertEqual(last['code'], 'stateless_pause_cap')
            self.assertEqual(rows(root, 'over'), 0)
            self.assertEqual(len(records(root)), 100)
            self.assertGreater(rows(root, 'first'), 0)  # Kept pauses are never evicted.

    def test_KEPT_ORG_ERASE_LEAVES_ZERO_ROWS(self):
        with self.project() as root, S.child(root) as runtime:
            self.pause(runtime, 'a')
            self.pause(runtime, 'b')
            for run in ('a', 'b'):
                self.assertEqual(delete_thread(runtime, run, entry=False), 200)
            self.assertEqual((rows(root, 'a'), rows(root, 'b')), (0, 0))
            self.assertEqual(records(root), [])

    def test_a_pause_that_is_not_an_interrupt_keeps_nothing(self):
        with self.project() as root, S.child(root) as runtime:
            status, frames = request(runtime, 'done')
            self.assertEqual(frames[-1]['kind'], 'final')
            self.assertEqual((rows(root, 'done'), records(root)), (0, []))


def main():
    global S
    parser = argparse.ArgumentParser()
    for name in ('bridge-root', 'bootstrap', 'fixture', 'registry-sha256', 'bootstrap-sha256', 'adapter-sha256', 'out'):
        parser.add_argument('--' + name, required=True)
    args = parser.parse_args()
    scratch = Path(args.out).resolve().parent
    scratch.mkdir(parents=True, exist_ok=True)
    tempfile.tempdir = str(scratch)
    helper = Path(__file__).with_name('test_langgraph_selection.py')
    assert hashlib.sha256(helper.read_bytes()).hexdigest() == 'b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58'
    spec = importlib.util.spec_from_file_location('_stateless_pause_keep_selection', helper)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    S.preflight(args)

    class Result(S.Result):
        def addError(self, test, error):
            import traceback
            traceback.print_exception(*error)
            super().addError(test, error)
        def addFailure(self, test, error):
            import traceback
            traceback.print_exception(*error)
            super().addFailure(test, error)
    result = Result()
    unittest.defaultTestLoader.loadTestsFromTestCase(StatelessPauseKeep).run(result)
    Path(args.out).write_text(json.dumps(result.rows, indent=2) + '\n')
    for row in result.rows:
        print(row['status'], row['id'])
    return int(any(row['status'] != 'PASS' for row in result.rows))


if __name__ == '__main__':
    sys.exit(main())
