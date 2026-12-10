"""Google ADK through Omega's Python runtime child, over omega-bridge/1 (ANY-HARNESS-r2 P5.5).

ADK's own quickstart project (project/) runs unchanged, with no Omega manifest, against a model-only
Gemini stand-in reached through GOOGLE_GEMINI_BASE_URL. No key and no network to Google are used.
- C1: the runtime describes the quickstart's root_agent as a ready entry, and health answers 200.
- C2: two turns on one thread, with the runtime child stopped and started again between them on the
  same data directory; turn 2 sees turn 1. A second thread does not.
- C3: the run streams message frames (the model's chunks) and update frames (the tool call and its
  result), then one final frame whose output is the streamed text.
Also: without the content lane, updates carry tool names only; only root agents are offered, once
each; discovery offers nothing, and no error, where ADK is not installed; an agent in ADK's task mode
returns the value it passed to finish_task; text that two agents stream interleaved is sent once
each; the project is unchanged.

Cloud only. Run with a Python that has requirements.txt installed:
  <python> -I -B -m unittest discover -s <this folder> -p 'test_*.py' -v
"""
import asyncio
import hashlib
import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import types
import unittest
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT = HERE / "project"
SDK = HERE.parents[2]
BOOTSTRAP = SDK / "omega_bridge" / "bootstrap.py"
ENTRY = "my_agent.agent.root_agent"
TRACE = "00-" + "1" * 32 + "-" + "2" * 16 + "-01"


def digest(root):
    files = sorted(p for p in root.rglob("*") if p.is_file())
    return {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest() for p in files}


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def frames(text):
    """SSE text as [(event, data)] in order."""
    out = []
    for block in text.replace("\r\n", "\n").split("\n\n"):
        fields = dict(line.split(": ", 1) for line in block.splitlines() if ": " in line)
        if "event" in fields:
            out.append((fields["event"], json.loads(fields.get("data", "null"))))
    return out


class Runtime:
    """The runtime child, started as the bridge launcher starts it: python -I -B bootstrap.py, no target."""

    def __init__(self, data, standin):
        self.data, self.standin, self.process = data, standin, None

    def start(self):
        self.port, self.token = free_port(), secrets.token_hex(16)
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("PYTHON", "FI_", "OMEGA_", "GOOGLE_", "GEMINI_"))}
        env.update(OMEGA_BRIDGE_PORT=str(self.port), OMEGA_BRIDGE_SERDE_RESTRICTED="0", OMEGA_BRIDGE_TOKEN=self.token, OMEGA_BRIDGE_DATA=self.data,
                   OMEGA_BRIDGE_PROTOCOL="omega-bridge/1", GOOGLE_GENAI_USE_VERTEXAI="FALSE",
                   GOOGLE_GEMINI_BASE_URL=f"http://127.0.0.1:{self.standin}", GOOGLE_API_KEY="stand-in-not-a-key")
        self.process = subprocess.Popen([sys.executable, "-I", "-B", str(BOOTSTRAP)], cwd=PROJECT, env=env)
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline:
            try:
                if self.call("GET", "/omega-bridge/v1/health")[0] == 200:
                    return
            except OSError:
                pass
            if self.process.poll() is not None:
                raise AssertionError(f"runtime child exited with {self.process.returncode}")
            time.sleep(0.5)
        raise AssertionError("runtime child never became healthy")

    def stop(self):
        if self.process and self.process.poll() is None:
            self.process.terminate()
            self.process.wait(timeout=20)

    def call(self, method, path, body=None):
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=data, method=method,
                                         headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                return response.status, response.read().decode()
        except urllib.error.HTTPError as error:
            return error.code, error.read().decode()

    def run(self, thread, text, lane=True):
        status, body = self.call("POST", "/omega-bridge/v1/runs", {
            "runId": secrets.token_hex(8), "entryId": ENTRY, "threadId": thread, "input": text, "previous": None,
            "history": [], "resume": None, "traceparent": TRACE, "contentLane": lane})
        assert status == 200, (status, body[:300])
        return frames(body)


class GoogleAdkBridge(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.before = digest(PROJECT)
        cls.work = tempfile.mkdtemp(prefix="adk-bridge-")
        cls.log = os.path.join(cls.work, "standin.jsonl")
        port_file = os.path.join(cls.work, "standin.port")
        cls.standin = subprocess.Popen([sys.executable, "-I", "-B", str(HERE / "gemini_standin.py"), port_file, cls.log])
        deadline = time.monotonic() + 30
        while not (os.path.exists(port_file) and open(port_file).read()) and time.monotonic() < deadline:
            time.sleep(0.2)
        cls.runtime = Runtime(os.path.join(cls.work, "data"), int(open(port_file).read()))
        cls.runtime.start()

    @classmethod
    def tearDownClass(cls):
        cls.runtime.stop()
        cls.standin.terminate()
        cls.standin.wait(timeout=20)
        if os.path.exists(cls.log):
            # Paths, statuses and part kinds only: shows which wire assumption failed, if one did.
            for line in open(cls.log, encoding="utf-8"):
                print("STANDIN", line.strip(), file=sys.stderr)
        shutil.rmtree(cls.work, ignore_errors=True)

    def test_1_c1_describes_the_quickstart_agent_as_ready(self):
        status, body = self.runtime.call("GET", "/omega-bridge/v1/describe")
        self.assertEqual(status, 200)
        entries = [e for e in json.loads(body)["entries"] if e["id"] == ENTRY]
        self.assertEqual(len(entries), 1, body[:500])
        entry = entries[0]
        self.assertNotIn("loadError", entry)
        self.assertEqual((entry["label"], entry["framework"], entry["state"], entry["streams"], entry["interrupts"],
                          entry["requiredEnv"], entry.get("optionalEnv")),
                         ("root_agent", "google-adk", "native", ["message", "update"], False, [],
                          ["GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_CLOUD_PROJECT",
                           "GOOGLE_CLOUD_LOCATION", "GOOGLE_GEMINI_BASE_URL"]))
        self.assertEqual(self.runtime.call("GET", "/omega-bridge/v1/health")[0], 200)

    def test_2_c2_c3_a_thread_survives_a_restart_and_streams(self):
        first = self.runtime.run("thread-paris", "What time is it in Paris?")
        kinds = [kind for kind, _ in first]
        self.assertEqual(kinds[-1], "final", first)
        updates = [data["data"] for kind, data in first if kind == "update"]
        self.assertIn({"type": "tool_call", "name": "get_current_time", "args": {"city": "Paris"}}, updates)
        self.assertIn({"type": "tool_result", "name": "get_current_time",
                       "response": {"status": "success", "city": "Paris", "time": "10:30 AM"}}, updates)
        chunks = [data["text"] for kind, data in first if kind == "message"]
        self.assertGreaterEqual(len(chunks), 2, first)
        self.assertEqual("".join(chunks), "The time in Paris is 10:30 AM.")
        self.assertEqual(first[-1][1]["output"], "The time in Paris is 10:30 AM.")
        # The child stops and a new one starts on the same data directory: only ADK's store remains.
        self.runtime.stop()
        self.runtime.start()
        second = self.runtime.run("thread-paris", "Which city did I ask about?")
        self.assertEqual(second[-1], ("final", {"output": "You asked about Paris."}), second)
        other = self.runtime.run("thread-other", "Which city did I ask about?")
        self.assertEqual(other[-1], ("final", {"output": "You have not asked about a city yet."}), other)

    def test_3_without_the_content_lane_updates_carry_names_only(self):
        run = self.runtime.run("thread-lane", "What time is it in Lyon?", lane=False)
        self.assertEqual([kind for kind, _ in run if kind == "message"], [])
        self.assertEqual([data["data"] for kind, data in run if kind == "update"],
                         [{"type": "tool_call", "name": "get_current_time"},
                          {"type": "tool_result", "name": "get_current_time"}])
        self.assertEqual(run[-1][0], "final")

    def test_4_find_offers_root_agents_once(self):
        sys.path.insert(0, str(SDK))
        try:
            from google.adk.agents import Agent
            from omega_bridge.adapters import google_adk
        finally:
            sys.path.remove(str(SDK))
        child = Agent(name="child", model="gemini-flash-latest")
        parent = Agent(name="parent", model="gemini-flash-latest", sub_agents=[child])
        module = types.ModuleType("sample.agents")
        module.child, module.z_alias, module.a_alias, module._hidden = child, parent, parent, Agent(name="hidden")
        found = google_adk.find(module)
        self.assertEqual([f.entry["id"] for f in found], ["sample.agents.a_alias"])
        self.assertIs(found[0].agent, parent)
        self.assertEqual(google_adk.find(types.ModuleType("empty")), ())

    def test_5_find_without_adk_offers_nothing(self):
        python = shutil.which("python3")
        check = ("import sys, types; sys.path.insert(0, sys.argv[1])\n"
                 "try:\n    import google.adk\nexcept ImportError:\n    pass\nelse:\n    sys.exit(3)\n"
                 "from omega_bridge.adapters import google_adk\n"
                 "m = types.ModuleType('m'); m.x = object(); print(google_adk.find(m))")
        if not python:
            self.skipTest("no python3 on this machine")
        result = subprocess.run([python, "-I", "-B", "-c", check, str(SDK)], capture_output=True, text=True, timeout=60)
        if result.returncode == 3:
            self.skipTest("this python3 has ADK installed")
        self.assertEqual((result.returncode, result.stdout.strip()), (0, "()"), result.stderr[-500:])

    def adapter_run(self, agent, text):
        """One run of the adapter in this process, against the stand-in, as the runtime would drive it."""
        os.environ.update(GOOGLE_GEMINI_BASE_URL=f"http://127.0.0.1:{self.runtime.standin}",
                          GOOGLE_API_KEY="stand-in-not-a-key", GOOGLE_GENAI_USE_VERTEXAI="FALSE")
        sys.path.insert(0, str(SDK))
        try:
            from omega_bridge.adapters import google_adk
        finally:
            sys.path.remove(str(SDK))
        state = {"runId": secrets.token_hex(8), "entryId": "sample.agent", "threadId": None, "previous": None,
                 "history": [], "resume": None, "traceparent": TRACE, "contentLane": True,
                 "dataDir": tempfile.mkdtemp(dir=self.work)}

        async def frames_of():
            return [frame async for frame in google_adk.run(agent, text, state)]
        return asyncio.run(frames_of())

    def test_6_task_mode_returns_the_finish_task_result(self):
        from google.adk.agents import Agent
        tasker = Agent(name="tasker", model="gemini-flash-latest", mode="task", instruction="Do the task.")
        run = self.adapter_run(tasker, "Plan the trip.")
        # ADK's own task output: with no output_schema, finish_task's arguments, {"result": ...}.
        self.assertEqual(run[-1], {"kind": "final", "output": {"result": "Task finished: Plan the trip."}}, run)

    def test_7_interleaved_agents_stream_each_text_once(self):
        from google.adk.agents import BaseAgent
        from google.adk.events import Event
        from google.genai import types

        class Interleaving(BaseAgent):
            """Two agents' streams interleaved, as parallel sub-agents can deliver them."""

            async def _run_async_impl(self, ctx):
                for who, text, partial in (("alpha", "Alpha says hi.", True), ("beta", "Beta says hi.", True),
                                           ("alpha", "Alpha says hi.", False), ("beta", "Beta says hi.", False)):
                    yield Event(invocation_id=ctx.invocation_id, author=who, branch=f"interleave.{who}", partial=partial,
                                content=types.Content(role="model", parts=[types.Part(text=text)]))

        run = self.adapter_run(Interleaving(name="interleave"), "Say hi.")
        self.assertEqual([frame["text"] for frame in run if frame["kind"] == "message"],
                         ["Alpha says hi.", "Beta says hi."], run)
        self.assertEqual(run[-1], {"kind": "final", "output": "Beta says hi."}, run)

    def test_9_the_project_is_unchanged(self):
        self.assertEqual(digest(PROJECT), self.before)


if __name__ == "__main__":
    unittest.main()
