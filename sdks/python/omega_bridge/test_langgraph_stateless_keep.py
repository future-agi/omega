"""Deterministic installed Python-child tests for a stateless run that keeps its temporary thread (`onCompletion: keep`).

Native oracle: LangGraph's own runs `on_completion` is "delete" (default) or "keep"; a kept temporary thread stays a
durable thread. Real SDK, SQLite and child; no external provider calls.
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

import _pg_reads as P

SOURCE = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt
class State(TypedDict):
    value: str
    mode: str
def step(state):
    if state['mode'] == 'interrupt':
        interrupt('approval')
    return {'value': state['value'] + '-native'}
builder = StateGraph(State)
builder.add_node('step', step)
builder.add_edge(START, 'step')
builder.add_edge('step', END)
agent = builder.compile()
'''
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


class StatelessKeep(unittest.TestCase):
    def project(self):
        return S.project(SOURCE, graphs={'chosen': './selected.py:agent'})

    def test_r1_keep_interrupt_pauses_with_thread_id_and_resumes_like_native(self):
        with self.project() as root, S.child(root) as runtime:
            status, frames = request(runtime, 'kept', mode='interrupt', onCompletion='keep')
            self.assertEqual(status, 200)
            self.assertEqual(frames[-1], {'kind': 'interrupt', 'value': 'approval', 'threadId': 'kept'})
            self.assertGreater(rows(root, 'kept'), 0)
            status, frames = request(runtime, 'resumed', thread='kept', mode='interrupt', resume='yes')
            self.assertEqual(status, 200)
            values, _ = native('interrupt', resume='yes')
            self.assertEqual(frames[-1], {'kind': 'final', 'output': {'value': 'kept-native', 'mode': 'interrupt'}})
            self.assertEqual(values['mode'], 'interrupt')
            self.assertEqual(values['value'].endswith('-native'), True)

    def test_r2_keep_without_interrupt_leaves_readable_history_equal_to_native(self):
        with self.project() as root, S.child(root) as runtime:
            status, frames = request(runtime, 'kept', onCompletion='keep')
            self.assertEqual(status, 200)
            self.assertEqual(frames[-1], {'kind': 'final', 'output': {'value': 'kept-native', 'mode': 'ok'}, 'threadId': 'kept'})
            status, listed = history(runtime, 'kept')
            self.assertEqual(status, 200)
            _, expected = native('ok')
            checkpoints = listed['checkpoints']
            self.assertEqual([(item['next'], item['values']) for item in checkpoints], [([*n], v) for n, v in expected])

    def test_the_thread_id_is_on_the_response_head_before_any_event(self):
        with self.project() as root, S.child(root) as runtime:
            status, header, text = raw(runtime, body_of('kept', mode='interrupt', onCompletion='keep'))
            self.assertEqual((status, header), (200, 'kept'))
            self.assertTrue(text.startswith('event: interrupt') or text.startswith('event: update') or text.startswith('event: message'))
            self.assertNotIn('event: thread', text)
            status, header, _ = raw(runtime, body_of('plain'))
            self.assertEqual((status, header), (200, None))
            status, header, _ = raw(runtime, body_of('deleted', onCompletion='delete'))
            self.assertEqual((status, header), (200, None))
            status, header, _ = raw(runtime, body_of('owned', thread='mine', onCompletion='keep'))
            self.assertEqual((status, header), (200, None))  # A run on a named thread keeps that thread as always.

    def test_r3_delete_default_is_unchanged(self):
        for extra in ({}, {'onCompletion': 'delete'}):
            with self.project() as root, S.child(root) as runtime:
                status, frames = request(runtime, 'temporary', mode='interrupt', **extra)
                self.assertEqual(status, 200)
                # K3: the delete default keeps a run that ends at interrupt() until answered, cancelled or expired.
                self.assertEqual(frames[-1], {'kind': 'interrupt', 'value': 'approval', 'kept': 'paused', 'threadId': 'temporary'})
                self.assertGreater(rows(root, 'temporary'), 0)
                status, frames = request(runtime, 'finished', **extra)
                self.assertEqual(frames[-1], {'kind': 'final', 'output': {'value': 'finished-native', 'mode': 'ok'}})
                self.assertEqual(rows(root, 'finished'), 0)

    def test_r4_kept_thread_survives_a_child_restart(self):
        with self.project() as root:
            with S.child(root) as runtime:
                status, frames = request(runtime, 'kept', mode='interrupt', onCompletion='keep')
                self.assertEqual(frames[-1]['kind'], 'interrupt')
            with S.child(root) as restarted:
                status, frames = request(restarted, 'after-restart', thread='kept', mode='interrupt', resume='yes')
                self.assertEqual(status, 200)
                self.assertEqual(frames[-1], {'kind': 'final', 'output': {'value': 'kept-native', 'mode': 'interrupt'}})

    def test_r5_a_bad_value_is_refused_and_writes_nothing(self):
        for bad in ('forget', '', 1, None, True, ['keep'], {'keep': True}):
            with self.project() as root, S.child(root) as runtime:
                status, header, text = raw(runtime, body_of('refused', onCompletion=bad))
                self.assertEqual((status, header), (400, None), bad)
                self.assertEqual(json.loads(text), {'error': 'Invalid run request'})
                self.assertEqual(list(root.rglob('checkpoints.sqlite3')), [])
        with self.project() as root, S.child(root) as runtime:
            status, _, _ = raw(runtime, body_of('has space', onCompletion='keep'))  # A run id that cannot be a header value.
            self.assertEqual(status, 400)
            self.assertEqual(list(root.rglob('checkpoints.sqlite3')), [])

    def test_B24_keep_accepts_only_a_plain_token_up_to_200_characters(self):
        alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:-'
        token = (alphabet * 4)[:200]
        with self.project() as root, S.child(root) as runtime:
            for run in (token + 'Z', 'slash/token', 'token+plus', 'café'):
                with self.subTest(run=run):
                    status, header, text = raw(runtime, body_of(run, onCompletion='keep'))
                    self.assertEqual((status, header), (400, None))
                    self.assertEqual(json.loads(text), {'error': 'Invalid run request'})
                    self.assertEqual(rows(root, run), 0)
            self.assertEqual(list(root.rglob('checkpoints.sqlite3')), [])

            status, header, text = raw(runtime, body_of(token, onCompletion='keep'))
            self.assertEqual((status, header), (200, token))
            self.assertIn('event: final', text)
            self.assertGreater(rows(root, token), 0)
            code, listed = history(runtime, token)
            self.assertEqual(code, 200)
            self.assertEqual(listed['checkpoints'][0]['values'], {'value': token + '-native', 'mode': 'ok'})

    def test_B25_keep_and_delete_leave_a_named_thread_unchanged(self):
        responses = []
        with self.project() as root, S.child(root) as runtime:
            for setting in ('keep', 'delete'):
                with self.subTest(onCompletion=setting):
                    run, thread = setting + '-run', setting + '-thread'
                    payload = body_of(run, thread=thread, onCompletion=setting,
                                      input={'value': 'same-input', 'mode': 'ok'})
                    status, header, text = raw(runtime, payload)
                    self.assertEqual((status, header), (200, None))
                    # Compare the SSE event names and decoded payloads, not serialization details.
                    frames = [line if line.startswith('event: ') else json.loads(line[6:])
                              for line in text.splitlines() if line.startswith(('event: ', 'data: '))]
                    expected = {'value': 'same-input-native', 'mode': 'ok'}
                    self.assertEqual(frames[-2:], ['event: final', {'output': expected}])
                    responses.append(frames)
                    self.assertGreater(rows(root, thread), 0)
                    self.assertEqual(rows(root, run), 0)
                    code, listed = history(runtime, thread)
                    self.assertEqual(code, 200)
                    self.assertEqual(listed['checkpoints'][0]['values'], expected)
        self.assertEqual(responses[0], responses[1])

    def test_a_client_cannot_send_the_internal_marker(self):
        with self.project() as root, S.child(root) as runtime:
            status, header, _ = raw(runtime, body_of('plain', keptTemporaryThread=True))
            self.assertEqual((status, header), (200, None))
            self.assertEqual(rows(root, 'plain'), 0)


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
    spec = importlib.util.spec_from_file_location('_stateless_keep_selection', helper)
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
    unittest.defaultTestLoader.loadTestsFromTestCase(StatelessKeep).run(result)
    Path(args.out).write_text(json.dumps(result.rows, indent=2) + '\n')
    for row in result.rows:
        print(row['status'], row['id'])
    return int(any(row['status'] != 'PASS' for row in result.rows))


if __name__ == '__main__':
    sys.exit(main())
