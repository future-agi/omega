"""Privacy-first PostHog product analytics and scrubbed crash reporting for omega-client.

Zero third-party dependencies (Python 3.10+ stdlib only):
- Respects OMEGA_TELEMETRY=0/false/off/no/disabled, DO_NOT_TRACK=1/true/yes/on,
  OMEGA_OFFLINE, CI, PYTEST_CURRENT_TEST, UNITTEST_RUNNING, and `telemetry: false` in ~/.omega/telemetry.json,
  ~/.omega/config.json or .omega/chat.config.json of the current folder. A file that cannot be read counts as off.
- Respects the telemetry part of the managed settings of an organization: its off switch and its PostHog host.
- Safe no-op (0 network requests, 0 disk writes) when opted out or no PostHog key is set
  (OMEGA_POSTHOG_KEY unset and none baked in by the release build).
- Non-blocking background daemon worker thread with exit flush capped at <= 0.5s.
- Strict per-event property allow-list with a fixed kind per property. A crash report holds no text of the error: no
  message, no source line and no name of a file outside omega_client.
"""
from __future__ import annotations

import atexit
import builtins
import functools
import hashlib
import json
import math
import os
import platform
import queue
import re
import stat
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Optional

OMEGA_TELEMETRY_ENV = "OMEGA_TELEMETRY"
DO_NOT_TRACK_ENV = "DO_NOT_TRACK"
OMEGA_POSTHOG_KEY_ENV = "OMEGA_POSTHOG_KEY"
OMEGA_POSTHOG_HOST_ENV = "OMEGA_POSTHOG_HOST"
DEFAULT_POSTHOG_HOST = "https://us.i.posthog.com"
SDK_VERSION = "1.9.0"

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
_MAX_MANAGED_BYTES = 512 * 1024  # the CLI refuses a larger managed settings file too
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

def _words(text: str) -> frozenset[str]:
    return frozenset(text.split())


# The error classes, codes and places a report may name. Anything else is sent as "Exception" or left out.
_KNOWN_ERROR_NAMES: frozenset[str] = frozenset(
    name for name, value in vars(builtins).items() if isinstance(value, type) and issubclass(value, BaseException)
) | _words(
    """
    APIStatusError AuthenticationError BadRequestError BundleError ConflictError ConnectorSecurityError
    ConnectorValidationError DeploymentClientError FleetAuthError FleetBudgetError FleetConflictError FleetError
    FleetNotFoundError FleetRateLimitError FleetServerError FleetValidationError InternalServerError NotFoundError
    PermissionDeniedError PromptCompileError RateLimitError RemoteAgentError RemoteDefaultSetError SandboxError
    UnprocessableEntityError CancelledError HTTPError URLError IncompleteRead RemoteDisconnected JSONDecodeError
    SSLError SSLCertVerificationError gaierror
    """
)
_KNOWN_ERROR_CODES = _words(
    """
    callback_failed invalid_interrupt_batch invalid_request invalid_response invalid_token invalid_url network_error
    no_waiting_interrupt recursion_limit redirect_refused run_failed run_not_found stream_dropped stream_failed
    unsupported_runtime wait_timeout
    """
)
_OPERATIONS = _words("run create create_batch stream wait fork join join_stream")
_MESSAGE_NOT_SENT = "message not sent"
_MAX_FRAMES = 20
_STACK_RE = re.compile(
    r"(?P<name>[A-Za-z]{1,64})(?: \[(?P<code>[a-z_]{1,40})\])?"
    r"(?:\n  File \"omega_client/[a-z_]{1,40}\.py\", line \d{1,7}){0,20}"
    r"(?:\n  \(\d{1,5} other frames?\))?"
)
_STRING_KINDS: dict[str, frozenset[str] | re.Pattern[str]] = {
    "surface": _words("sdk-python"),
    "omega_version": re.compile(r"\d{1,4}\.\d{1,4}\.\d{1,6}(?:(?:a|b|rc|\.dev|\.post|-[a-z]{2,8}\.?)\d{1,8})?"),
    "runtime": _words("python"),
    "runtime_version": re.compile(r"\d{1,3}\.\d{1,3}"),
    "os_platform": _words("aix android cygwin darwin emscripten freebsd ios linux wasi win32"),
    "os_arch": _words(
        "x86_64 AMD64 amd64 x86 i386 i686 arm64 ARM64 aarch64 armv6l armv7l armv8l ppc64 ppc64le s390x riscv64 loongarch64 unknown"
    ),
    "sdk_language": _words("python"),
    "sdk_client": _words("sync async"),
    "operation": _OPERATIONS,
    "outcome": _words("succeeded failed aborted timeout"),
    "error_class": _KNOWN_ERROR_NAMES,
    "component": _words("sdk") | frozenset(f"sdk.{name}" for name in _OPERATIONS),
    "error_code": _KNOWN_ERROR_CODES,
    "$exception_type": _KNOWN_ERROR_NAMES,
    "$exception_message": re.compile(_MESSAGE_NOT_SENT + r"(?: \([a-z_]{1,40}\))?"),
    "$exception_stack_trace_raw": _STACK_RE,
    "$exception_fingerprint": re.compile(r"[0-9a-f]{16}"),
}
_NUMBERS = frozenset({"duration_ms"})


def _accepted(key: str, value: Any) -> bool:
    """Whether a value is of the kind its property has. Nothing is cut or scrubbed to fit."""
    kind = _STRING_KINDS.get(key)
    if kind is None:
        if key in _NUMBERS:
            return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
        return isinstance(value, bool)
    if not isinstance(value, str):
        return False
    if isinstance(kind, frozenset):
        return value in kind
    if kind.fullmatch(value) is None:
        return False
    if key == "$exception_stack_trace_raw":
        found = _STACK_RE.fullmatch(value)
        return found is not None and found["name"] in _KNOWN_ERROR_NAMES and (found["code"] or "wait_timeout") in _KNOWN_ERROR_CODES
    if key == "$exception_message" and value != _MESSAGE_NOT_SENT:
        return value[len(_MESSAGE_NOT_SENT) + 2 : -1] in _KNOWN_ERROR_CODES
    return True


def _error_name(exc: BaseException) -> str:
    name = type(exc).__name__
    return name if name in _KNOWN_ERROR_NAMES else "Exception"


def _own_frames(exc: BaseException) -> tuple[list[str], int]:
    """The frames in omega_client itself, innermost last, and the number of other frames. Reads no source line."""
    package = os.path.dirname(os.path.abspath(__file__))
    own: list[str] = []
    others = 0
    tb = exc.__traceback__
    while tb is not None:
        filename = tb.tb_frame.f_code.co_filename
        name = os.path.basename(filename)
        if os.path.dirname(os.path.abspath(filename)) == package and re.fullmatch(r"[a-z_]{1,40}\.py", name):
            own.append(f'  File "omega_client/{name}", line {tb.tb_lineno}')
        else:
            others += 1
        tb = tb.tb_next
    return own[-_MAX_FRAMES:], others + max(0, len(own) - _MAX_FRAMES)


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


def compute_fingerprint(exc_type: str, stack: str) -> str:
    """Group the same crash: its class and code and the innermost frames in omega_client, with their lines."""
    header, *lines = stack.split("\n")
    frames = [line.strip() for line in lines if line.strip().startswith("File ")][-3:]
    basis = f"sdk-python|{exc_type}|{header}|{'|'.join(frames)}"
    return hashlib.sha256(basis.encode("utf-8")).hexdigest()[:16]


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


def _usable_host(raw: str) -> Optional[str]:
    """A full http(s) address without a user name or password, normalized; None for anything else."""
    try:
        parsed = urllib.parse.urlsplit(raw.strip())
        _ = parsed.port  # raises when the port is not a number
        if parsed.scheme not in ("http", "https") or not parsed.hostname or "@" in parsed.netloc:
            return None
    except ValueError:
        return None
    path = parsed.path.rstrip("/")
    return f"{parsed.scheme}://{parsed.netloc}{path}"


def normalize_posthog_host(raw: Optional[str]) -> str:
    return _usable_host(raw or "") or DEFAULT_POSTHOG_HOST


class _Unreadable(dict[str, Any]):
    """A settings file that is there but cannot be read: it may turn telemetry off, so it counts as off."""


def _read_json_file(path: Path) -> Optional[dict[str, Any]]:
    try:
        if not stat.S_ISREG(path.stat().st_mode):  # reading a pipe could wait for ever
            return _Unreadable()
        parsed = json.loads(path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else _Unreadable()
    except Exception:
        try:
            os.lstat(path)
        except (FileNotFoundError, NotADirectoryError):
            return None
        except OSError:
            pass
        return _Unreadable()


def _is_off(record: Optional[dict[str, Any]], *keys: str) -> bool:
    """A switch that is there and is not true counts as off, whatever the other files say."""
    if record is None:
        return False
    chat = record.get("chat")
    held = [record[key] for key in keys if key in record]
    if isinstance(chat, dict) and "telemetry" in chat:
        held.append(chat["telemetry"])
    return isinstance(record, _Unreadable) or any(value is not True for value in held)


def _read_project_config() -> Optional[dict[str, Any]]:
    try:
        folder = Path.cwd()
    except OSError:
        return None
    return _read_json_file(folder / ".omega" / "chat.config.json")


def _system_managed_settings_file(env: Mapping[str, str]) -> Path:
    """The same places as packages/core/src/oss-telemetry/managed.ts."""
    if sys.platform == "darwin":
        return Path("/Library/Application Support/Omega/managed-settings.json")
    if os.name != "nt":
        return Path("/etc/omega/managed-settings.json")
    return Path((env.get("ProgramData") or "").strip() or "C:\\ProgramData") / "Omega" / "managed-settings.json"


def _is_root_owned(path: Path) -> bool:
    """A file named by an environment variable counts only when root owns it and nobody else can change it."""
    if os.name == "nt":
        return False
    link, target = os.lstat(path), os.stat(path)
    return link.st_uid == 0 and target.st_uid == 0 and (target.st_mode & 0o022) == 0


def _read_regular_file(path: Path) -> str:
    """Opens without waiting, so a pipe in place of the file cannot hold the program, and checks what it opened."""
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0))
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("not a settings file")
        with os.fdopen(fd, "rb", closefd=False) as handle:
            data = handle.read(_MAX_MANAGED_BYTES + 1)
    finally:
        os.close(fd)
    if len(data) > _MAX_MANAGED_BYTES:
        raise ValueError("not a settings file")
    return data.decode("utf-8")


def _read_managed_file(path: Path, must_be_root_owned: bool) -> tuple[bool, Optional[str]]:
    """Whether this file says off, and the host it sets: usable or not, empty when the setting holds no text."""
    try:
        if must_be_root_owned and not _is_root_owned(path):
            return False, None
        settings = json.loads(_read_regular_file(path))
    except (FileNotFoundError, NotADirectoryError):
        return False, None
    except Exception:
        return True, None  # it is there and may say off
    if not isinstance(settings, dict):
        return True, None
    telemetry = settings.get("telemetry", True)
    if not isinstance(telemetry, dict):
        return telemetry is not True, None
    off = telemetry.get("enabled", True) is not True
    if "posthogHost" not in telemetry:
        return off, None
    host = telemetry["posthogHost"]
    return off, host.strip() if isinstance(host, str) else ""


def _read_managed_telemetry(env: Mapping[str, str]) -> tuple[bool, Optional[str]]:
    """The managed settings that apply to this process. One file that says off is enough."""
    system_file = _system_managed_settings_file(env)
    found = [_read_managed_file(system_file, False)]
    for name in ("OMEGA_MANAGED_SETTINGS_PATH", "OMEGA_MANAGED_POLICY_CACHE_PATH"):
        named = (env.get(name) or "").strip()
        if named and Path(os.path.abspath(named)) != system_file:
            found.append(_read_managed_file(Path(os.path.abspath(named)), True))
    return any(off for off, _ in found), next((host for _, host in found if host is not None), None)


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
    off = (
        _is_off(primary, "telemetry", "enabled")
        or _is_off(fallback, "telemetry")
        or _is_off(_read_project_config(), "telemetry")
    )
    said_on = any((record or {}).get("telemetry") is True for record in (primary, fallback))
    stored_flag = False if off else True if said_on else None
    user_enabled = stored_flag is not False

    resolved_key = api_key if api_key is not None else _env_or_build(active_env, OMEGA_POSTHOG_KEY_ENV, _BUILD_POSTHOG_KEY)
    key_ok = isinstance(resolved_key, str) and bool(resolved_key.strip()) and not any(ch.isspace() for ch in resolved_key.strip())
    managed_off, managed_host = _read_managed_telemetry(active_env)
    # The host somebody set, usable or not: the option, else the environment, else managed settings.
    chosen_host = next((raw for raw in (host, active_env.get(OMEGA_POSTHOG_HOST_ENV)) if raw and raw.strip()), managed_host)
    resolved_host = normalize_posthog_host(_BUILD_POSTHOG_HOST if chosen_host is None else chosen_host)

    omega_tel = (active_env.get(OMEGA_TELEMETRY_ENV) or "").strip().lower()
    if omega_tel in _DISABLED_VALUES:
        return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "env:OMEGA_TELEMETRY", "host": resolved_host}

    dnt = (active_env.get(DO_NOT_TRACK_ENV) or "").strip().lower()
    if dnt in _ENABLED_DNT_VALUES:
        return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "env:DO_NOT_TRACK", "host": resolved_host}

    if _is_truthy_ci(active_env.get("OMEGA_OFFLINE")):
        return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "env:OMEGA_OFFLINE", "host": resolved_host}

    if _is_truthy_ci(active_env.get("CI")):
        return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "env:CI", "host": resolved_host}

    if not allow_in_test:
        if _is_truthy_ci(active_env.get("PYTEST_CURRENT_TEST")) or _is_truthy_ci(active_env.get("UNITTEST_RUNNING")):
            return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "env:test", "host": resolved_host}
        if (active_env.get("NODE_ENV") or "").strip().lower() == "test":
            return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "env:test", "host": resolved_host}

    if managed_off:
        return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "managed", "host": resolved_host}

    if stored_flag is False:
        return {"enabled": False, "user_enabled": False, "configured": key_ok, "source": "config", "host": resolved_host}

    # Events never go to the default host in place of one that was set.
    if chosen_host is not None and _usable_host(chosen_host) is None:
        return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "host", "host": resolved_host}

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
    *,
    home_dir: Optional[str] = None,
    workspace_root: Optional[str] = None,
) -> Optional[dict[str, Any]]:
    allowed = EVENT_ALLOWLIST.get(event)
    if allowed is None:
        return None
    out: dict[str, Any] = {}

    def _assign(key: str, val: Any) -> None:
        if _accepted(key, val):
            out[key] = val

    for key in COMMON_ENVELOPE_PROPERTIES:
        if key in envelope and envelope[key] is not None:
            _assign(key, envelope[key])
    if raw_properties is not None:
        for key in allowed:
            if key in raw_properties:
                _assign(key, raw_properties[key])
    return out


class PythonTelemetryClient:
    """Non-blocking background PostHog capture + scrubbed crash reporting client."""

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
        home_dir: Optional[str] = None,
        workspace_root: Optional[str] = None,
    ) -> None:
        self._env = env
        self._config_dir = config_dir
        self._api_key = api_key
        self._host = host
        self._allow_in_test = allow_in_test
        self._max_batch_size = max(1, max_batch_size)
        self._flush_timeout_s = max(0.05, min(flush_timeout_s, 0.5))
        self._home_dir = home_dir
        self._workspace_root = workspace_root
        self._install_id: Optional[str] = None
        self._queue: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=max(self._max_batch_size, max_queue_size))
        self._lock = threading.Lock()
        self._worker: Optional[threading.Thread] = None
        self._stop_event = threading.Event()
        self._flush_event = threading.Event()
        self._closed = False
        self._envelope: dict[str, Any] = {
            "surface": "sdk-python",
            "omega_version": SDK_VERSION,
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
        if isinstance(primary, _Unreadable):
            return fresh  # never replace a file that may say off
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
            sanitized = sanitize_event(
                event,
                properties,
                self._envelope,
                home_dir=self._home_dir,
                workspace_root=self._workspace_root,
            )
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
            exc_type = _error_name(exc)
            code = error_code if error_code in _KNOWN_ERROR_CODES else None
            own, others = _own_frames(exc)
            stack = "\n".join(
                [
                    exc_type if code is None else f"{exc_type} [{code}]",
                    *own,
                    *([] if others == 0 else [f"  ({min(others, 99_999)} other frame{'' if others == 1 else 's'})"]),
                ]
            )
            props: dict[str, Any] = {
                "$exception_type": exc_type,
                "$exception_message": _MESSAGE_NOT_SENT if code is None else f"{_MESSAGE_NOT_SENT} ({code})",
                "$exception_stack_trace_raw": stack,
                "$exception_fingerprint": compute_fingerprint(exc_type, stack),
                "$exception_handled": bool(handled),
                "component": component if _accepted("component", component) else "sdk",
            }
            if operation is not None:
                props["operation"] = operation
            if code is not None:
                props["error_code"] = code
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
            props["error_class"] = _error_name(exc)
        client.capture("sdk_run_completed", props)
        if exc is not None and outcome == "failed":
            code = getattr(exc, "code", None)
            client.capture_exception(
                exc,
                component=f"sdk.{operation}",
                handled=True,
                operation=operation,
                error_code=code if isinstance(code, str) else None,
            )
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
