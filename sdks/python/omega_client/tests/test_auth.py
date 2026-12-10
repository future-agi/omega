"""Project auth for omega serve: the omega_client.auth authoring API and its stdio worker.

The worker cases start `python -m omega_client.auth_serve` as a real local subprocess
and speak the line protocol to it. No server, model or network is used.
"""
import argparse
import importlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest

HERE = Path(__file__).resolve().parent
SRC = HERE.parent / "src"
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(SRC))
sys.dont_write_bytecode = True
import test_client as support

RESOURCES = ["server", "entries", "assistants", "threads", "runs", "receipts", "datasets", "experiments",
             "dev", "docs", "store", "metrics", "crons", "prompts", "projects", "annotationQueues", "prices"]
# The resource whose keys take read, write and delete only (agent-server serve/auth/python-auth.ts READ_WRITE_ONLY_RESOURCE).
READ_WRITE_ONLY = "annotationQueues"
ACTIONS = ["read", "search", "create", "update", "delete", "create_run", "cancel", "stream"]
NOT_READY = {"protocol": "omega-auth/1", "ready": False}
DENIED = {"allow": False, "status": 403, "reason": "Access denied"}


def noop(_request):
    return True


class AuthApiTests(unittest.TestCase):
    def setUp(self):
        self.module = importlib.import_module("omega_client.auth")
        self.auth = self.module.Auth()

    def test_resources_and_actions_match_the_server(self):
        self.assertEqual(list(self.module.RESOURCES), RESOURCES)
        self.assertEqual(list(self.module.ACTIONS), ACTIONS)

    def test_on_registers_keys_in_order_and_returns_the_handler(self):
        def create(_request):
            return True

        self.assertIs(self.auth.on("runs:create")(create), create)
        self.assertIs(self.auth.on("threads")(noop), noop)
        self.assertIs(self.auth.on("*")(noop), noop)
        self.assertEqual(list(self.auth._handlers), ["runs:create", "threads", "*"])
        self.assertIs(self.auth._handlers["runs:create"], create)

    def test_sugar_names_a_resource_or_a_resource_action(self):
        self.assertIs(self.auth.on.runs.create(noop), noop)
        self.auth.on.threads(noop)
        self.auth.on.threads.create_run(noop)
        self.auth.on("datasets").delete(noop)
        self.assertEqual(list(self.auth._handlers), ["runs:create", "threads", "threads:create_run", "datasets:delete"])

    def test_prompts_handlers_register_by_resource_and_action(self):
        self.assertIs(self.auth.on.prompts.create(noop), noop)
        self.auth.on("prompts").update(noop)
        self.assertEqual(list(self.auth._handlers), ["prompts:create", "prompts:update"])

    def test_crons_handlers_register_by_resource_and_action(self):
        def create(_request):
            return True

        self.assertIs(self.auth.on.crons.create(create), create)
        self.assertIs(self.auth.on.crons(noop), noop)
        self.assertIs(self.auth.on("crons:delete")(noop), noop)
        self.assertEqual(list(self.auth._handlers), ["crons:create", "crons", "crons:delete"])

    def test_every_resource_and_action_key_is_accepted(self):
        actioned = [resource for resource in RESOURCES if resource != READ_WRITE_ONLY]
        keys = ["*"] + RESOURCES + [f"{resource}:{action}" for resource in actioned for action in ACTIONS]
        for key in keys:
            self.auth.on(key)(noop)
        self.assertEqual(list(self.auth._handlers), keys)

    def test_projects_handlers_may_be_keyed_read_or_write(self):
        for key in ["projects", "projects:read", "projects:write"]:
            self.auth.on(key)(noop)
        self.assertEqual(list(self.auth._handlers), ["projects", "projects:read", "projects:write"])

    def test_prices_handlers_may_be_keyed_read_or_write(self):
        for key in ["prices", "prices:read", "prices:write"]:
            self.auth.on(key)(noop)
        self.assertEqual(list(self.auth._handlers), ["prices", "prices:read", "prices:write"])

    def test_annotation_queue_handlers_take_read_write_and_delete_only(self):
        for key in ["annotationQueues", "annotationQueues:read", "annotationQueues:write", "annotationQueues:delete"]:
            self.auth.on(key)(noop)
        self.assertEqual(list(self.auth._handlers),
                         ["annotationQueues", "annotationQueues:read", "annotationQueues:write", "annotationQueues:delete"])
        for key in ["annotationQueues:create", "annotationQueues:update", "annotationQueues:search", "annotationQueues:stream",
                    "annotationQueues:write:x"]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.auth.on(key)(noop)

    def test_unknown_keys_raise_value_error(self):
        for key in ["", "nope", "Runs", " runs", "runs:", ":create", "runs:nope", "runs:create:x", "*:read", "**",
                    "runs:*", "runs:write", "crons:write", "projects:write:x", "prices:write:x", "annotationqueues", 5, None]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.auth.on(key)(noop)
        for sugar in [lambda: self.auth.on.nope, lambda: self.auth.on.runs.nope, lambda: self.auth.on("*").read,
                      lambda: self.auth.on.runs.create.read]:
            with self.subTest(sugar=sugar), self.assertRaises(ValueError):
                sugar()(noop)
        self.assertFalse(hasattr(self.auth.on, "_private"))
        self.assertEqual(self.auth._handlers, {})

    def test_a_key_registers_once(self):
        def first(_request):
            return True

        self.auth.on.runs(first)
        with self.assertRaises(ValueError):
            self.auth.on("runs")(noop)
        self.auth.on("runs:read")(noop)
        with self.assertRaises(ValueError):
            self.auth.on.runs.read(noop)
        self.assertIs(self.auth._handlers["runs"], first)

    def test_a_single_authenticate(self):
        def authenticate(_request):
            return None

        self.assertIs(self.auth.authenticate(authenticate), authenticate)
        with self.assertRaises(ValueError):
            self.auth.authenticate(noop)
        self.assertIs(self.auth._authenticate, authenticate)


PROJECT = """
from omega_client.auth import Auth

print("import-noise")
auth = Auth()
USERS = {
    "Bearer good": {"id": "u1", "attributes": {"team": "blue", "n": [1, None]}},
    "Bearer extra": {"id": "u2", "kind": "user", "name": "Ada"},
    "Bearer wrong-kind": {"id": "u1", "kind": "token"},
    "Bearer blank": {"id": "  "},
    "Bearer number": {"id": 5},
    "Bearer text": "u1",
    "Bearer list-attributes": {"id": "u1", "attributes": [1]},
    "Bearer set-attributes": {"id": "u1", "attributes": {"x": {1, 2}}},
    "Bearer nan-attributes": {"id": "u1", "attributes": {"x": float("nan")}},
}
DECISIONS = {
    "allowStamp": {"allow": True, "metadata": {"owner": "u1"}},
    "allowFilter": {"allow": True, "filter": {"owner": "u1"}},
    "deny404": {"allow": False, "status": 404, "reason": "Not found"},
    "yes": True,
    "no": False,
    "badAllow": {"allow": "yes"},
    "noStatus": {"allow": False},
    "status401": {"allow": False, "status": 401, "reason": "x"},
    "statusFloat": {"allow": False, "status": 403.0, "reason": "x"},
    "reasonNumber": {"allow": False, "status": 403, "reason": 5},
    "metadataNumber": {"allow": True, "metadata": {"a": 1}},
    "filterList": {"allow": True, "filter": ["a"]},
    "truthyInt": 1,
    "none": None,
    "allowMisspelledFilter": {"allow": True, "filters": {"owner": "u1"}},
    "allowMisspelledMetadata": {"allow": True, "metadat": {"owner": "u1"}},
    "denyExtraKey": {"allow": False, "status": 403, "reason": "x", "detail": "y"},
}


@auth.authenticate
def authenticate(request):
    print("handler-noise")
    if request["headers"].get("authorization") == "Bearer raise":
        raise RuntimeError("secret-detail")
    return USERS.get(request["headers"].get("authorization"))


@auth.on("runs:create")
def runs_create(request):
    return {"allow": True, "metadata": {"op": request["operationId"], "who": request["principal"]["id"]}}


@auth.on.threads
def threads(request):
    return DECISIONS[request["operationId"]]


@auth.on("*")
def everything(request):
    raise ValueError("secret-detail")
"""

ASYNC_PROJECT = """
import asyncio
from omega_client.auth import Auth

auth = Auth()


@auth.authenticate
async def authenticate(request):
    await asyncio.sleep(0)
    return {"id": request["headers"]["authorization"][len("Bearer "):]}


@auth.on.runs.cancel
async def runs_cancel(request):
    await asyncio.sleep(0)
    return request["principal"]["id"] == "u1"
"""


# An async handler that keeps a resource bound to its event loop (as a cached aiohttp session would).
LOOP_PROJECT = """
import asyncio
from omega_client.auth import Auth

auth = Auth()
first = []


@auth.authenticate
async def authenticate(request):
    loop = asyncio.get_running_loop()
    if not first:
        first.append(loop)
    return {"id": "same" if first[0] is loop and not loop.is_closed() else "other"}
"""

def authenticate(request_id, authorization):
    return {"id": request_id, "op": "authenticate",
            "request": {"method": "GET", "pathname": "/studio/v1/runs", "headers": {"authorization": authorization}}}


def authorize(request_id, key, operation, resource, action, user="u1"):
    return {"id": request_id, "op": "authorize", "key": key,
            "request": {"operationId": operation, "resource": resource, "action": action, "method": "POST",
                        "pathname": "/studio/v1/x", "principal": {"kind": "user", "id": user}}}


class WorkerTests(unittest.TestCase):
    def start(self, source=PROJECT, name="auth", write=True):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = Path(folder.name) / "auth.py"
        if write:
            path.write_text(textwrap.dedent(source), encoding="utf-8")
        self.log = tempfile.TemporaryFile()
        self.addCleanup(self.log.close)
        env = dict(os.environ, PYTHONPATH=str(SRC), PYTHONDONTWRITEBYTECODE="1")
        process = subprocess.Popen([sys.executable, "-m", "omega_client.auth_serve", str(path), name],
                                   cwd=folder.name, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=self.log)
        self.addCleanup(self.stop, process)
        return process

    def stop(self, process):
        if process.poll() is None:
            process.kill()
        process.wait()
        for pipe in (process.stdin, process.stdout):
            try:
                pipe.close()
            except OSError:
                pass

    def stderr(self):
        self.log.seek(0)
        return self.log.read().decode("utf-8", "replace")

    def ready(self, process):
        line = process.stdout.readline()
        self.assertTrue(line.endswith(b"\n"), "the worker must write a handshake line")
        return json.loads(line)

    def ask(self, process, message):
        line = message if isinstance(message, bytes) else json.dumps(message).encode("utf-8")
        process.stdin.write(line + b"\n")
        process.stdin.flush()
        reply = process.stdout.readline()
        self.assertTrue(reply.endswith(b"\n"), "the worker must answer with one line")
        self.assertNotIn(b"secret-detail", reply)
        self.assertNotIn(b"noise", reply)
        return json.loads(reply)

    def finish(self, process):
        """Close stdin (EOF): the worker exits 0 and writes nothing more."""
        process.stdin.close()
        rest = process.stdout.read()
        self.assertEqual(process.wait(timeout=10), 0)
        self.assertEqual(rest, b"")

    def test_handshake_lists_handler_keys_in_order_and_eof_exits_zero(self):
        process = self.start()
        self.assertEqual(self.ready(process), {"protocol": "omega-auth/1", "ready": True,
                                               "handlers": ["runs:create", "threads", "*"]})
        self.finish(process)
        self.assertIn("import-noise", self.stderr())

    def test_authenticate_allows_and_refuses(self):
        process = self.start()
        self.ready(process)
        self.assertEqual(self.ask(process, authenticate(1, "Bearer good")),
                         {"id": 1, "user": {"id": "u1", "attributes": {"team": "blue", "n": [1, None]}}})
        self.assertEqual(self.ask(process, authenticate(2, "Bearer nobody")), {"id": 2, "user": None})
        self.assertEqual(self.ask(process, authenticate(3, "Bearer extra")), {"id": 3, "user": {"id": "u2"}})
        list_header = authenticate(4, "Bearer good")
        list_header["request"]["headers"]["x-team"] = ["a", "b"]
        self.assertEqual(self.ask(process, list_header)["user"]["id"], "u1")
        self.finish(process)
        self.assertIn("handler-noise", self.stderr())

    def test_authorize_allows_denies_and_maps_shorthand(self):
        process = self.start()
        self.ready(process)
        cases = [
            (authorize(1, "runs:create", "createRun", "runs", "create"),
             {"allow": True, "metadata": {"op": "createRun", "who": "u1"}}),
            (authorize(2, "threads", "allowStamp", "threads", "create"), {"allow": True, "metadata": {"owner": "u1"}}),
            (authorize(3, "threads", "allowFilter", "threads", "search"), {"allow": True, "filter": {"owner": "u1"}}),
            (authorize(4, "threads", "deny404", "threads", "read"),
             {"allow": False, "status": 404, "reason": "Not found"}),
            (authorize(5, "threads", "yes", "threads", "read"), {"allow": True}),
            (authorize(6, "threads", "no", "threads", "read"), DENIED),
        ]
        for message, decision in cases:
            with self.subTest(id=message["id"]):
                self.assertEqual(self.ask(process, message), {"id": message["id"], "decision": decision})
        self.finish(process)

    def test_async_handlers_are_awaited(self):
        process = self.start(source=ASYNC_PROJECT)
        self.assertEqual(self.ready(process)["handlers"], ["runs:cancel"])
        self.assertEqual(self.ask(process, authenticate(1, "Bearer u7")), {"id": 1, "user": {"id": "u7"}})
        self.assertEqual(self.ask(process, authorize(2, "runs:cancel", "cancelRun", "runs", "cancel")),
                         {"id": 2, "decision": {"allow": True}})
        self.assertEqual(self.ask(process, authorize(3, "runs:cancel", "cancelRun", "runs", "cancel", user="u2")),
                         {"id": 3, "decision": DENIED})
        self.finish(process)

    def test_async_handlers_share_one_event_loop_for_the_worker_life(self):
        process = self.start(source=LOOP_PROJECT)
        self.ready(process)
        for request_id in (1, 2, 3):
            with self.subTest(id=request_id):
                self.assertEqual(self.ask(process, authenticate(request_id, "Bearer any")),
                                 {"id": request_id, "user": {"id": "same"}})
        self.finish(process)

    def test_raising_or_malformed_handlers_give_error_without_detail(self):
        process = self.start()
        self.ready(process)
        request_id = 0
        for authorization in ["Bearer raise", "Bearer blank", "Bearer number", "Bearer text",
                              "Bearer list-attributes", "Bearer set-attributes", "Bearer nan-attributes",
                              "Bearer wrong-kind"]:
            request_id += 1
            with self.subTest(authorization=authorization):
                self.assertEqual(self.ask(process, authenticate(request_id, authorization)),
                                 {"id": request_id, "error": True})
        for operation in ["badAllow", "noStatus", "status401", "statusFloat", "reasonNumber", "metadataNumber",
                          "filterList", "truthyInt", "none", "allowMisspelledFilter",
                          "allowMisspelledMetadata", "denyExtraKey"]:
            request_id += 1
            with self.subTest(operation=operation):
                self.assertEqual(self.ask(process, authorize(request_id, "threads", operation, "threads", "read")),
                                 {"id": request_id, "error": True})
        request_id += 1
        self.assertEqual(self.ask(process, authorize(request_id, "*", "getInfo", "server", "read")),
                         {"id": request_id, "error": True})
        self.assertEqual(self.ask(process, authenticate(99, "Bearer good"))["user"]["id"], "u1")
        self.finish(process)
        self.assertIn("secret-detail", self.stderr())

    def test_malformed_lines_get_an_error_and_the_worker_keeps_going(self):
        process = self.start()
        self.ready(process)
        cases = [
            (b"not json", None),
            (b"[]", None),
            (b"\xff\xfe", None),
            (b'{"id": "9", "op": "authenticate", "request": {}}', None),
            (b'{"id": true, "op": "authenticate", "request": {}}', None),
            (b'{"id": 7}', 7),
            (b'{"id": 8, "op": "nope", "request": {}}', 8),
            (b'{"id": 10, "op": "authenticate", "request": []}', 10),
            (json.dumps(authorize(11, "runs:read", "getRun", "runs", "read")).encode(), 11),
            (json.dumps(authorize(12, ["threads"], "yes", "threads", "read")).encode(), 12),
        ]
        for line, request_id in cases:
            with self.subTest(line=line):
                self.assertEqual(self.ask(process, line), {"id": request_id, "error": True})
        self.assertEqual(self.ask(process, authorize(13, "threads", "yes", "threads", "read")),
                         {"id": 13, "decision": {"allow": True}})
        self.finish(process)

    def test_a_bad_export_is_not_ready_and_exits_two(self):
        cases = {
            "missing name": (PROJECT, "nope", True),
            "not an Auth": ("auth = object()\n", "auth", True),
            "no authenticate": ("from omega_client.auth import Auth\nauth = Auth()\n", "auth", True),
            "import raises": ("raise RuntimeError('secret-detail')\n", "auth", True),
            "import exits": ("import sys\nprint('import-noise')\nsys.exit(0)\n", "auth", True),
            "syntax error": ("def (:\n", "auth", True),
            "missing file": ("", "auth", False),
        }
        for label, (source, name, write) in cases.items():
            with self.subTest(case=label):
                process = self.start(source=source, name=name, write=write)
                out = process.stdout.read()
                self.assertEqual(process.wait(timeout=10), 2)
                self.assertEqual(out.decode("utf-8").splitlines(), [json.dumps(NOT_READY, separators=(",", ":"))])
                self.assertEqual(json.loads(out), NOT_READY)


def new_suite():
    # Only this module's cases, including when unittest discovers it.
    return unittest.TestSuite(case(name) for case in (AuthApiTests, WorkerTests)
                              for name in sorted(case.__dict__) if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, required=True, help="Absolute JSON report path")
    args = parser.parse_args()
    if not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=support.JsonResult).run(new_suite())
    report = {"evidence": "local-subprocess-worker", "native_acceptance": False,
              "tests_run": result.testsRun, "successful": result.wasSuccessful(),
              "counts": {status: sum(case["status"] == status for case in result.cases)
                         for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
