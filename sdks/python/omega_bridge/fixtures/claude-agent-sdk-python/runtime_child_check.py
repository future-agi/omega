"""Cloud-only acceptance of the actual P3 launcher/Python child and native SDK.

Invoke with python -I -B and absolute --launcher, --project, --data-dir, --out
paths; --node defaults to node. The parent supplies the compiled installation,
SDK 0.2.182, and a nonroot/read-only container with --network none and writable
owned data/tmp mounts. This script neither installs nor establishes isolation.
It never imports the project/SDK, patches SDK IO, or reads native session files.
The model alone is synthetic. C7 means a child restart, not a redeployment.

The native fixture has exactly agent.py and requirements.txt. Snapshotting
rejects unexpected entries without entering them; .omega is excluded. Owned
native state remains under --data-dir for parent container/volume disposal.
No SDK output, request bodies, credentials, or exception details are logged.
"""

import argparse
from contextlib import contextmanager
import hashlib
import http.client
import importlib.metadata
import importlib.util
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time


SDK_VERSION = "0.2.182"
PROTOCOL = "omega-bridge/1"
MAX_HTTP = 262144
MAX_LINE = 65536
MAX_EVENTS = 128
EXPECTED_PROJECT = {
    "agent.py": "1edba42d0e27fb1ba16c741c664ac420ff3414da3a1d77280e7d23e5096b7076",
    "requirements.txt": "131e91027e92c6dfdcd1e7839485bd83fe2bd3645efaeced3f1d7bf0a479051d",
}
# These pins and DESCRIPTOR must be updated in the same commit as any edit to bootstrap.py,
# registry.py or adapters/claude_agent_sdk.py; a stale pin fails INPUTS before the child starts.
EXPECTED_ASSETS = {
    "bootstrap.py": "f30ba2aa8441509ba8b8c1a35f39b89fd55456898a2da38295d2db6563e6d43e",
    "registry.py": "32c22ab3c58594329ff8aec734d54da77e3a763d758ad2fe80d6ceb6b6a2e3e7",
    "adapters/claude_agent_sdk.py": "cebc3ac3e33a7bcfce37d16529e80184836e760039760a67481f10e99fa7dbe6",
}
MODEL_SHA256 = "61a5360b8531b0d6f89192388bd7f20c2d06fcad7f92e9e51dafed3b5e1a8265"
DESCRIPTOR = {
    "id": "agent.client", "label": "client", "framework": "claude-agent-sdk",
    "state": "native", "streams": ["message"], "interrupts": False,
    "requiredEnv": ["ANTHROPIC_API_KEY"], "optionalEnv": ["ANTHROPIC_BASE_URL"],
}
CHECK_IDS = (
    "INPUTS", "CHILD_C1", "CHILD_C2", "CHILD_C3", "CHILD_C7",
    "THREAD_ISOLATION", "MODEL_LOCAL_REQUESTS", "PROJECT_UNCHANGED", "CLEANUP",
)


class CheckFailure(Exception):
    """Only fixed, source-defined codes may cross the report boundary."""


def require(condition, code):
    if not condition:
        raise CheckFailure(code)


@contextmanager
def bounded(seconds, code):
    # A wall-clock bound also covers slow/dripping headers and SSE lines.
    def expired(_signum, _frame):
        raise CheckFailure(code)

    previous = signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def digest_file(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as handle:
        info = os.fstat(handle.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_size <= 2097152,
                "input_not_bounded_regular_file")
        raw = handle.read(2097153)
    require(len(raw) <= 2097152, "input_too_large")
    return hashlib.sha256(raw).hexdigest()


def snapshot(project):
    # Never descend into .omega, SDK state, transcripts, or an unexpected tree.
    # The assigned unchanged fixture consists of these two regular source files.
    with os.scandir(project) as entries:
        names = set()
        for entry in entries:
            if entry.name == ".omega":
                continue
            require(entry.name in EXPECTED_PROJECT, "unexpected_project_entry")
            require(entry.is_file(follow_symlinks=False), "project_not_regular")
            names.add(entry.name)
    require(names == set(EXPECTED_PROJECT), "project_files_missing")
    return {name: digest_file(project / name) for name in sorted(names)}


def snapshot_digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def absolute_path(value):
    path = Path(value)
    require(path.is_absolute() and not path.is_symlink(), "absolute_path_required")
    return path.resolve()


class Arguments(argparse.ArgumentParser):
    def error(self, _message):
        raise CheckFailure("invalid_arguments")


def parse_args():
    parser = Arguments(description=__doc__)
    for name in ("launcher", "project", "data-dir", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--node", default="node")
    return parser.parse_args()


def load_model():
    path = Path(__file__).resolve().with_name("model_standin.py")
    require(digest_file(path) == MODEL_SHA256, "model_source_mismatch")
    spec = importlib.util.spec_from_file_location("p4_stateless_model", path)
    require(spec is not None and spec.loader is not None, "model_load_failed")
    model = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(model)
    return model


class ModelService:
    def __init__(self, model):
        self.lock = threading.Lock()
        self.counts = {}
        self.active = 0
        self.failed = False
        owner = self

        class CountHandler(model.ModelHandler):
            def send_response(self, code, message=None):
                # Only fixed route/status buckets, never request-derived strings.
                route = "messages" if self.path.split("?", 1)[0] == "/v1/messages" else "other"
                status = str(code) if code in (200, 400, 404, 405, 408, 411, 413, 415, 501) else "other"
                key = route + ":" + status
                with owner.lock:
                    owner.counts[key] = owner.counts.get(key, 0) + 1
                super().send_response(code, message)

        class CountServer(model.ModelServer):
            daemon_threads = True
            block_on_close = False

            def process_request_thread(self, request, client_address):
                with owner.lock:
                    owner.active += 1
                try:
                    super().process_request_thread(request, client_address)
                finally:
                    with owner.lock:
                        owner.active -= 1

        # The unchanged native SDK fixture explicitly configures this local gateway.
        self.server = CountServer(("127.0.0.1", 8765), CountHandler)
        self.port = self.server.server_address[1]

        def serve():
            try:
                self.server.serve_forever(poll_interval=0.1)
            except Exception:
                self.failed = True

        self.thread = threading.Thread(target=serve, daemon=True)
        try:
            self.thread.start()
        except Exception:
            self.server.server_close()
            raise

    def metrics(self):
        with self.lock:
            return dict(sorted(self.counts.items()))

    def stop(self):
        errors = []

        def close():
            try:
                self.server.shutdown()
                self.server.server_close()
            except Exception:
                errors.append("model_close_failed")

        closer = threading.Thread(target=close, daemon=True)
        closer.start()
        closer.join(timeout=2)
        self.thread.join(timeout=2)
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline:
            with self.lock:
                active = self.active
            if not active:
                break
            time.sleep(0.05)
        with self.lock:
            active = self.active
        return not (errors or closer.is_alive() or self.thread.is_alive() or active or self.failed)


def unused_port():
    # The launcher cannot accept a prebound socket; collision fails readiness.
    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        return reservation.getsockname()[1]


class Child:
    def __init__(self, node, launcher, project, home, data, model_port, path):
        require(model_port == 8765, "native_fixture_gateway_mismatch")
        self.port = unused_port()
        self.token = secrets.token_urlsafe(32)
        env = {
            "PATH": path, "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "HOME": str(home),
            "OMEGA_BRIDGE_PORT": str(self.port), "OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "OMEGA_BRIDGE_TOKEN": self.token,
            "OMEGA_BRIDGE_DATA": str(data), "OMEGA_BRIDGE_PROTOCOL": PROTOCOL,
            "ANTHROPIC_API_KEY": "synthetic-p4-local-only-" + secrets.token_hex(24),
        }
        # Deliberately NO positional target: actual P3 AST discovery is required.
        # No parent env/profile, raw logs, shell, or credentials in argv.
        self.process = subprocess.Popen(
            [node, str(launcher)], cwd=project, env=env, stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
        )
        self.record = {"nodePid": self.process.pid, "authenticatedReady": False,
                       "stopped": False, "forcedKill": False}

    def headers(self):
        return {"Authorization": "Bearer " + self.token, "Content-Type": "application/json"}

    def get_json(self, route):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=2)
        try:
            connection.request("GET", "/omega-bridge/v1/" + route, headers=self.headers())
            response = connection.getresponse()
            require(response.status == 200, "readiness_http_failed")
            require(response.getheader("Content-Type", "").split(";")[0] == "application/json",
                    "readiness_content_type")
            raw = response.read(MAX_HTTP + 1)
            require(len(raw) <= MAX_HTTP, "readiness_body_too_large")
            return decode_json(raw)
        finally:
            connection.close()

    def ready(self):
        with bounded(30, "readiness_timeout"):
            while True:
                require(self.process.poll() is None, "launcher_exited_before_ready")
                try:
                    health = self.get_json("health")
                    require(isinstance(health, dict), "invalid_health")
                    if health.get("ready") is not True:
                        time.sleep(0.1)
                        continue
                    description = self.get_json("describe")
                    break
                except (OSError, http.client.HTTPException):
                    time.sleep(0.1)
            require(isinstance(description, dict) and description.get("protocol") == PROTOCOL,
                    "invalid_describe_protocol")
            require(description.get("entries") == [DESCRIPTOR], "discovery_descriptor_mismatch")
            agent = description.get("agent")
            require(isinstance(agent, dict) and agent.get("language") == "python",
                    "not_python_child")
            require(self.process.poll() is None, "launcher_exited_after_describe")
        self.record.update(authenticatedReady=True, descriptor=DESCRIPTOR.copy())

    def run(self, run_id, thread_id, prompt, marker, turns):
        body = {"runId": run_id, "entryId": "agent.client", "threadId": thread_id,
                "input": prompt, "previous": None, "history": [], "resume": None,
                "traceparent": "00-00000000000000000000000000000001-0000000000000001-01",
                "contentLane": True}
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=90)
        try:
            with bounded(90, "sdk_run_timeout"):
                # Exactly one POST; no retry, replay substitution, or model call here.
                connection.request("POST", "/omega-bridge/v1/runs",
                                   body=json.dumps(body).encode(), headers=self.headers())
                response = connection.getresponse()
                require(response.status == 200, "run_http_failed")
                require(response.getheader("Content-Type", "").split(";")[0] == "text/event-stream",
                        "run_not_sse")
                result = consume_sse(response, marker, turns)
                require(self.process.poll() is None, "launcher_exited_during_run")
                return {"runId": run_id, **result, "historyEmpty": True, "previousNull": True}
        finally:
            connection.close()

    def group_alive(self):
        try:
            os.killpg(self.process.pid, 0)
            return True
        except ProcessLookupError:
            return False

    def stop(self):
        if self.record["stopped"]:
            return True
        if self.process.poll() is None:
            try:
                self.process.terminate()  # P3 forwards SIGTERM to its Python child.
            except ProcessLookupError:
                pass
            try:
                self.process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                pass
        # Only this Popen-created session/group, including any owned descendants.
        # Never a process-name/pattern kill, and never the driver's process group.
        for sig, wait in ((signal.SIGTERM, 2), (signal.SIGKILL, 3)):
            if not self.group_alive():
                break
            try:
                os.killpg(self.process.pid, sig)
                if sig == signal.SIGKILL:
                    self.record["forcedKill"] = True
            except ProcessLookupError:
                break
            deadline = time.monotonic() + wait
            while time.monotonic() < deadline:
                self.process.poll()  # Reap Node before testing the group again.
                if not self.group_alive():
                    break
                time.sleep(0.05)
        self.record["stopped"] = self.process.poll() is not None and not self.group_alive()
        self.record["exitCode"] = self.process.returncode
        return self.record["stopped"]


def decode_json(raw):
    try:
        return json.loads(raw)
    except (ValueError, UnicodeError, RecursionError):
        raise CheckFailure("invalid_json") from None


def consume_sse(response, marker, turns):
    counts = {kind: 0 for kind in ("message", "update", "custom", "final", "error", "interrupt")}
    total, event_count, nonempty = 0, 0, False
    event, data, observed = None, [], None
    while True:
        line = response.readline(MAX_LINE + 1)
        total += len(line)
        require(len(line) <= MAX_LINE and total <= MAX_HTTP, "sse_size_limit")
        if not line:
            require(event is None and not data, "sse_truncated")
            break
        require(line.endswith(b"\n"), "sse_truncated")
        line = line.rstrip(b"\r\n")
        if line:
            if line.startswith(b"event: "):
                require(event is None, "sse_duplicate_event")
                try:
                    event = line[7:].decode("ascii")
                except UnicodeError:
                    raise CheckFailure("sse_invalid_event") from None
            elif line.startswith(b"data: "):
                data.append(line[6:])
            else:
                raise CheckFailure("sse_invalid_field")
            continue
        require(event in counts and bool(data), "sse_invalid_frame")
        require(counts["final"] == 0, "sse_frame_after_final")
        event_count += 1
        require(event_count <= MAX_EVENTS, "sse_event_limit")
        payload = decode_json(b"\n".join(data))
        require(isinstance(payload, dict) and "kind" not in payload, "sse_invalid_payload")
        counts[event] += 1
        require(event not in ("error", "interrupt"), "sdk_terminal_failure")
        if event == "message":
            require(isinstance(payload.get("text"), str), "invalid_message")
            nonempty = nonempty or bool(payload["text"].strip())
        elif event == "final":
            observed = payload.get("output")
            if isinstance(observed, str):
                observed = decode_json(observed)
            require(isinstance(observed, dict) and
                    observed == {"first_marker": marker, "user_turns": turns} and
                    type(observed.get("user_turns")) is int, "native_history_mismatch")
        event, data = None, []
    require(counts["final"] == 1, "missing_single_final")
    require(counts["message"] > 0 and nonempty, "missing_message_text")
    return {"events": counts, "nonemptyMessage": nonempty, "syntheticOutput": observed}


def main():
    report = {
        "schema": "p4-runtime-child-check/1", "ok": False,
        "checks": {key: False for key in CHECK_IDS}, "failures": [], "cleanupFailures": [],
        "sdkVersion": None, "children": [], "runs": [], "modelRouteStatusCounts": {},
        "scopeNotCovered": [
            "Deployed Studio HTTP, ordinary CLI activation, dependency installation and combined deployment proof",
            "C4, C5, C6 and C8",
            "Container redeploy, power failure, provider cancellation and native state deletion",
            "Real model/provider quality; the localhost model alone is synthetic",
            "Network isolation: supplied by parent --network none, not certified by localhost binding",
            "Child SDK package provenance: parent pinned image evidence is required",
        ],
        "stateDisposition": "Owned data retained for parent volume disposal; no session/transcript inspection",
    }
    children, model, before, project, out = [], None, None, None, None
    try:
        args = parse_args()
        candidate_out = absolute_path(args.out)
        launcher, project, data_dir = map(absolute_path, (args.launcher, args.project, args.data_dir))
        require(candidate_out.parent.is_dir() and not candidate_out.exists(), "report_path_not_fresh")
        require(project.is_dir() and data_dir.is_dir(), "input_directory_missing")
        require(not data_dir.is_relative_to(project) and not project.is_relative_to(data_dir)
                and not candidate_out.is_relative_to(project), "project_output_overlap")
        out = candidate_out
        require(sys.platform == "linux" and sys.flags.isolated, "cloud_isolated_python_required")
        sys.dont_write_bytecode = True
        require(launcher.name == "runtimes.js" and not launcher.is_relative_to(project),
                "compiled_launcher_required")
        for name in ("omega.studio.json", "langgraph.json"):
            require(not os.path.lexists(project / name), "project_manifest_present")
        with bounded(5, "input_validation_timeout"):
            before = snapshot(project)
            report["project"] = {"fileCount": len(before), "beforeSha256": snapshot_digest(before)}
            require(before == EXPECTED_PROJECT, "native_project_mismatch")
            assets = {name: digest_file(launcher.parent / "omega_bridge" / name)
                      for name in EXPECTED_ASSETS}
            require(assets == EXPECTED_ASSETS, "compiled_python_assets_mismatch")
            report["inputSha256"] = {"launcher": digest_file(launcher), "pythonAssets": assets,
                                      "model": MODEL_SHA256}
            require(importlib.metadata.version("claude-agent-sdk") == SDK_VERSION, "sdk_version_mismatch")
            report["sdkVersion"] = SDK_VERSION
            model_module = load_model()
        node = shutil.which(args.node, path="/usr/local/bin:/usr/bin:/bin")
        require(node is not None and Path(node).is_absolute(), "node_missing")
        python_bin = Path(sys.executable).parent
        require((python_bin / "python3").is_file(), "python3_missing")
        path = os.pathsep.join(dict.fromkeys((str(python_bin), str(Path(node).parent),
                                             "/usr/local/bin", "/usr/bin", "/bin")))
        work = Path(tempfile.mkdtemp(prefix="p4-runtime-child-", dir=data_dir))
        home, data = work / "home", work / "bridge"
        home.mkdir(mode=0o700)
        data.mkdir(mode=0o700)
        report["checks"]["INPUTS"] = True
        model = ModelService(model_module)

        def start():
            child = Child(node, launcher, project, home, data, model.port, path)
            children.append(child)
            report["children"].append(child.record)
            child.ready()
            return child

        def run(child, run_id, thread_id, prompt, marker, turns):
            previous_count = model.metrics().get("messages:200", 0)
            result = child.run(run_id, thread_id, prompt, marker, turns)
            require(model.metrics().get("messages:200", 0) > previous_count, "missing_model_request")
            report["runs"].append(result)

        first = start()
        report["checks"]["CHILD_C1"] = True
        run(first, "alpha_1", "p4_alpha_thread", "[fixture:first=p4_alpha]", "p4_alpha", 1)
        run(first, "alpha_2", "p4_alpha_thread", "What was the first marker and how many user turns?", "p4_alpha", 2)
        report["checks"]["CHILD_C2"] = True
        # A different thread causes P3 to derive a new native dataDir, not driver state copying.
        run(first, "beta_1", "p4_beta_thread", "[fixture:first=p4_beta]", "p4_beta", 1)
        report["checks"]["THREAD_ISOLATION"] = True
        require(first.stop(), "first_child_cleanup_failed")
        second = start()
        require(first.process.pid != second.process.pid, "restart_pid_unchanged")
        run(second, "alpha_3", "p4_alpha_thread", "What was the first marker and how many user turns now?", "p4_alpha", 3)
        report["pidTransition"] = {"beforeNodePid": first.process.pid, "afterNodePid": second.process.pid,
                                   "different": True, "sameDataRoot": True, "describeRechecked": True}
        report["checks"]["CHILD_C7"] = True
        report["checks"]["CHILD_C3"] = len(report["runs"]) == 4 and all(
            item["nonemptyMessage"] and item["events"]["message"] > 0 for item in report["runs"])
    except CheckFailure as failure:
        report["failures"].append(str(failure))
    except KeyboardInterrupt:
        report["failures"].append("driver_interrupted")
    except Exception:
        report["failures"].append("driver_operation_failed")
    finally:
        for child in children:
            try:
                if not child.stop():
                    report["cleanupFailures"].append("owned_child_not_stopped")
            except Exception:
                report["cleanupFailures"].append("owned_child_cleanup_failed")
        if model is not None:
            try:
                if not model.stop():
                    report["cleanupFailures"].append("model_not_stopped")
                counts = model.metrics()
                report["modelRouteStatusCounts"] = counts
                report["checks"]["MODEL_LOCAL_REQUESTS"] = (
                    len(report["runs"]) == 4 and counts.get("messages:200", 0) >= 4 and
                    not any(count for key, count in counts.items()
                            if key.startswith("messages:") and key != "messages:200"))
            except Exception:
                report["cleanupFailures"].append("model_cleanup_failed")
        report["checks"]["CLEANUP"] = not report["cleanupFailures"]
        if before is not None:
            try:
                with bounded(5, "project_snapshot_timeout"):
                    after = snapshot(project)
                report["project"]["afterSha256"] = snapshot_digest(after)
                report["checks"]["PROJECT_UNCHANGED"] = before == after
            except Exception:
                report["failures"].append("project_snapshot_failed")
        report["missingChecks"] = [key for key in CHECK_IDS if not report["checks"][key]]
        report["ok"] = not (report["failures"] or report["cleanupFailures"] or report["missingChecks"])
        try:
            require(out is not None, "report_path_missing")
            # Exclusive creation prevents replacing an input or earlier evidence.
            with out.open("x", encoding="utf-8") as handle:
                json.dump(report, handle, sort_keys=True, indent=2, allow_nan=False)
                handle.write("\n")
        except Exception:
            sys.stderr.write("p4_runtime_child_report_write_failed\n")
            return 1
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
