"""Cloud-only unit checks using SDK 0.2.182 objects, with its IO methods patched.

Run after composing the real P3 registry: python -I -B /absolute/path/test_adapter.py
No fake SDK/Transport, provider, transcript reads, or live durability claims.
Imports of the new adapter occur inside tests so the tests-only commit collects.
"""

import builtins
import contextlib
import copy
import importlib
import importlib.metadata
import importlib.util
import inspect
import io
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
from types import ModuleType
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
ADAPTER = "omega_bridge.adapters.claude_agent_sdk"
SOURCE = Path(__file__).resolve().parents[2] / "adapters" / "claude_agent_sdk.py"
SESSION = "11111111-1111-4111-8111-111111111111"
ERROR = {"kind": "error", "message": "Claude Agent SDK execution failed", "code": "adapter_failed"}


def adapter(test):
    test.assertTrue(SOURCE.is_file(), "Missing product adapter: " + ADAPTER)
    return importlib.import_module(ADAPTER)


def sdk():
    return importlib.import_module("claude_agent_sdk")


def native(**options):
    return sdk().ClaudeSDKClient(options=sdk().ClaudeAgentOptions(
        tools=[], setting_sources=[], **options))


def result(**overrides):
    fields = dict(subtype="success", duration_ms=1, duration_api_ms=1,
                  is_error=False, num_turns=1, session_id=SESSION, result="complete")
    return sdk().ResultMessage(**{**fields, **overrides})


def text(value):
    return sdk().AssistantMessage(content=[sdk().TextBlock(text=value)], model="fixture-model")


def state(root):
    return dict(runId="run-1", entryId="agent.client", threadId="thread-1",
                previous=None, history=[], resume=None, traceparent="", contentLane=True,
                dataDir=str(root))


@contextlib.contextmanager
def io_calls(messages, fail_at=None):
    """Patch only documented IO methods on the actual installed SDK client."""
    calls = {"clients": [], "queries": [], "disconnected": [], "drained": False}

    async def connect(client):
        calls["clients"].append(client)
        if fail_at == "connect":
            raise RuntimeError("private fixture connect detail")

    async def query(client, prompt):
        calls["queries"].append((client, prompt))
        if fail_at == "query":
            raise RuntimeError("private fixture query detail")

    async def receive_response(client):
        for message in messages:
            if isinstance(message, Exception):
                raise message
            yield message
        calls["drained"] = True

    async def disconnect(client):
        calls["disconnected"].append(client)
        if fail_at == "disconnect":
            raise RuntimeError("private fixture disconnect detail")

    with contextlib.ExitStack() as stack:
        for name, method in (("connect", connect), ("query", query),
                             ("receive_response", receive_response), ("disconnect", disconnect)):
            stack.enter_context(mock.patch.object(sdk().ClaudeSDKClient, name, new=method))
        yield calls


class DiscoveryTests(unittest.TestCase):
    def test_metadata_import_without_optional_sdk_or_io(self):
        self.assertTrue(SOURCE.is_file(), "Missing product adapter: " + ADAPTER)
        real_import = builtins.__import__

        def without_sdk(name, *args, **kwargs):
            if name == "claude_agent_sdk" or name.startswith("claude_agent_sdk."):
                raise AssertionError("Metadata imported optional SDK")
            return real_import(name, *args, **kwargs)

        # The actual P3 registry must be present, not a product/test replacement.
        importlib.import_module("omega_bridge.registry")
        spec = importlib.util.spec_from_file_location("adapter_metadata_check", SOURCE)
        module = importlib.util.module_from_spec(spec)
        with mock.patch("builtins.__import__", side_effect=without_sdk), \
                mock.patch("os.open", side_effect=AssertionError("metadata IO")), \
                mock.patch("pathlib.Path.mkdir", side_effect=AssertionError("metadata IO")):
            spec.loader.exec_module(module)
        self.assertEqual(module.ADAPTER_ID, "claude-agent-sdk-python")
        self.assertEqual(module.IMPORT_ROOTS, ("claude_agent_sdk",))
        self.assertTrue(inspect.isasyncgenfunction(module.run))

    def test_actual_fixture_export_and_names_only_descriptor(self):
        module = adapter(self)
        self.assertEqual(importlib.metadata.version("claude-agent-sdk"), "0.2.182")
        spec = importlib.util.spec_from_file_location(
            "agent", Path(__file__).with_name("project") / "agent.py")
        project = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(project)
        with io_calls([]) as calls:
            found, = module.find(project)
        self.assertIs(found.agent, project.client)
        self.assertEqual(found.entry, dict(id="agent.client", label="client",
                         framework="claude-agent-sdk", state="native", streams=["message"],
                         interrupts=False, requiredEnv=["ANTHROPIC_API_KEY"],
                         optionalEnv=["ANTHROPIC_BASE_URL"]))
        self.assertEqual(calls["clients"], [])

    def test_native_aliases_subtypes_and_distinct_objects(self):
        module = adapter(self)
        project = ModuleType("agent")

        class NativeSubtype(sdk().ClaudeSDKClient):
            pass

        first, second = native(), NativeSubtype()
        project.z_alias, project.a_alias, project.second = first, first, second
        project._private = native()
        with io_calls([]) as calls:
            found = module.find(project)
        self.assertEqual([item.entry["id"] for item in found], ["agent.a_alias", "agent.second"])
        self.assertIs(found[0].agent, first)
        self.assertIs(found[1].agent, second)
        self.assertFalse(calls["clients"])

    def test_no_ducktyping_classname_or_wrapper_matches(self):
        module = adapter(self)
        project = ModuleType("agent")
        project.impostor = type("ClaudeSDKClient", (), {"options": None})()
        project.wrapper = lambda request: request
        project.client_class = sdk().ClaudeSDKClient
        self.assertEqual(module.find(project), ())

    def test_invalid_discovery_id_is_not_truncated_or_selected(self):
        module = adapter(self)
        for name in ("invalid/name", "a" * 65):
            with self.subTest(name=name):
                project = ModuleType(name)
                project.client = native()
                with self.assertRaises(ValueError):
                    module.find(project)


class RunTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)

    async def collect(self, module, client, prompt="hello", thread=None):
        return [frame async for frame in module.run(client, prompt, thread or state(self.root))]

    def assert_error(self, frames):
        self.assertEqual(frames[-1], ERROR)
        self.assertEqual(sum(frame["kind"] in ("final", "error", "interrupt") for frame in frames), 1)
        self.assertNotIn("private fixture", json.dumps(frames))

    def test_run_returns_async_generator(self):
        module = adapter(self)
        self.assertTrue(inspect.isasyncgenfunction(module.run))
        stream = module.run(native(), "hello", state(self.root))
        self.assertTrue(inspect.isasyncgen(stream))

    async def test_text_frames_natural_terminal_and_cleanup(self):
        module = adapter(self)
        original = native()
        with io_calls([text("one"), text("two"), result()]) as calls:
            frames = await self.collect(module, original)
        self.assertEqual(frames, [{"kind": "message", "text": "one"},
                                 {"kind": "message", "text": "two"},
                                 {"kind": "final", "output": "complete"}])
        self.assertTrue(calls["drained"])
        self.assertEqual(calls["disconnected"], calls["clients"])
        self.assertEqual(len(calls["clients"]), 1)
        self.assertIsNot(calls["clients"][0], original)

    async def test_copied_options_isolated_paths_and_no_mutation(self):
        module = adapter(self)
        original = native(model="fixture-model", cwd="/fixture-project",
                          env={"P4_FIXTURE_SETTING": "unchanged", "HOME": "/caller-home"})
        before = copy.copy(original.options)
        before.env = dict(original.options.env)
        before.tools = copy.copy(original.options.tools)
        thread = state(self.root)
        snapshot = copy.deepcopy(thread)
        with mock.patch.dict(os.environ, {"P4_ADAPTER_SENTINEL": "unchanged"}), \
                io_calls([result()]) as calls:
            frames = await self.collect(module, original, thread=thread)
            self.assertEqual(os.environ["P4_ADAPTER_SENTINEL"], "unchanged")
        self.assertEqual(frames[-1]["kind"], "final")
        options = calls["clients"][0].options
        self.assertIsNot(options, original.options)
        self.assertIsNot(options.env, original.options.env)
        self.assertIsNot(options.tools, original.options.tools)
        self.assertEqual(options.env["P4_FIXTURE_SETTING"], "unchanged")
        self.assertEqual((options.model, options.cwd), (before.model, before.cwd))
        for name in ("HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"):
            path = Path(options.env[name])
            self.assertTrue(path.is_relative_to(self.root))
            self.assertTrue(path.is_dir())
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o700)
        self.assertEqual(original.options, before)
        self.assertEqual(thread, snapshot)

    async def test_default_sdk_stream_handles_are_preserved_without_deepcopy(self):
        module = adapter(self)
        original = native()
        handles = {name: value for name, value in vars(original.options).items()
                   if isinstance(value, io.IOBase)}
        self.assertTrue(handles, "Pinned SDK default options must exercise the live I/O handle")
        with self.assertRaises(TypeError):
            copy.deepcopy(original.options)
        with io_calls([result()]) as calls:
            frames = await self.collect(module, original)
        self.assertEqual(frames, [{"kind": "final", "output": "complete"}])
        self.assertEqual(len(calls["clients"]), 1)
        self.assertEqual(calls["disconnected"], calls["clients"])
        for name, handle in handles.items():
            self.assertIs(getattr(calls["clients"][0].options, name), handle)
            self.assertIs(getattr(original.options, name), handle)

    async def test_exact_session_restore_with_fresh_client(self):
        module = adapter(self)
        with io_calls([result()]) as first:
            self.assertEqual((await self.collect(module, native()))[-1]["kind"], "final")
        with io_calls([result()]) as second:
            self.assertEqual((await self.collect(module, native(), "next"))[-1]["kind"], "final")
        self.assertIsNone(first["clients"][0].options.resume)
        self.assertEqual(second["clients"][0].options.resume, SESSION)
        self.assertFalse(second["clients"][0].options.continue_conversation)
        self.assertIsNot(first["clients"][0], second["clients"][0])
        self.assertEqual(first["clients"][0].options.env["CLAUDE_CONFIG_DIR"],
                         second["clients"][0].options.env["CLAUDE_CONFIG_DIR"])
        metadata = self.root / "session.json"
        self.assertEqual(json.loads(metadata.read_text()), {"session_id": SESSION})
        self.assertEqual(stat.S_IMODE(metadata.stat().st_mode), 0o600)

    async def test_new_namespace_never_inherits_other_session(self):
        module = adapter(self)
        with io_calls([result()]) as first:
            await self.collect(module, native())
        other = self.root / "other-thread"
        other.mkdir(mode=0o700)
        thread = state(other)
        thread["threadId"] = "thread-2"
        with io_calls([result(session_id="22222222-2222-4222-8222-222222222222")]) as second:
            await self.collect(module, native(), thread=thread)
        self.assertIsNone(second["clients"][0].options.resume)
        self.assertNotEqual(first["clients"][0].options.env["CLAUDE_CONFIG_DIR"],
                            second["clients"][0].options.env["CLAUDE_CONFIG_DIR"])

    async def test_no_history_or_previous_substitution_and_string_unchanged(self):
        module = adapter(self)
        thread = state(self.root)
        thread.update(previous={"private": "old-save"}, history=[
            {"role": "user", "content": "old-history"}])
        with io_calls([result()]) as calls:
            await self.collect(module, native(), "  original\ninput  ", thread)
        self.assertEqual(calls["queries"][0][1], "  original\ninput  ")

    async def test_json_input_and_structured_output(self):
        module = adapter(self)
        prompt = {"input": [None, True, 2, 3.5, "text"]}
        output = {"answer": [1, False, None]}
        with io_calls([result(structured_output=output)]) as calls:
            frames = await self.collect(module, native(), prompt)
        self.assertEqual(json.loads(calls["queries"][0][1]), prompt)
        self.assertEqual(frames, [{"kind": "final", "output": output}])

    async def test_nonfinite_or_nonjson_input_refused_before_connect(self):
        module = adapter(self)
        for value in (float("nan"), float("inf"), {1: "not-string-key"}, (1, 2), object()):
            with self.subTest(type=type(value).__name__), io_calls([result()]) as calls:
                self.assert_error(await self.collect(module, native(), value))
                self.assertEqual(calls["clients"], [])

    async def test_invalid_output_refused_without_metadata(self):
        module = adapter(self)
        for value in (float("nan"), float("inf"), {1: "invalid-key"}, object()):
            with self.subTest(type=type(value).__name__), io_calls([
                    result(structured_output=value)]) as calls:
                self.assert_error(await self.collect(module, native()))
                self.assertEqual(calls["disconnected"], calls["clients"])
                self.assertFalse((self.root / "session.json").exists())

    async def test_is_error_even_with_success_subtype(self):
        module = adapter(self)
        with io_calls([result(is_error=True, result="private fixture result detail")]) as calls:
            self.assert_error(await self.collect(module, native()))
        self.assertEqual(calls["disconnected"], calls["clients"])
        self.assertFalse((self.root / "session.json").exists())

    async def test_error_subtype_even_without_is_error(self):
        module = adapter(self)
        with io_calls([result(subtype="error_max_turns")]) as calls:
            self.assert_error(await self.collect(module, native()))
        self.assertEqual(calls["disconnected"], calls["clients"])

    async def test_missing_terminal_and_receive_failure_cleanup(self):
        module = adapter(self)
        for messages in ([], [text("partial")], [RuntimeError("private fixture receive detail")]):
            with self.subTest(count=len(messages)), io_calls(messages) as calls:
                self.assert_error(await self.collect(module, native()))
                self.assertEqual(calls["disconnected"], calls["clients"])
                self.assertFalse((self.root / "session.json").exists())

    async def test_connect_query_and_disconnect_failure_cleanup(self):
        module = adapter(self)
        for point in ("connect", "query", "disconnect"):
            with self.subTest(point=point), io_calls([result()], fail_at=point) as calls:
                self.assert_error(await self.collect(module, native()))
                self.assertEqual(calls["disconnected"], calls["clients"])
                self.assertFalse((self.root / "session.json").exists())

    async def test_generator_close_disconnects_without_session_commit(self):
        module = adapter(self)
        with io_calls([text("partial"), result()]) as calls:
            stream = module.run(native(), "hello", state(self.root))
            self.assertEqual(await anext(stream), {"kind": "message", "text": "partial"})
            await stream.aclose()
        self.assertEqual(calls["disconnected"], calls["clients"])
        self.assertFalse(calls["drained"])
        self.assertFalse((self.root / "session.json").exists())

    async def test_caller_preselected_session_and_interrupt_resume_refused(self):
        module = adapter(self)
        for option in ({"resume": SESSION}, {"session_id": SESSION},
                       {"continue_conversation": True}, {"fork_session": True}):
            with self.subTest(option=option), io_calls([result()]) as calls:
                self.assert_error(await self.collect(module, native(**option)))
                self.assertFalse(calls["clients"])
        thread = state(self.root)
        thread["resume"] = {"answer": "unsupported-interrupt"}
        with io_calls([result()]) as calls:
            self.assert_error(await self.collect(module, native(), thread=thread))
            self.assertFalse(calls["clients"])

    async def test_invalid_or_oversize_session_metadata_refused(self):
        module = adapter(self)
        for raw in ("not-json", "[]", "{}", '{"session_id":""}',
                    '{"session_id":"../other"}', '{"session_id":123}',
                    '{"session_id":"ok","extra":true}', " " * 513):
            with self.subTest(raw=raw[:40]), io_calls([result()]) as calls:
                (self.root / "session.json").write_text(raw)
                self.assert_error(await self.collect(module, native()))
                self.assertFalse(calls["clients"])
                self.assertEqual((self.root / "session.json").read_text(), raw)

    async def test_symlink_metadata_and_sdk_directories_refused(self):
        module = adapter(self)
        target = self.root / "synthetic-metadata"
        target.write_text(json.dumps({"session_id": SESSION}))
        link = self.root / "session.json"
        link.symlink_to(target)
        with io_calls([result()]) as calls:
            self.assert_error(await self.collect(module, native()))
            self.assertFalse(calls["clients"])
        link.unlink()
        target.unlink()
        for name in ("home", "config"):
            directory = self.root / name
            if directory.exists():
                directory.rmdir()
            directory.symlink_to(self.root, target_is_directory=True)
            with self.subTest(name=name), io_calls([result()]) as calls:
                self.assert_error(await self.collect(module, native()))
                self.assertFalse(calls["clients"])
            directory.unlink()

    async def test_invalid_native_session_id_refused(self):
        module = adapter(self)
        for session_id in (None, "", "../other", "x" * 129):
            with self.subTest(session_id=session_id), io_calls([result(session_id=session_id)]):
                self.assert_error(await self.collect(module, native()))
                self.assertFalse((self.root / "session.json").exists())

    async def test_atomic_metadata_replace_failure_keeps_previous_id(self):
        module = adapter(self)
        metadata = self.root / "session.json"
        metadata.write_text(json.dumps({"session_id": SESSION}))
        with io_calls([result(session_id="22222222-2222-4222-8222-222222222222")]), \
                mock.patch("os.replace", side_effect=OSError("private fixture replace detail")):
            self.assert_error(await self.collect(module, native()))
        self.assertEqual(json.loads(metadata.read_text()), {"session_id": SESSION})
        self.assertEqual(sorted(path.name for path in self.root.iterdir()),
                         ["config", "home", "session.json"])


if __name__ == "__main__":
    unittest.main()
