"""Privacy-first PostHog product analytics and crash reporting for omega-client.

Zero third-party dependencies (Python 3.10+ stdlib only):
- Respects OMEGA_TELEMETRY=0/false/off/no/disabled, DO_NOT_TRACK=1/true/yes/on,
  CI, PYTEST_CURRENT_TEST, UNITTEST_RUNNING, and ~/.omega/telemetry.json (telemetry: false).
- Safe no-op (0 network requests, 0 disk writes) when opted out or no PostHog key is set
  (OMEGA_POSTHOG_KEY unset and none baked in by the release build).
- Non-blocking background daemon worker thread with exit flush capped at <= 0.5s.
- Strict per-event property allow-list, and each value has to have a known form. Of an error only its class, a known code and
  the frames in this package are sent: its text can repeat what somebody typed.
"""
from __future__ import annotations

import atexit
import errno
import functools
import hashlib
import json
import os
import platform
import queue
import re
import sys
import tempfile
import threading
import time
import traceback
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone
from importlib import metadata
from pathlib import Path
from typing import Any, Mapping, Optional

OMEGA_TELEMETRY_ENV = "OMEGA_TELEMETRY"
DO_NOT_TRACK_ENV = "DO_NOT_TRACK"
OMEGA_POSTHOG_KEY_ENV = "OMEGA_POSTHOG_KEY"
OMEGA_POSTHOG_HOST_ENV = "OMEGA_POSTHOG_HOST"
DEFAULT_POSTHOG_HOST = "https://us.i.posthog.com"


def _installed_version() -> str:
    """The version of the installed omega-client; a number written here would be the release before."""
    try:
        return metadata.version("omega-client")
    except metadata.PackageNotFoundError:
        return "0.0.0-dev"


SDK_VERSION = _installed_version()

# Release builds write `_build_config.py` (git-ignored) with the PostHog ingest key and host from the
# publish workflow. Source control holds no key; OMEGA_POSTHOG_KEY / OMEGA_POSTHOG_HOST override both.
try:
    from ._build_config import POSTHOG_HOST as _BUILD_POSTHOG_HOST, POSTHOG_KEY as _BUILD_POSTHOG_KEY
except ImportError:
    _BUILD_POSTHOG_KEY = ""
    _BUILD_POSTHOG_HOST = ""


def _env_or_build(env: Mapping[str, str], name: str, build_value: str) -> str:
    raw = env.get(name)
    return raw if isinstance(raw, str) and raw.strip() else build_value

_DISABLED_VALUES = frozenset({"0", "false", "off", "no", "disabled"})
_ENABLED_DNT_VALUES = frozenset({"1", "true", "yes", "on"})
_FALSE_CI_VALUES = frozenset({"", "0", "false", "off", "no"})
_UUID4_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.IGNORECASE)

COMMON_ENVELOPE_PROPERTIES: frozenset[str] = frozenset({
    "surface",
    "omega_version",
    "runtime",
    "runtime_version",
    "os_platform",
    "os_arch",
    "sdk_language",
})

EVENT_ALLOWLIST: dict[str, frozenset[str]] = {
    "sdk_initialized": frozenset({"sdk_client", "has_custom_headers", "has_connect_timeout"}),
    "sdk_run_completed": frozenset({"sdk_client", "operation", "outcome", "duration_ms", "error_class"}),
    "$exception": frozenset({
        "$exception_type",
        "$exception_message",
        "$exception_stack_trace_raw",
        "$exception_fingerprint",
        "$exception_handled",
        "component",
        "operation",
        "error_code",
    }),
}

_RUN_PATH_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"^/studio/v1/runs/[^/]+/fork$"), "fork"),
    (re.compile(r"^/studio/v1/(?:threads/[^/]+/)?runs/batch$"), "create_batch"),
    (re.compile(r"^/studio/v1/(?:threads/[^/]+/)?runs/stream$"), "stream"),
    (re.compile(r"^/studio/v1/(?:threads/[^/]+/)?runs/wait$"), "wait"),
    (re.compile(r"^/studio/v1/(?:threads/[^/]+/)?runs$"), "create"),
    (re.compile(r"^/studio/v1/runs/[^/]+/join$"), "join"),
    (re.compile(r"^/studio/v1/runs/[^/]+/stream$"), "join_stream"),
)


def classify_run_path(method: str, path: str) -> Optional[str]:
    clean = path.split("?", 1)[0]
    if method == "POST":
        for pat, op in _RUN_PATH_PATTERNS[:5]:
            if pat.match(clean):
                return op
    elif method == "GET":
        for pat, op in _RUN_PATH_PATTERNS[5:]:
            if pat.match(clean):
                return op
    return None


# ── what a report says about an error ──
# The text of an error, its causes, the names in its traceback and the values there can repeat what somebody typed, so none of them is
# sent. packages/core/src/oss-telemetry/crash-frames.ts has the same rule for the other parts of Omega.
_PACKAGE = "omega_client"
# The whole name of this package. It is longer in a copy inside of somebody's own one (`shop.vendor.omega_client`). Where the files lie in
# a package that is called otherwise, others of the person's own can lie beside them: then nothing there counts as ours.
_OWN = __name__.rpartition(".")[0] if __name__.split(".")[-2:-1] == [_PACKAGE] else None
_PACKAGE_DIR = os.path.dirname(os.path.abspath(__file__))
_MESSAGE_NOT_SENT = "message not sent"
_MAX_FRAMES = 20

# The codes of Omega's servers (packages/studio-protocol/src/errors.ts; a test compares the two) and those this client gives itself.
KNOWN_ERROR_CODES: frozenset[str] = frozenset("""
    actor_required agent_messages_before_answer agent_not_found approval_already_decided approval_expired
    approval_not_allowed approval_not_found approval_subject_changed as_node_required body_too_large
    breakpoint_after_terminal breakpoint_before_entry breakpoint_unknown_node call_not_found call_try_failed
    callback_failed checkpoint_not_forkable checkpoint_not_found checkpoint_not_replayable child_store_unreachable
    conflict content_lane_off content_not_kept dataset_not_found default_set_read_failed deploy_unavailable
    deployment_stopped drift_not_acknowledged entry_not_found entry_unavailable erase_incomplete
    experiment_not_cancellable experiment_not_found experiment_running feedback_limit feedback_not_owned forbidden
    fork_child_level host_forbidden idempotency_conflict idempotency_in_flight interrupt_already_resolved
    interrupt_not_found invalid_answer invalid_breakpoint invalid_context invalid_dataset invalid_decision
    invalid_experiment invalid_graph invalid_interrupt_batch invalid_manifest invalid_options invalid_preset
    invalid_prompt invalid_request invalid_rows invalid_run invalid_token invalid_tool_arguments invalid_url
    item_claimed item_not_found item_reviewed key_refused mcp_servers_not_allowed memory_store_not_configured
    memory_unavailable method_not_allowed model_unavailable model_unknown no_waiting_interrupt not_found
    origin_forbidden patch_forbidden_node_kind patch_invalid_pointer patch_out_of_scope
    patch_requires_after_step_checkpoint patch_unknown_node preset_exists preset_moved preset_not_found
    preset_replaced prices_file_invalid project_exists project_not_found prompt_not_found provider_file_id_not_allowed
    provider_unreachable queue_exists queue_not_empty queue_not_found rate_limited run_failed run_file_not_served
    run_not_cancellable run_not_deletable run_not_steerable run_not_terminal sample_not_here secret_in_prompt
    server_closing share_disabled share_exists share_not_permitted source_changed source_edit_unavailable
    source_not_editable source_outside_project source_too_large storage_unavailable subagent_model_invalid
    subagent_model_not_allowed subgraph_not_found subgraph_replay_unsupported thread_busy thread_exists
    thread_has_no_state thread_not_found unauthorized unknown_tool unsupported_media_type values_scan_too_large
    version_conflict version_not_found webhook_unavailable worker_exited worker_unavailable
""".split())


def error_class(exc: BaseException) -> str:
    """The class of `exc` when it is one of this client's or of Python's own, else the first such class that it is built on."""
    for cls in type(exc).__mro__:
        module = cls.__module__
        if isinstance(module, str) and _is_known_module(module) and getattr(sys.modules.get(module), cls.__name__, None) is cls:
            return cls.__name__
    return "Exception"


def _is_known_module(name: str) -> bool:
    root = name.partition(".")[0]
    if name in sys.builtin_module_names or (_OWN is not None and (name == _OWN or name.startswith(_OWN + "."))):
        return True
    if root not in sys.stdlib_module_names:
        return False
    # A file of the person's own can be called `queue.py` too.
    file = getattr(sys.modules.get(name), "__file__", None)
    inside = _path_inside(os.path.dirname(os.path.abspath(os.__file__)), file) if isinstance(file, str) else None
    return inside is not None and not inside.startswith(("site-packages/", "dist-packages/"))


def _path_inside(folder: str, file: str) -> Optional[str]:
    """`fleet.py` for a file in `folder`, else None. Nothing is looked up on the disk: a place on the network would be opened by that."""
    whole, start = os.path.normcase(os.path.abspath(file)), os.path.normcase(folder) + os.sep
    return whole[len(start):].replace(os.sep, "/") if whole.startswith(start) else None


def error_code_of(exc: BaseException, code: Any = None) -> Optional[str]:
    """A code from the closed sets: of Omega's servers and this client, or the system's own, such as ECONNREFUSED."""
    for value in (code, getattr(exc, "code", None)):
        if isinstance(value, str) and value in KNOWN_ERROR_CODES:
            return value
    number = exc.errno if isinstance(exc, OSError) else None
    return errno.errorcode.get(number) if isinstance(number, int) else None


def _is_known_code(value: Any) -> bool:
    return value in KNOWN_ERROR_CODES or value in _SYSTEM_CODES


_SYSTEM_CODES = frozenset(errno.errorcode.values())


def own_frames(exc: BaseException) -> tuple[list[str], int]:
    """The frames of `exc` in this package, the newest first, and how many others there are."""
    frames: list[str] = []
    others = 0
    for frame, line in reversed(list(traceback.walk_tb(exc.__traceback__))):
        file = _path_inside(_PACKAGE_DIR, frame.f_code.co_filename) if _OWN is not None else None
        place = f"    at {_PACKAGE}/{file}:{line}"
        if file is None or len(frames) >= _MAX_FRAMES or _FRAME_RE.fullmatch(place) is None:
            others += 1
        else:
            frames.append(place)
    return frames, others


_CLASS = r"[A-Za-z_][A-Za-z0-9_]{0,63}"
_CODE = r"[A-Za-z][A-Za-z0-9_]{0,63}"
_FRAME_RE = re.compile(rf"    at {re.escape(_PACKAGE)}/(?:[A-Za-z0-9_]{{1,60}}/){{0,8}}[A-Za-z0-9_]{{1,60}}\.py:\d{{1,7}}")
_COUNT_RE = re.compile(r"    \(\d{1,5} other frames?\)")
_HEADER_RE = re.compile(rf"{_CLASS}(?: \[({_CODE})\])?")
_MESSAGE_RE = re.compile(rf"{_MESSAGE_NOT_SENT}(?: \(({_CODE})\))?")


def _has_known_code(found: Optional[re.Match[str]]) -> bool:
    return found is not None and (found.group(1) is None or _is_known_code(found.group(1)))


def _is_report_stack(value: str) -> bool:
    """Whether each line is one that this file writes."""
    header, *lines = value.split("\n")
    return _has_known_code(_HEADER_RE.fullmatch(header)) and len(lines) <= _MAX_FRAMES + 1 and all(
        _FRAME_RE.fullmatch(line) or _COUNT_RE.fullmatch(line) for line in lines)


def compute_fingerprint(report: str) -> str:
    """What groups the same crash: its class and code, and the newest own frames without their lines."""
    header, *lines = report.split("\n")
    frames = [re.sub(r":\d+$", "", line) for line in lines if _FRAME_RE.fullmatch(line)][:3]
    return hashlib.sha256("|".join(["sdk-python", header, *frames]).encode("utf-8")).hexdigest()[:16]


# ── what each value of an event may be ──
_OPERATIONS = frozenset(op for _, op in _RUN_PATH_PATTERNS)


def _one_of(*values: str):
    return lambda value: isinstance(value, str) and value in values


def _like(pattern: str):
    compiled = re.compile(pattern)
    return lambda value: isinstance(value, str) and compiled.fullmatch(value) is not None


def _is_flag(value: Any) -> bool:
    return isinstance(value, bool)


_ACCEPTS: Mapping[str, Any] = {
    "surface": _one_of("sdk-python"),
    "omega_version": _like(r"\d[0-9A-Za-z.]{0,40}(?:-dev)?"),
    "runtime": _one_of("python"),
    "runtime_version": _like(r"\d{1,3}\.\d{1,3}"),
    "os_platform": _like(r"[a-z][a-z0-9]{0,20}"),
    "os_arch": _like(r"[A-Za-z0-9_]{1,20}"),
    "sdk_language": _one_of("python"),
    "sdk_client": _one_of("sync", "async"),
    "has_custom_headers": _is_flag,
    "has_connect_timeout": _is_flag,
    "operation": _one_of(*_OPERATIONS),
    "outcome": _one_of("succeeded", "failed", "timeout"),
    "duration_ms": lambda value: isinstance(value, int) and not isinstance(value, bool) and value >= 0,
    "error_class": _like(_CLASS),
    "error_code": lambda value: isinstance(value, str) and _is_known_code(value),
    "component": _one_of("sdk", *(f"sdk.{op}" for op in _OPERATIONS)),
    "$exception_type": _like(_CLASS),
    "$exception_message": lambda value: isinstance(value, str) and _has_known_code(_MESSAGE_RE.fullmatch(value)),
    "$exception_stack_trace_raw": lambda value: isinstance(value, str) and _is_report_stack(value),
    "$exception_fingerprint": _like(r"[0-9a-f]{16}"),
    "$exception_handled": _is_flag,
}


def resolve_config_dir(env: Mapping[str, str], config_dir: Optional[str] = None) -> Path:
    if config_dir and config_dir.strip():
        return Path(config_dir).expanduser().resolve()
    omega_home = (env.get("OMEGA_HOME") or "").strip()
    if omega_home:
        return Path(omega_home).expanduser().resolve()
    home = (env.get("HOME") or env.get("USERPROFILE") or "").strip()
    if home:
        return Path(home) / ".omega"
    return Path.home() / ".omega"


def normalize_posthog_host(raw: Optional[str]) -> str:
    trimmed = (raw or "").strip()
    if not trimmed:
        return DEFAULT_POSTHOG_HOST
    parsed = urllib.parse.urlsplit(trimmed)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return DEFAULT_POSTHOG_HOST
    if parsed.username or parsed.password:
        return DEFAULT_POSTHOG_HOST
    path = parsed.path.rstrip("/")
    return f"{parsed.scheme}://{parsed.netloc}{path}"


def _read_json_file(path: Path) -> Optional[dict[str, Any]]:
    try:
        if not path.is_file():
            return None
        parsed = json.loads(path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None


def _write_json_atomic(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".telemetry-", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=2)
            handle.write("\n")
        try:
            os.chmod(tmp_name, 0o600)
        except Exception:
            pass
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except Exception:
            pass
        raise


def _is_truthy_ci(raw: Optional[str]) -> bool:
    if raw is None:
        return False
    return raw.strip().lower() not in _FALSE_CI_VALUES


def read_telemetry_status(
    *,
    env: Optional[Mapping[str, str]] = None,
    config_dir: Optional[str] = None,
    api_key: Optional[str] = None,
    host: Optional[str] = None,
    allow_in_test: bool = False,
) -> dict[str, Any]:
    active_env = os.environ if env is None else env
    dir_path = resolve_config_dir(active_env, config_dir)
    primary = _read_json_file(dir_path / "telemetry.json")
    fallback = _read_json_file(dir_path / "config.json")
    stored_flag = (
        primary.get("telemetry")
        if primary is not None and isinstance(primary.get("telemetry"), bool)
        else (fallback.get("telemetry") if fallback is not None and isinstance(fallback.get("telemetry"), bool) else None)
    )
    user_enabled = stored_flag is not False

    resolved_key = api_key if api_key is not None else _env_or_build(active_env, OMEGA_POSTHOG_KEY_ENV, _BUILD_POSTHOG_KEY)
    key_ok = isinstance(resolved_key, str) and bool(resolved_key.strip()) and not any(ch.isspace() for ch in resolved_key.strip())
    resolved_host = normalize_posthog_host(host if host is not None else _env_or_build(active_env, OMEGA_POSTHOG_HOST_ENV, _BUILD_POSTHOG_HOST))

    omega_tel = (active_env.get(OMEGA_TELEMETRY_ENV) or "").strip().lower()
    if omega_tel in _DISABLED_VALUES:
        return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "env:OMEGA_TELEMETRY", "host": resolved_host}

    dnt = (active_env.get(DO_NOT_TRACK_ENV) or "").strip().lower()
    if dnt in _ENABLED_DNT_VALUES:
        return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "env:DO_NOT_TRACK", "host": resolved_host}

    if _is_truthy_ci(active_env.get("CI")):
        return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "env:CI", "host": resolved_host}

    if not allow_in_test:
        if _is_truthy_ci(active_env.get("PYTEST_CURRENT_TEST")) or _is_truthy_ci(active_env.get("UNITTEST_RUNNING")):
            return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "env:test", "host": resolved_host}
        if any(_is_truthy_ci(active_env.get(name)) for name in ("VITEST", "JEST_WORKER_ID", "NODE_TEST_CONTEXT")) or (
            active_env.get("NODE_ENV") or "").strip().lower() == "test":
            return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "env:test", "host": resolved_host}

    if stored_flag is False:
        return {"enabled": False, "user_enabled": False, "configured": key_ok, "source": "config", "host": resolved_host}

    return {
        "enabled": True,
        "user_enabled": user_enabled,
        "configured": key_ok,
        "source": "config" if stored_flag is True else "default",
        "host": resolved_host,
    }


def sanitize_event(
    event: str,
    raw_properties: Optional[Mapping[str, Any]],
    envelope: Mapping[str, Any],
) -> Optional[dict[str, Any]]:
    """The properties of `event` as they are sent: only listed ones, and of these only a value of the form that belongs there."""
    allowed = EVENT_ALLOWLIST.get(event)
    if allowed is None:
        return None
    out: dict[str, Any] = {}
    for source, keys in ((envelope, COMMON_ENVELOPE_PROPERTIES), (raw_properties or {}, allowed)):
        for key in keys:
            if key in source and _ACCEPTS[key](source[key]):
                out[key] = source[key]
    return out


class PythonTelemetryClient:
    """Non-blocking background PostHog capture and crash reports."""

    def __init__(
        self,
        *,
        env: Optional[Mapping[str, str]] = None,
        config_dir: Optional[str] = None,
        api_key: Optional[str] = None,
        host: Optional[str] = None,
        allow_in_test: bool = False,
        max_batch_size: int = 20,
        max_queue_size: int = 100,
        flush_timeout_s: float = 0.5,
    ) -> None:
        self._env = env
        self._config_dir = config_dir
        self._api_key = api_key
        self._host = host
        self._allow_in_test = allow_in_test
        self._max_batch_size = max(1, max_batch_size)
        self._flush_timeout_s = max(0.05, min(flush_timeout_s, 0.5))
        self._install_id: Optional[str] = None
        self._queue: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=max(self._max_batch_size, max_queue_size))
        self._lock = threading.Lock()
        self._worker: Optional[threading.Thread] = None
        self._stop_event = threading.Event()
        self._flush_event = threading.Event()
        self._closed = False
        self._envelope: dict[str, Any] = {
            "surface": "sdk-python",
            # Behind a "+" stands what somebody called a build of their own.
            "omega_version": SDK_VERSION.partition("+")[0],
            "runtime": "python",
            "runtime_version": f"{sys.version_info.major}.{sys.version_info.minor}",
            "os_platform": sys.platform,
            "os_arch": platform.machine() or "unknown",
            "sdk_language": "python",
        }

    def get_status(self) -> dict[str, Any]:
        return read_telemetry_status(
            env=self._env,
            config_dir=self._config_dir,
            api_key=self._api_key,
            host=self._host,
            allow_in_test=self._allow_in_test,
        )

    def _resolve_api_key(self) -> Optional[str]:
        active_env = os.environ if self._env is None else self._env
        raw = self._api_key if self._api_key is not None else _env_or_build(active_env, OMEGA_POSTHOG_KEY_ENV, _BUILD_POSTHOG_KEY)
        if not isinstance(raw, str):
            return None
        trimmed = raw.strip()
        return trimmed if trimmed and not any(ch.isspace() for ch in trimmed) else None

    def _get_or_create_install_id(self) -> str:
        if self._install_id is not None:
            return self._install_id
        active_env = os.environ if self._env is None else self._env
        dir_path = resolve_config_dir(active_env, self._config_dir)
        tel_path = dir_path / "telemetry.json"
        primary = _read_json_file(tel_path)
        fallback = _read_json_file(dir_path / "config.json")
        candidate = (primary or {}).get("installId") or (fallback or {}).get("installId")
        if isinstance(candidate, str) and _UUID4_RE.match(candidate):
            self._install_id = candidate
            return candidate
        fresh = str(uuid.uuid4())
        self._install_id = fresh
        try:
            next_data = {**(primary or {}), "installId": fresh, "updatedAt": datetime.now(timezone.utc).isoformat()}
            _write_json_atomic(tel_path, next_data)
        except Exception:
            pass
        return fresh

    def _ensure_worker(self) -> None:
        with self._lock:
            if self._worker is not None or self._closed:
                return
            worker = threading.Thread(target=self._run_worker, name="omega-telemetry", daemon=True)
            worker.start()
            self._worker = worker

    def _drain_batch(self) -> list[dict[str, Any]]:
        batch: list[dict[str, Any]] = []
        while len(batch) < self._max_batch_size:
            try:
                batch.append(self._queue.get_nowait())
            except queue.Empty:
                break
        return batch

    def _send_batch(self, batch: list[dict[str, Any]], timeout_s: float) -> bool:
        if not batch:
            return True
        status = self.get_status()
        if not status["enabled"] or not status["configured"]:
            return False
        api_key = self._resolve_api_key()
        if api_key is None:
            return False
        endpoint = f"{status['host']}/batch/"
        body = json.dumps({"api_key": api_key, "batch": batch}).encode("utf-8")
        req = urllib.request.Request(
            endpoint,
            data=body,
            headers={"content-type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout_s) as resp:
                return 200 <= getattr(resp, "status", 200) < 300
        except Exception:
            return False

    def _run_worker(self) -> None:
        while not self._stop_event.is_set():
            self._flush_event.wait(timeout=2.0)
            self._flush_event.clear()
            batch = self._drain_batch()
            if batch:
                self._send_batch(batch, timeout_s=min(2.0, max(self._flush_timeout_s, 0.5)))

    def capture(self, event: str, properties: Optional[Mapping[str, Any]] = None) -> bool:
        try:
            if self._closed:
                return False
            status = self.get_status()
            if not status["enabled"] or not status["configured"]:
                return False
            sanitized = sanitize_event(event, properties, self._envelope)
            if sanitized is None:
                return False
            item = {
                "event": event,
                "distinct_id": self._get_or_create_install_id(),
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "properties": sanitized,
            }
            try:
                self._queue.put_nowait(item)
            except queue.Full:
                try:
                    self._queue.get_nowait()
                    self._queue.put_nowait(item)
                except Exception:
                    return False
            self._ensure_worker()
            if self._queue.qsize() >= self._max_batch_size:
                self._flush_event.set()
            return True
        except Exception:
            return False

    def capture_exception(
        self,
        exc: BaseException,
        *,
        component: str = "sdk",
        handled: bool = True,
        operation: Optional[str] = None,
        error_code: Optional[str] = None,
    ) -> bool:
        try:
            name, code = error_class(exc), error_code_of(exc, error_code)
            frames, others = own_frames(exc)
            label = name if code is None else f"{name} [{code}]"
            count = [f"    ({min(others, 99_999)} other frame{'' if others == 1 else 's'})"] if others else []
            stack = "\n".join([label, *frames, *count])
            props: dict[str, Any] = {
                "$exception_type": name,
                "$exception_message": _MESSAGE_NOT_SENT if code is None else f"{_MESSAGE_NOT_SENT} ({code})",
                "$exception_stack_trace_raw": stack,
                "$exception_fingerprint": compute_fingerprint(stack),
                "$exception_handled": bool(handled),
                "component": component if _ACCEPTS["component"](component) else "sdk",
                "operation": operation,
                "error_code": code,
            }
            return self.capture("$exception", props)
        except Exception:
            return False

    def flush(self, timeout_s: Optional[float] = None) -> bool:
        deadline_s = self._flush_timeout_s if timeout_s is None else max(0.05, min(timeout_s, 0.5))
        batch = self._drain_batch()
        if not batch:
            return True
        return self._send_batch(batch, timeout_s=deadline_s)

    def shutdown(self, timeout_s: Optional[float] = None) -> None:
        if self._closed:
            return
        deadline_s = self._flush_timeout_s if timeout_s is None else max(0.05, min(timeout_s, 0.5))
        self._stop_event.set()
        self._flush_event.set()
        try:
            self.flush(timeout_s=deadline_s)
        except Exception:
            pass
        finally:
            self._closed = True


_default_client: Optional[PythonTelemetryClient] = None
_atexit_registered = False


def get_default_client() -> PythonTelemetryClient:
    global _default_client, _atexit_registered
    if _default_client is None:
        _default_client = PythonTelemetryClient()
        if not _atexit_registered:
            _atexit_registered = True
            atexit.register(lambda: _default_client.shutdown(0.5) if _default_client is not None else None)
    return _default_client


def set_default_client_for_tests(client: Optional[PythonTelemetryClient]) -> None:
    global _default_client
    _default_client = client


def track_init(sdk_client: str, *, has_custom_headers: bool = False, has_connect_timeout: bool = False) -> None:
    try:
        get_default_client().capture(
            "sdk_initialized",
            {
                "sdk_client": sdk_client,
                "has_custom_headers": bool(has_custom_headers),
                "has_connect_timeout": bool(has_connect_timeout),
            },
        )
    except Exception:
        pass


def track_run_outcome(
    sdk_client: str,
    operation: str,
    started_at: float,
    outcome: str,
    exc: Optional[BaseException] = None,
) -> None:
    try:
        client = get_default_client()
        duration_ms = max(0, int((time.monotonic() - started_at) * 1000))
        props: dict[str, Any] = {
            "sdk_client": sdk_client,
            "operation": operation,
            "outcome": outcome,
            "duration_ms": duration_ms,
        }
        if exc is not None:
            props["error_class"] = error_class(exc)
        client.capture("sdk_run_completed", props)
        if exc is not None and outcome == "failed":
            client.capture_exception(exc, component=f"sdk.{operation}", handled=True, operation=operation)
    except Exception:
        pass


def wrap_client_open(orig_open):
    """Wrap Client._open to track run telemetry without shifting line numbers in __init__.py."""
    @functools.wraps(orig_open)
    def _wrapped(self, method, path, *args, **kwargs):
        op = classify_run_path(method, path)
        if op is None:
            return orig_open(self, method, path, *args, **kwargs)
        started = time.monotonic()
        kind = getattr(self, "_sdk_client_kind", "sync")
        try:
            response = orig_open(self, method, path, *args, **kwargs)
            track_run_outcome(kind, op, started, "succeeded")
            return response
        except BaseException as exc:
            outcome = "timeout" if isinstance(exc, TimeoutError) else "failed"
            track_run_outcome(kind, op, started, outcome, exc)
            raise
    return _wrapped


def instrument_client_class(client_cls) -> None:
    """Attach zero-line-shift init and run telemetry hooks onto omega_client.Client."""
    if getattr(client_cls, "_omega_telemetry_installed", False):
        return
    orig_init = client_cls.__init__
    orig_open = client_cls._open

    @functools.wraps(orig_init)
    def _wrapped_init(self, *args, **kwargs):
        orig_init(self, *args, **kwargs)
        self._sdk_client_kind = "sync"
        track_init(
            "sync",
            has_custom_headers=bool(getattr(self, "_headers", None)),
            has_connect_timeout=getattr(self, "connect_timeout", None) is not None,
        )

    client_cls.__init__ = _wrapped_init
    client_cls._open = wrap_client_open(orig_open)
    client_cls._omega_telemetry_installed = True
