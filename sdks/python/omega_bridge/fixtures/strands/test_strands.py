"""Cloud-only acceptance of the installed bridge and strands-agents==1.65.0.

Run this file with -I -B after building the bridge dependency closure. No adapter
injection, SDK impersonation, PYTHONPATH, sitecustomize, or provider calls.
--expect-red requires exactly the sealed missing-adapter assertion failures.
"""
import asyncio
import copy
import hashlib
import http.client
import importlib
import importlib.metadata
import importlib.util
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import types
import unittest

FIXTURE = Path(__file__).resolve().parent
REPO = FIXTURE.parents[4]
DIST = REPO / 'packages/studio-adapter-bridge/dist'
BOOTSTRAP = DIST / 'omega_bridge/bootstrap.py'
ADAPTER = DIST / 'omega_bridge/adapters/strands.py'
UPSTREAM_SHA = '429c7297428a3542898af84ad0e25cb36308774132ec2fa17a333561df9d8a54'
ENTRY = 'quickstart.agent.agent'
RED_NAMES = (
    'test_optional_sdk_metadata_import',
    'test_real_type_and_public_alias_discovery',
    'test_c1_unchanged_quickstart_actual_child',
    'test_c2_native_isolation_actual_child_restart',
    'test_c3_real_stream_and_content_lane',
    'test_error_no_save_baseline_cleanup_across_loops',
    'test_close_overlap_and_registration_do_not_capture_live_state',
    'test_safe_namespace_and_external_configuration_limits',
    'test_real_sdk_interrupt_is_not_success',
    'test_storage_failure_precedes_final_and_releases_agent',
)
GUARD_NAMES = ('test_guard_pin_and_upstream_bytes', 'test_guard_installed_bridge_assets')


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def snapshot_path(directory, agent_id='default'):
    return directory / 'session/bridge/scopes/agent' / agent_id / 'snapshots/snapshot_latest.json'


def namespace(root, thread, run='run-1', entry=ENTRY):
    return root / 'adapters' / digest(entry) / ('threads' if thread is not None else 'runs') / digest(thread if thread is not None else run)


def state(directory, **extra):
    return dict(runId='unit', entryId='unit.agent', threadId='A', previous={'poison': True},
                history=[{'role': 'user', 'content': 'remember:P1-poison'}], resume=None,
                traceparent='', contentLane=True, dataDir=str(directory), **extra)


async def collect(adapter, agent, prompt, thread_state):
    return [event async for event in adapter.run(agent, prompt, thread_state)]


def final_text(events):
    finals = [e for e in events if e['kind'] == 'final']
    assert len(finals) == 1, 'exactly one final required'
    assert events[-1] is finals[0], 'final must be terminal'
    assert 'save' not in finals[0], 'native snapshots must not duplicate P1 save'
    output = finals[0]['output']
    assert output['type'] == 'agent_result', 'native AgentResult.to_dict output required'
    return ''.join(block.get('text', '') for block in output['message']['content'])


class Child:
    def __init__(self, case, project, data, home):
        self.case = case
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            self.port = sock.getsockname()[1]
        self.token = secrets.token_hex(32)
        home.mkdir(exist_ok=True)
        environment = {
            'PATH': '/usr/bin:/bin', 'HOME': str(home), 'LANG': 'C.UTF-8',
            'AWS_EC2_METADATA_DISABLED': 'true',
            'AWS_CONFIG_FILE': str(home / 'absent-config'),
            'AWS_SHARED_CREDENTIALS_FILE': str(home / 'absent-credentials'),
            'OTEL_SDK_DISABLED': 'true', 'OTEL_TRACES_EXPORTER': 'none',
            'OTEL_METRICS_EXPORTER': 'none', 'OTEL_LOGS_EXPORTER': 'none',
            'OMEGA_BRIDGE_PORT': str(self.port), 'OMEGA_BRIDGE_SERDE_RESTRICTED': '0', 'OMEGA_BRIDGE_TOKEN': self.token,
            'OMEGA_BRIDGE_PROTOCOL': 'omega-bridge/1', 'OMEGA_BRIDGE_DATA': str(data),
        }
        # Authentic installed asset, isolated project cwd, no positional target.
        self.process = subprocess.Popen([sys.executable, '-I', '-B', str(BOOTSTRAP)],
                                        cwd=project, env=environment,
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        case.addCleanup(self.stop)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline and self.process.poll() is None:
            try:
                status, body = self.request('GET', 'describe')
                if status == 200:
                    self.description = json.loads(body)
                    return
            except (ConnectionError, OSError, http.client.HTTPException):
                pass
            time.sleep(0.05)
        case.fail('actual installed bridge reaches authenticated describe without child logs')

    def stop(self):
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)

    def request(self, method, route, payload=None):
        connection = http.client.HTTPConnection('127.0.0.1', self.port, timeout=30)
        try:
            headers = {'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'}
            connection.request(method, '/omega-bridge/v1/' + route,
                               None if payload is None else json.dumps(payload), headers)
            response = connection.getresponse()
            return response.status, response.read()
        finally:
            connection.close()

    def run(self, prompt, thread='A', run='run-1', **overrides):
        body = dict(runId=run, entryId=ENTRY, threadId=thread, input=prompt,
                    previous=None, history=[], resume=None, traceparent='', contentLane=True)
        body.update(overrides)
        status, data = self.request('POST', 'runs', body)
        self.case.assertEqual(status, 200, 'bridge accepts the real adapter run')
        frames = []
        for block in data.decode().strip().split('\n\n'):
            lines = block.splitlines()
            kind = next(line[7:] for line in lines if line.startswith('event: '))
            payload = json.loads(next(line[6:] for line in lines if line.startswith('data: ')))
            frames.append({'kind': kind, **payload})
        return frames


class StrandsAcceptance(unittest.TestCase):
    def setUp(self):
        # Only test-owned directories are cleaned; never shared children or caches.
        scratch = REPO / '.omega/proof/strands'
        scratch.mkdir(parents=True, exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(prefix='acceptance-', dir=scratch)
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)

    def require_adapter(self):
        self.assertTrue(ADAPTER.is_file(), 'installed Strands adapter is present')

    def native(self):
        self.require_adapter()  # RED is a named assertion, never a collection/import error.
        if str(DIST) not in sys.path:
            sys.path.insert(0, str(DIST))
        if 'strands_proof_model' not in sys.modules:
            spec = importlib.util.spec_from_file_location('strands_proof_model', FIXTURE / 'project/quickstart/test_model.py')
            helper = importlib.util.module_from_spec(spec)
            sys.modules[spec.name] = helper
            spec.loader.exec_module(helper)
            # In-process checks also deny providers; no inherited credential use.
            helper.install(self.root / 'unit-audit.json')
        helper = sys.modules['strands_proof_model']
        # Keep the current test's audit destination alive across unittest cases.
        helper._AUDIT = self.root / 'unit-audit.json'
        from strands import Agent
        return importlib.import_module('omega_bridge.adapters.strands'), Agent, helper

    def start(self):
        self.require_adapter()
        project = self.root / 'project'
        shutil.copytree(FIXTURE / 'project', project)
        child = Child(self, project, self.root / 'data', self.root / 'home')
        self.assertEqual([e['id'] for e in child.description['entries']], [ENTRY],
                         'real SDK quickstart is discovered, not an empty/error catalog')
        return child, project

    def assert_audit(self, project, quickstart_calls=1):
        audit = json.loads((project / '.proof-audit.json').read_text())
        self.assertEqual(audit['sdk_version'], '1.65.0')
        self.assertEqual(audit['provider_constructions'], 0)
        self.assertEqual(audit['credential_sessions'], 0)
        self.assertEqual(audit['non_loopback'], 0)
        self.assertEqual(audit['quickstart_calls'], quickstart_calls)
        self.assertEqual(audit['factories'], 1)
        self.assertEqual(audit['isolated'], 1)
        self.assertTrue(audit['no_bytecode'])
        return audit

    def test_guard_pin_and_upstream_bytes(self):
        self.assertEqual(importlib.metadata.version('strands-agents'), '1.65.0')
        original = (FIXTURE / 'project/quickstart/agent.py').read_bytes()
        self.assertEqual(len(original), 151)
        self.assertEqual(hashlib.sha256(original).hexdigest(), UPSTREAM_SHA)

    def test_guard_installed_bridge_assets(self):
        for relative, expected in (
            ('omega_bridge/bootstrap.py', 'f30ba2aa8441509ba8b8c1a35f39b89fd55456898a2da38295d2db6563e6d43e'),
            ('omega_bridge/registry.py', '32c22ab3c58594329ff8aec734d54da77e3a763d758ad2fe80d6ceb6b6a2e3e7'),
        ):
            asset = DIST / relative
            self.assertTrue(asset.is_file(), 'build the actual bridge assets first')
            self.assertEqual(hashlib.sha256(asset.read_bytes()).hexdigest(), expected)

    def test_optional_sdk_metadata_import(self):
        self.require_adapter()
        code = '''import sys, importlib.abc, inspect
sys.path.insert(0, sys.argv[1])
class NoSDK(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname == 'strands' or fullname.startswith('strands.'):
            raise AssertionError('optional SDK imported during metadata')
sys.meta_path.insert(0, NoSDK())
from omega_bridge.adapters import strands
assert strands.IMPORT_ROOTS == ('strands',)
assert strands.ADAPTER_ID
assert inspect.isasyncgenfunction(strands.run)
assert 'strands' not in sys.modules
'''
        result = subprocess.run([sys.executable, '-I', '-B', '-S', '-c', code, str(DIST)],
                                cwd=self.root, env={'PATH': '/usr/bin:/bin', 'HOME': str(self.root)},
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)
        self.assertEqual(result.returncode, 0, 'metadata imports without optional SDK availability')

    def test_real_type_and_public_alias_discovery(self):
        adapter, Agent, helper = self.native()
        alpha = Agent(model=helper.ProofModel(), callback_handler=None)
        beta = Agent(model=helper.ProofModel(), callback_handler=None)
        module = types.ModuleType('exports')
        module.zulu = alpha
        module.alpha = alpha
        module.beta = beta
        module._hidden = Agent(model=helper.ProofModel(), callback_handler=None)
        module.fake = type('Agent', (), {'__call__': lambda self: None})()
        before = helper._COUNTS.copy()
        found = adapter.find(module)
        self.assertEqual([f.entry['id'] for f in found], ['exports.alpha', 'exports.beta'])
        self.assertIs(found[0].agent, alpha)
        self.assertIs(found[1].agent, beta)
        self.assertEqual(helper._COUNTS, before, 'find performs no inference or construction')
        for item in found:
            self.assertEqual(item.entry['framework'], 'strands-agents')
            self.assertEqual(item.entry['state'], 'native')
            self.assertEqual(item.entry['streams'], ['message'])
            self.assertFalse(item.entry['interrupts'])
            self.assertEqual(item.entry['requiredEnv'], [])

    def test_c1_unchanged_quickstart_actual_child(self):
        child, project = self.start()
        audit = self.assert_audit(project)
        self.assertEqual(audit['streams'], 1, 'unguarded upstream call really executes at import')
        events = child.run('hello')
        self.assertEqual(final_text(events), 'memory=(empty)')
        self.assertEqual(child.description['entries'][0]['state'], 'native')
        self.assertTrue(snapshot_path(namespace(self.root / 'data', 'A')).is_file())
        self.assertEqual(self.assert_audit(project)['streams'], 2)

    def test_c2_native_isolation_actual_child_restart(self):
        child, project = self.start()
        self.assertEqual(final_text(child.run('remember:red-coral', 'A')), 'memory=red-coral')
        self.assertEqual(final_text(child.run('recall', 'B')), 'memory=(empty)')
        self.assertEqual(final_text(child.run('remember:blue-stone', 'B')), 'memory=blue-stone')
        self.assertEqual(final_text(child.run('recall', 'A')), 'memory=red-coral')
        self.assertEqual(final_text(child.run('remember:run-only', None, run='one')), 'memory=run-only')
        self.assertEqual(final_text(child.run('recall', None, run='two')), 'memory=(empty)')
        saved = snapshot_path(namespace(self.root / 'data', 'A'))
        self.assertTrue(saved.is_file(), 'SDK latest snapshot exists in hashed bridge scope')
        native_data = json.loads(saved.read_text())
        self.assertEqual(native_data['schema_version'], '1.0')
        self.assertIn('messages', native_data['data'])
        first_pid = child.process.pid
        self.assert_audit(project)
        child.stop()
        self.assertIsNotNone(child.process.returncode, 'first actual child exited')
        restarted = Child(self, project, self.root / 'data', self.root / 'home')
        self.assertNotEqual(restarted.process.pid, first_pid)
        self.assertEqual(self.assert_audit(project)['streams'], 1, 'restart repeats upstream import call')
        events = restarted.run('recall', 'A', previous={'text': 'remember:poison'},
                               history=[{'role': 'user', 'content': 'remember:P1-poison'}])
        self.assertEqual(final_text(events), 'memory=red-coral')
        self.assertEqual(final_text(restarted.run('recall', 'B')), 'memory=blue-stone')
        restarted.stop()
        self.assert_audit(project)
        # Independent genuine SDK restore, not an adapter JSON parser/history store.
        adapter, Agent, helper = self.native()
        from strands.session import SnapshotSessionManager
        from strands.storage import LocalFileStorage
        restored = Agent(model=helper.ProofModel(), callback_handler=None)
        self.assertEqual(restored.agent_id, 'default', 'default storage ID is restart-stable')
        manager = SnapshotSessionManager('bridge', storage=LocalFileStorage(str(namespace(self.root / 'data', 'A'))))
        self.assertTrue(asyncio.run(manager.restore_snapshot(restored)))
        text = json.dumps(restored.messages)
        self.assertIn('red-coral', text)
        for excluded in ('blue-stone', 'P1-poison', 'run-only'):
            self.assertNotIn(excluded, text)

    def test_c3_real_stream_and_content_lane(self):
        child, project = self.start()
        events = child.run('remember:stream-marker')
        self.assertEqual([e['kind'] for e in events], ['message', 'message', 'final'])
        self.assertEqual([e['text'] for e in events[:-1]], ['memory=', 'stream-marker'])
        self.assertEqual(''.join(e['text'] for e in events[:-1]), final_text(events))
        hidden = child.run('recall', contentLane=False)
        self.assertEqual([e['kind'] for e in hidden], ['final'])
        self.assertEqual(final_text(hidden), 'memory=stream-marker')
        status, _ = child.request('POST', 'runs', dict(runId='resume', entryId=ENTRY,
            threadId='A', input='x', previous=None, history=[], resume={}, traceparent='', contentLane=True))
        self.assertEqual(status, 400, 'interrupts=false forbids bridge resume')
        self.assert_audit(project)

    def test_error_no_save_baseline_cleanup_across_loops(self):
        adapter, Agent, helper = self.native()
        prompt = [{'text': 'preserve configuration'}, {'cachePoint': {'type': 'default'}}]
        agent = Agent(model=helper.ProofModel(), callback_handler=None, system_prompt=prompt,
                      state={'nested': {'values': ['baseline']}})
        original = agent.take_snapshot(preset='session', include=['system_prompt']).data
        configuration = (agent.model, agent.hooks, agent.tool_registry, agent.callback_handler)
        directory = self.root / 'thread'
        events = asyncio.run(collect(adapter, agent, 'remember:durable', state(directory)))
        self.assertEqual(final_text(events), 'memory=durable')
        saved = snapshot_path(directory).read_bytes()
        with self.assertRaises(Exception):
            asyncio.run(collect(adapter, agent, 'fail', state(directory)))
        self.assertEqual(snapshot_path(directory).read_bytes(), saved, 'error never commits native state')
        self.assertEqual(agent.take_snapshot(preset='session', include=['system_prompt']).data, original)
        for actual, expected in zip((agent.model, agent.hooks, agent.tool_registry, agent.callback_handler), configuration):
            self.assertIs(actual, expected, 'original Agent configuration identity survives')
        # A separate asyncio.run means a new P3-style request loop.
        self.assertEqual(final_text(asyncio.run(collect(adapter, agent, 'recall', state(directory)))), 'memory=durable')
        self.assertEqual(final_text(asyncio.run(collect(adapter, agent, 'recall', state(self.root / 'fresh')))), 'memory=(empty)')
        self.assertEqual(agent.state.get(), {'nested': {'values': ['baseline']}})

    def test_close_overlap_and_registration_do_not_capture_live_state(self):
        adapter, Agent, helper = self.native()
        agent = Agent(model=helper.ProofModel(), callback_handler=None)
        module = types.ModuleType('later')
        module.agent = agent
        async def scenario():
            stream = adapter.run(agent, 'remember:uncommitted', state(self.root / 'first'))
            try:
                self.assertEqual((await anext(stream))['kind'], 'message')
                # Re-register while the real SDK has live mutated messages.
                self.assertIs(adapter.find(module)[0].agent, agent)
                with self.assertRaises(Exception):
                    await asyncio.to_thread(asyncio.run, collect(adapter, agent, 'recall', state(self.root / 'overlap')))
            finally:
                await stream.aclose()
        asyncio.run(scenario())
        self.assertFalse(snapshot_path(self.root / 'first').exists(), 'closure before final does not save')
        self.assertFalse(snapshot_path(self.root / 'overlap').exists())
        self.assertEqual(agent.messages, [], 'finally restores baseline')
        self.assertEqual(final_text(asyncio.run(collect(adapter, agent, 'recall', state(self.root / 'next')))), 'memory=(empty)')

    def test_safe_namespace_and_external_configuration_limits(self):
        adapter, Agent, helper = self.native()
        for invalid in ('../escape', '/absolute', '.', '..', 'a/b', 'a\\b'):
            agent = Agent(model=helper.ProofModel(), callback_handler=None)
            agent.agent_id = invalid  # Public mutable attribute; validate at the storage boundary too.
            with self.assertRaises(ValueError):
                asyncio.run(collect(adapter, agent, 'hello', state(self.root / 'unsafe')))
        self.assertFalse((self.root / 'unsafe').exists())
        from strands.session import SnapshotSessionManager
        from strands.storage import LocalFileStorage
        external = SnapshotSessionManager('existing', storage=LocalFileStorage(str(self.root / 'external')))
        configured = Agent(model=helper.ProofModel(), callback_handler=None, session_manager=external)
        with self.assertRaises(ValueError):
            asyncio.run(collect(adapter, configured, 'hello', state(self.root / 'stacked')))
        self.assertIs(configured._session_manager, external, 'no private session rewiring')
        hook_root = self.root / 'external-hook'
        hooked_manager = SnapshotSessionManager('bridge', storage=LocalFileStorage(str(hook_root)))
        hooked = Agent(model=helper.ProofModel(), callback_handler=None, hooks=[hooked_manager])
        self.assertIsNone(hooked._session_manager, 'the SDK also supports session persistence via hooks')
        module = types.ModuleType('hooked')
        module.agent = hooked
        with self.assertRaises(ValueError):
            adapter.find(module)
        with self.assertRaises(ValueError):
            asyncio.run(collect(adapter, hooked, 'remember:must-not-run', state(self.root / 'hook-stacked')))
        self.assertEqual(hooked.messages, [])
        self.assertFalse(snapshot_path(hook_root).exists(), 'no external SDK snapshot was written')
        self.assertFalse((self.root / 'hook-stacked').exists())
        class Stateful(helper.ProofModel):
            @property
            def stateful(self):
                return True
        stateful = Agent(model=Stateful(), callback_handler=None)
        with self.assertRaises(ValueError):
            asyncio.run(collect(adapter, stateful, 'hello', state(self.root / 'server-state')))
        self.assertFalse(snapshot_path(self.root / 'stacked').exists())
        self.assertFalse(snapshot_path(self.root / 'server-state').exists())

    def test_real_sdk_interrupt_is_not_success(self):
        adapter, Agent, helper = self.native()
        from strands import tool
        from strands.hooks import BeforeToolCallEvent, HookProvider
        class Approval(HookProvider):
            def register_hooks(self, registry):
                registry.add_callback(BeforeToolCallEvent, self.interrupt)
            def interrupt(self, event):
                event.interrupt('approval', reason='proof approval required')
        @tool(name='approval_tool')
        def approval_tool():
            """Require approval before this test-owned tool executes."""
            raise AssertionError('interrupted tool must not execute')
        agent = Agent(model=helper.ProofModel(), tools=[approval_tool], hooks=[Approval()], callback_handler=None)
        baseline = agent.take_snapshot(preset='session', include=['system_prompt'])
        genuine = asyncio.run(agent.invoke_async('interrupt'))
        self.assertEqual(genuine.stop_reason, 'interrupt', 'fixture produces a genuine SDK interrupt')
        self.assertTrue(genuine.interrupts)
        agent.load_snapshot(copy.deepcopy(baseline))
        with self.assertRaises(Exception):
            asyncio.run(collect(adapter, agent, 'interrupt', state(self.root / 'interrupted')))
        self.assertFalse(snapshot_path(self.root / 'interrupted').exists())
        self.assertEqual(agent.messages, [])

    def test_storage_failure_precedes_final_and_releases_agent(self):
        adapter, Agent, helper = self.native()
        agent = Agent(model=helper.ProofModel(), callback_handler=None)
        directory = self.root / 'broken'
        latest = snapshot_path(directory)
        latest.parent.parent.mkdir(parents=True)
        latest.parent.write_text('not-a-directory')  # SDK restore returns missing; real write must fail.
        observed = []
        async def fail():
            async for event in adapter.run(agent, 'remember:not-committed', state(directory)):
                observed.append(event)
        with self.assertRaises(Exception):
            asyncio.run(fail())
        self.assertIn('message', [e['kind'] for e in observed], 'real stream ran before SDK save failed')
        self.assertNotIn('final', [e['kind'] for e in observed])
        self.assertEqual(agent.messages, [])
        latest.parent.unlink()
        events = asyncio.run(collect(adapter, agent, 'recall', state(directory)))
        self.assertEqual(final_text(events), 'memory=(empty)')
        self.assertTrue(latest.is_file(), 'persistence completes before final is observed')


if __name__ == '__main__':
    expect_red = '--expect-red' in sys.argv
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(StrandsAcceptance)
    collected = sorted(test._testMethodName for test in suite)
    expected = sorted(RED_NAMES + GUARD_NAMES)
    if collected != expected:
        print('STRANDS_COLLECTION_MISMATCH')
        sys.exit(2)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    failed = sorted(test._testMethodName for test, _ in result.failures)
    errors = sorted(test._testMethodName for test, _ in result.errors)
    print('STRANDS_RESULT ' + json.dumps({'ran': result.testsRun, 'failures': failed,
          'errors': errors, 'skipped': len(result.skipped), 'expectRed': expect_red}, sort_keys=True))
    if expect_red:
        exact = (failed == sorted(RED_NAMES) and not errors and not result.skipped
                 and result.testsRun == len(RED_NAMES) + len(GUARD_NAMES)
                 and all('installed Strands adapter is present' in text for _, text in result.failures))
        sys.exit(0 if exact else 1)
    exact = (result.testsRun == len(expected) and not failed and not errors and not result.skipped)
    sys.exit(0 if exact and result.wasSuccessful() else 1)
