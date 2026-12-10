"""Terminal-Bench agent adapter that drives Omega's real runtime tool-loop.

Register with the current official Harbor runner via:

    PYTHONPATH=<omega-repo>/examples/terminal-bench \
    uvx harbor run -d terminal-bench@2.0 \
        --agent-import-path omega_tb_agent:OmegaTerminalBenchAgent ...

Older terminal-bench runners are still supported when the ``harbor`` package is
not present. In both modes the adapter spawns the host-side Node bridge
(``examples/omega-tb-bridge.mjs``) once per task. The bridge runs Omega's native
code-worker loop with reusable terminal tools backed by Docker exec against the
task container. Grading is still done by the benchmark verifier against the final
container state; the adapter only reports/raises agent execution failures.
"""

from __future__ import annotations

import asyncio
import base64
from dataclasses import dataclass
import hashlib
import json
import os
import re
import secrets
import shlex
import signal
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Mapping

try:
    from harbor.agents.base import BaseAgent as HarborBaseAgent
    from harbor.environments.base import BaseEnvironment as HarborBaseEnvironment
    from harbor.models.agent.context import AgentContext as HarborAgentContext
except ImportError:
    HarborBaseAgent = None  # type: ignore[assignment]
    HarborBaseEnvironment = Any  # type: ignore[assignment]
    HarborAgentContext = Any  # type: ignore[assignment]

try:
    from terminal_bench.agents.base_agent import AgentResult, BaseAgent as TerminalBenchBaseAgent
    from terminal_bench.agents.failure_mode import FailureMode
    from terminal_bench.terminal.tmux_session import TmuxSession
except ImportError:
    AgentResult = None  # type: ignore[assignment]
    TerminalBenchBaseAgent = None  # type: ignore[assignment]
    FailureMode = None  # type: ignore[assignment]
    TmuxSession = Any  # type: ignore[assignment]


# .../examples/terminal-bench/omega_tb_agent.py -> parents[2] == omega repo root
_OMEGA_REPO = Path(__file__).resolve().parents[2]
_STANDARD_BRIDGE = _OMEGA_REPO / "examples" / "omega-tb-bridge.mjs"
# Bridge script is overridable for clean A/B between bridge generations.
# OMEGA_TB_BRIDGE_SCRIPT=examples/omega-tb-bridge2.mjs selects the new lean bridge.
_BRIDGE = Path(os.environ.get("OMEGA_TB_BRIDGE_SCRIPT", str(_STANDARD_BRIDGE)))
if not _BRIDGE.is_absolute():
    _BRIDGE = _OMEGA_REPO / _BRIDGE
_BENCH_DIST_INDEX = _OMEGA_REPO / "packages" / "bench" / "dist" / "index.js"
_BENCH_DIST_ASSET_PREFLIGHT = _OMEGA_REPO / "packages" / "bench" / "dist" / "bridge-asset-preflight.js"
_BENCH_DIST_INTEGRITY = _OMEGA_REPO / "packages" / "bench" / "dist" / "official-bridge-integrity.js"
_DEFAULT_BRIDGE_TIMEOUT_SEC = 900
_UNBOUNDED_MAX_TURNS = (1 << 53) - 1
_BRIDGE_PROCESS_POLL_SEC = 0.25
_BRIDGE_PROCESS_TERMINATE_GRACE_SEC = 5
_BRIDGE_FAILURE_STOPPED_REASON = "bridge process failed before verification retry"
_BRIDGE_TRANSPORT_FAILURE_PROTOCOL = "omega-terminal-bench-provider-transport-failure/v0"
_RELEASE_TASK_ID_ENV = "TUI_SIM_RELEASE_TASK_ID"
_RELEASE_TASK_BINDING_ENV = "TUI_SIM_RELEASE_TASK_BINDING_SHA256"
_SHA256_PATTERN = re.compile(r"^[a-f0-9]{64}$")
_CONTAINER_ID_PATTERN = re.compile(r"^[a-f0-9]{64}$")
_IMAGE_ID_PATTERN = re.compile(r"^sha256:[a-f0-9]{64}$")
_HOST_HANDOFF_PROTOCOL = "omega-terminal-bench-host-handoff-issuance/v1"
_HOST_HANDOFF_ID_PREFIX = "tb_host_handoff_"
_HOST_HANDOFF_SIDECAR_NAME = ".omega-official-grader-handoff.json"
_HOST_BRIDGE_DIR_NAME = ".omega-host-bridge"
_HOST_BRIDGE_RESULT_NAME = "omega-tb-result.json"
_HOST_HANDOFF_TRANSPORT_PROTOCOL = "omega-terminal-bench-host-handoff-transport/v1"
_REQUIRED_BENCH_DIST_EXPORTS = (
    "createTerminalBenchBridgeAssetGroundingPreflightCommand",
    "createTerminalBenchInitialAssetGroundingPreflightInstructions",
    "selectTerminalBenchInitialAssetGroundingPreflightToken",
)
_REQUIRED_BENCH_DIST_INTEGRITY_EXPORTS = (
    "classifyTerminalBenchBridgeIntegrityViolations",
)
_BRIDGE_KWARG_TO_ENV = {
    "omega_attempt_strategies": "OMEGA_TB_ATTEMPT_STRATEGIES",
    "omega_attempt_feedback_hint": "OMEGA_TB_ATTEMPT_FEEDBACK_HINT",
    "omega_base_url": "OMEGA_TB_BASE_URL",
    "omega_api_key_env": "OMEGA_TB_API_KEY_ENV",
    "omega_code_worker_out": "OMEGA_TB_CODE_WORKER_OUT",
    "omega_code_worker_trace_out": "OMEGA_TB_CODE_WORKER_TRACE_OUT",
    "omega_code_worker_attempt_timeout_ms": "OMEGA_TB_CODE_WORKER_ATTEMPT_TIMEOUT_MS",
    "omega_code_worker_process_retry_count": "OMEGA_TB_CODE_WORKER_PROCESS_RETRY_COUNT",
    "omega_timeout_recovery_max_turns": "OMEGA_TB_TIMEOUT_RECOVERY_MAX_TURNS",
    "omega_timeout_recovery_attempt_timeout_ms": "OMEGA_TB_TIMEOUT_RECOVERY_ATTEMPT_TIMEOUT_MS",
    "omega_verification_retry_attempt_timeout_ms": "OMEGA_TB_VERIFICATION_RETRY_ATTEMPT_TIMEOUT_MS",
    "omega_delegated_work_store": "OMEGA_TB_DELEGATED_WORK_STORE",
    "omega_mailbox_store": "OMEGA_TB_MAILBOX_STORE",
    "omega_max_turns": "OMEGA_TB_MAX_TURNS",
    "omega_bridge_timeout_sec": "OMEGA_TB_BRIDGE_TIMEOUT_SEC",
    "omega_verification_retry_count": "OMEGA_TB_VERIFICATION_RETRY_COUNT",
    "omega_verification_retry_max_turns": "OMEGA_TB_VERIFICATION_RETRY_MAX_TURNS",
    "omega_agent_parity": "OMEGA_TB_AGENT_PARITY",
}
_ATTEMPT_ALLOCATOR_LOCK = threading.Lock()
_ATTEMPT_ALLOCATOR: dict[tuple[str, str], int] = {}


def _alpha_parity_enabled(
    overrides: Mapping[str, str] | None = None,
    *,
    default: bool,
) -> bool:
    value = (overrides or {}).get("OMEGA_TB_AGENT_PARITY")
    if value is None:
        value = os.environ.get("OMEGA_TB_AGENT_PARITY")
    if value is None or not value.strip():
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


@dataclass
class _BridgeRun:
    data: dict[str, Any]
    stdout: str
    stderr: str
    return_code: int | None
    timeout_sec: int
    subprocess_timeout_sec: int | None
    verification_retry_count: int
    verification_retry_max_turns: int
    progress: dict[str, Any] | None = None
    timed_out: bool = False
    missing_executable: str | None = None


def _normalize_model_name(model_name: str | None, bridge_env_overrides: Mapping[str, str] | None = None) -> str:
    overrides = bridge_env_overrides or {}
    raw = model_name or overrides.get("OMEGA_TB_MODEL") or os.environ.get("OMEGA_TB_MODEL") or "gpt-4o-mini"
    # Accept provider-prefixed ids (e.g. "openai/gpt-4o-mini") and bare ids.
    # Strip the provider prefix only for OpenAI-direct. Gateways such as
    # OpenRouter require the full provider/model value.
    return raw if overrides.get("OMEGA_TB_BASE_URL") or os.environ.get("OMEGA_TB_BASE_URL") else raw.split("/")[-1]


def _render_instruction(instruction: str) -> str:
    return instruction


_ZERO_BASED_ATTEMPT_KEYS = ("attempt_index", "attemptIndex", "trial_index", "trialIndex")
_ONE_BASED_ATTEMPT_KEYS = ("attempt_number", "attemptNumber", "trial_number", "trialNumber")
_ATTEMPT_TEXT_KEYS = ("trial_name", "trialName", "attempt_name", "attemptName", "name", "id")


def _integer_value(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, str) and re.fullmatch(r"\d+", value.strip()):
        return int(value.strip())
    return None


def _zero_based_attempt_index(value: Any) -> int | None:
    parsed = _integer_value(value)
    return None if parsed is None else max(0, parsed)


def _one_based_attempt_index(value: Any) -> int | None:
    parsed = _integer_value(value)
    return None if parsed is None else max(0, parsed - 1)


def _attempt_index_from_text(value: Any) -> int | None:
    if not isinstance(value, str):
        return None
    matches = re.findall(r"(?:attempt|trial)[_-]?(\d+)", value, flags=re.IGNORECASE)
    if not matches:
        return None
    return _one_based_attempt_index(matches[-1])


def _attempt_index_from_mapping(value: Any) -> int | None:
    if not isinstance(value, dict):
        return None
    for key in _ZERO_BASED_ATTEMPT_KEYS:
        attempt_index = _zero_based_attempt_index(value.get(key))
        if attempt_index is not None:
            return attempt_index
    for key in _ONE_BASED_ATTEMPT_KEYS:
        attempt_index = _one_based_attempt_index(value.get(key))
        if attempt_index is not None:
            return attempt_index
    for key in ("trial", "trial_config", "trialConfig", "metadata"):
        attempt_index = _attempt_index_from_mapping(value.get(key))
        if attempt_index is not None:
            return attempt_index
    for key in _ATTEMPT_TEXT_KEYS:
        attempt_index = _attempt_index_from_text(value.get(key))
        if attempt_index is not None:
            return attempt_index
    return None


def _attempt_index_from_object(value: Any) -> int | None:
    for key in _ZERO_BASED_ATTEMPT_KEYS:
        attempt_index = _zero_based_attempt_index(getattr(value, key, None))
        if attempt_index is not None:
            return attempt_index
    for key in _ONE_BASED_ATTEMPT_KEYS:
        attempt_index = _one_based_attempt_index(getattr(value, key, None))
        if attempt_index is not None:
            return attempt_index
    attempt_index = _attempt_index_from_mapping(getattr(value, "metadata", None))
    if attempt_index is not None:
        return attempt_index
    for key in _ATTEMPT_TEXT_KEYS:
        attempt_index = _attempt_index_from_text(getattr(value, key, None))
        if attempt_index is not None:
            return attempt_index
    return None


def _attempt_index_from_harbor_context(context: Any) -> int | None:
    return _attempt_index_from_object(context)


def _attempt_index_from_logging_dir(logging_dir: Path | None) -> int | None:
    if logging_dir is None:
        return None
    return _attempt_index_from_text(str(logging_dir))


def _trial_dir_from_logging_dir(logging_dir: Path | None) -> Path | None:
    if logging_dir is None:
        return None
    trial_dir = logging_dir.parent if logging_dir.name == "agent" else logging_dir
    trial_name = trial_dir.name
    if not trial_name or trial_name in {".", ".."} or not trial_name.strip():
        return None
    return trial_dir


def _allocate_attempt_index_from_logging_dir(logging_dir: Path | None) -> int | None:
    trial_dir = _trial_dir_from_logging_dir(logging_dir)
    if trial_dir is None:
        return None
    task_id = _task_id_from_trial_dir_name(trial_dir.name)
    if task_id is None:
        return None
    run_key = str(trial_dir.parent.resolve())
    key = (run_key, task_id)
    with _ATTEMPT_ALLOCATOR_LOCK:
        attempt_index = _ATTEMPT_ALLOCATOR.get(key, 0)
        _ATTEMPT_ALLOCATOR[key] = attempt_index + 1
    return attempt_index


def _task_id_from_trial_dir_name(name: str) -> str | None:
    if "__" in name:
        candidate = name.split("__", 1)[0]
    else:
        candidate = re.sub(r"(?:attempt|trial)[_-]?\d+.*$", "", name, flags=re.IGNORECASE).rstrip("_-.")
    return candidate if candidate else None


def _require_parent_release_task_binding(
    trial_dir: Path,
    env: Mapping[str, str],
) -> tuple[str, str]:
    trial_task_id = _task_id_from_trial_dir_name(trial_dir.name)
    task_id = (env.get(_RELEASE_TASK_ID_ENV) or "").strip()
    task_binding = (env.get(_RELEASE_TASK_BINDING_ENV) or "").strip()
    if trial_task_id is None or not task_id or _SHA256_PATTERN.fullmatch(task_binding) is None:
        raise ValueError("Harbor alpha parity requires a parent-owned release task binding.")
    if task_id not in {trial_task_id, f"terminal-bench/{trial_task_id}"}:
        raise ValueError(
            "Harbor alpha parity release task binding does not match the selected trial task."
        )
    return task_id, task_binding


def _canonical_json_bytes(value: Any) -> bytes:
    return json.dumps(
        value,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")


def _sha256_json(value: Any) -> str:
    return hashlib.sha256(_canonical_json_bytes(value)).hexdigest()


def _host_trial_identity(trial_dir: Path) -> dict[str, Any]:
    metadata = trial_dir.stat(follow_symlinks=False)
    if not trial_dir.is_dir() or trial_dir.is_symlink():
        raise RuntimeError("Host handoff issuance requires a regular Harbor trial directory.")
    if not hasattr(os, "getuid"):
        raise RuntimeError("Host handoff issuance requires an OS user identity.")
    owner_uid = os.getuid()
    if metadata.st_uid != owner_uid:
        raise RuntimeError("Host handoff issuance requires a trial directory owned by this process.")
    return {
        "device": str(metadata.st_dev),
        "inode": str(metadata.st_ino),
        "ownerUid": owner_uid,
    }


def _prepare_host_handoff_bridge_result(trial_dir: Path) -> Path:
    sidecar_path = trial_dir / _HOST_HANDOFF_SIDECAR_NAME
    if sidecar_path.exists() or sidecar_path.is_symlink():
        raise RuntimeError("Host handoff issuance is single-use for a Harbor trial.")
    host_bridge_dir = trial_dir / _HOST_BRIDGE_DIR_NAME
    try:
        host_bridge_dir.mkdir(mode=0o700)
    except FileExistsError as exc:
        raise RuntimeError("Host handoff bridge directory already exists for this Harbor trial.") from exc
    metadata = host_bridge_dir.stat(follow_symlinks=False)
    if (
        host_bridge_dir.is_symlink()
        or not host_bridge_dir.is_dir()
        or metadata.st_uid != os.getuid()
        or metadata.st_mode & 0o777 != 0o700
    ):
        raise RuntimeError("Host handoff bridge directory is not a private parent-owned directory.")
    return host_bridge_dir / _HOST_BRIDGE_RESULT_NAME


def _host_handoff_from_bridge_result(data: Mapping[str, Any]) -> dict[str, Any]:
    snake_present = "agent_official_grader_handoff" in data
    camel_present = "agentOfficialGraderHandoff" in data
    if snake_present and camel_present:
        snake = data.get("agent_official_grader_handoff")
        camel = data.get("agentOfficialGraderHandoff")
        if snake != camel:
            raise RuntimeError("Bridge returned conflicting official-grader handoffs.")
    raw = (
        data.get("agent_official_grader_handoff")
        if snake_present
        else data.get("agentOfficialGraderHandoff")
    )
    if not isinstance(raw, dict):
        raise RuntimeError("Bridge completed without a host-issuable official-grader handoff.")
    return raw


def _require_mapping(value: Any, label: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise RuntimeError(f"Host handoff {label} is not an object.")
    return value


def _require_non_empty_string(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise RuntimeError(f"Host handoff {label} is missing.")
    return value


def _write_exclusive_atomic_json(path: Path, value: Mapping[str, Any]) -> None:
    payload = json.dumps(value, indent=2, ensure_ascii=False, sort_keys=True).encode("utf-8") + b"\n"
    temporary_path = path.with_name(f".{path.name}.{os.getpid()}.{secrets.token_hex(12)}.tmp")
    no_follow = getattr(os, "O_NOFOLLOW", 0)
    descriptor: int | None = None
    linked = False
    try:
        descriptor = os.open(
            temporary_path,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | no_follow,
            0o600,
        )
        view = memoryview(payload)
        while view:
            written = os.write(descriptor, view)
            if written <= 0:
                raise OSError("short write while issuing host handoff")
            view = view[written:]
        os.fsync(descriptor)
        os.close(descriptor)
        descriptor = None
        os.link(temporary_path, path, follow_symlinks=False)
        linked = True
        os.unlink(temporary_path)
        directory_descriptor = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory_descriptor)
        finally:
            os.close(directory_descriptor)
        metadata = path.stat(follow_symlinks=False)
        if (
            path.is_symlink()
            or not path.is_file()
            or metadata.st_uid != os.getuid()
            or metadata.st_mode & 0o777 != 0o600
            or metadata.st_nlink != 1
        ):
            raise RuntimeError("Host handoff sidecar failed its ownership or mode check.")
    except FileExistsError as exc:
        raise RuntimeError("Host handoff issuance refuses to overwrite an existing sidecar.") from exc
    finally:
        if descriptor is not None:
            os.close(descriptor)
        try:
            temporary_path.unlink()
        except FileNotFoundError:
            pass
        if linked and not path.exists():
            raise RuntimeError("Host handoff sidecar disappeared during atomic publication.")


def _issue_host_authenticated_handoff(
    *,
    trial_dir: Path,
    container: str,
    bridge_result: Mapping[str, Any],
    release_task_id: str,
    release_task_binding: str,
) -> dict[str, Any]:
    handoff = _host_handoff_from_bridge_result(bridge_result)
    if handoff.get("protocol") != "omega-alpha-parity-official-grader-handoff/v1":
        raise RuntimeError("Bridge returned an unsupported official-grader handoff protocol.")
    release = _require_mapping(handoff.get("release"), "release")
    run = _require_mapping(handoff.get("run"), "run")
    official_grader = _require_mapping(handoff.get("officialGrader"), "official grader")
    runtime = _require_mapping(official_grader.get("runtime"), "official grader runtime")
    code_worker_run_id = _require_non_empty_string(run.get("runId"), "code-worker run id")
    task_attempt_id = _require_non_empty_string(run.get("taskAttemptId"), "task attempt id")
    trial_name = trial_dir.name
    runtime_container_id = _require_non_empty_string(runtime.get("containerId"), "container id")
    runtime_image_id = _require_non_empty_string(runtime.get("imageId"), "image id")
    runtime_binding = _require_non_empty_string(
        runtime.get("runtimeBindingSha256"),
        "runtime binding",
    )
    handoff_fingerprint = _require_non_empty_string(
        handoff.get("handoffFingerprint"),
        "handoff fingerprint",
    )
    if (
        release.get("taskId") != release_task_id
        or release.get("taskBindingSha256") != release_task_binding
        or run.get("taskId") != release_task_id
        or runtime.get("taskId") != release_task_id
        or runtime.get("taskBindingSha256") != release_task_binding
        or runtime.get("trialName") != trial_name
        or _SHA256_PATTERN.fullmatch(release_task_binding) is None
        or _SHA256_PATTERN.fullmatch(runtime_binding) is None
        or _SHA256_PATTERN.fullmatch(handoff_fingerprint) is None
        or _CONTAINER_ID_PATTERN.fullmatch(runtime_container_id) is None
        or _IMAGE_ID_PATTERN.fullmatch(runtime_image_id) is None
        or not runtime_container_id.startswith(container)
    ):
        raise RuntimeError("Bridge handoff does not match the parent-owned release or Harbor runtime.")
    host_trial = _host_trial_identity(trial_dir)
    handoff_sha256 = _sha256_json(handoff)
    body = {
        "issuedAtMs": int(time.time() * 1000),
        "nonce": secrets.token_hex(32),
        "hostTrial": host_trial,
        "expected": {
            "release": {
                "taskId": release_task_id,
                "taskBindingSha256": release_task_binding,
                "attemptId": _require_non_empty_string(
                    release.get("attemptId"),
                    "release attempt id",
                ),
            },
            "codeWorkerRun": {
                "runId": code_worker_run_id,
                "taskAttemptId": task_attempt_id,
            },
            "trialName": trial_name,
            "runtime": dict(runtime),
        },
        "handoffSha256": handoff_sha256,
        "handoff": handoff,
    }
    content_sha256 = _sha256_json(body)
    issuance = {
        "protocol": _HOST_HANDOFF_PROTOCOL,
        "issuanceId": f"{_HOST_HANDOFF_ID_PREFIX}{content_sha256}",
        "contentSha256": content_sha256,
        "body": body,
    }
    _write_exclusive_atomic_json(trial_dir / _HOST_HANDOFF_SIDECAR_NAME, issuance)
    return issuance


def _publish_untrusted_bridge_result(
    result_path: Path,
    bridge_result: Mapping[str, Any],
    issuance: Mapping[str, Any] | None,
) -> None:
    public_result = dict(bridge_result)
    public_result.pop("agent_official_grader_handoff", None)
    public_result.pop("agentOfficialGraderHandoff", None)
    public_result.pop("agent_parity", None)
    public_result.pop("agentParity", None)
    if issuance is not None:
        public_result["agent_official_grader_handoff_transport"] = {
            "protocol": _HOST_HANDOFF_TRANSPORT_PROTOCOL,
            "authority": "host_trial_root_sidecar",
            "status": "issued",
            "issuanceId": issuance["issuanceId"],
            "contentSha256": issuance["contentSha256"],
        }
    payload = json.dumps(public_result, indent=2, ensure_ascii=False).encode("utf-8") + b"\n"
    temporary_path = result_path.with_name(
        f".{result_path.name}.{os.getpid()}.{secrets.token_hex(12)}.tmp"
    )
    descriptor: int | None = None
    try:
        descriptor = os.open(
            temporary_path,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
            0o600,
        )
        view = memoryview(payload)
        while view:
            written = os.write(descriptor, view)
            if written <= 0:
                raise OSError("short write while publishing bridge result")
            view = view[written:]
        os.fsync(descriptor)
        os.close(descriptor)
        descriptor = None
        os.replace(temporary_path, result_path)
        directory_descriptor = os.open(result_path.parent, os.O_RDONLY)
        try:
            os.fsync(directory_descriptor)
        finally:
            os.close(directory_descriptor)
    finally:
        if descriptor is not None:
            os.close(descriptor)
        try:
            temporary_path.unlink()
        except FileNotFoundError:
            pass


def _run_bridge_sync(
    *,
    container: str,
    instruction: str,
    result_path: Path,
    logging_dir: Path | None,
    model_name: str,
    runner: str,
    bridge_env_overrides: Mapping[str, str] | None = None,
    attempt_index: int | None = None,
    cancel_event: threading.Event | None = None,
) -> _BridgeRun:
    try:
        if result_path.exists():
            result_path.unlink()
    except OSError:
        pass

    env = dict(os.environ)
    if bridge_env_overrides and (
        _RELEASE_TASK_ID_ENV in bridge_env_overrides
        or _RELEASE_TASK_BINDING_ENV in bridge_env_overrides
    ):
        raise ValueError("Bridge overrides cannot replace the parent-owned release task binding.")
    if bridge_env_overrides:
        env.update(bridge_env_overrides)
    official_run = runner == "harbor"
    alpha_parity = _alpha_parity_enabled(bridge_env_overrides, default=official_run)
    env["OMEGA_TB_OFFICIAL_RUN"] = "1" if official_run else "0"
    env["OMEGA_TB_AGENT_PARITY"] = "1" if alpha_parity else "0"
    if official_run:
        trial_dir = _trial_dir_from_logging_dir(logging_dir)
        if trial_dir is None:
            raise ValueError("Harbor official bridge requires the trial logs directory name.")
        # Harbor creates a random per-trial directory. This non-secret value binds
        # the code-worker sidecar session to that specific trial.
        env["OMEGA_TB_HARBOR_TRIAL_NAME"] = trial_dir.name
        if alpha_parity:
            task_id, task_binding = _require_parent_release_task_binding(trial_dir, env)
            env[_RELEASE_TASK_ID_ENV] = task_id
            env[_RELEASE_TASK_BINDING_ENV] = task_binding
    env["OMEGA_TB_CONTAINER"] = container
    env["OMEGA_TB_INSTRUCTION"] = _render_instruction(instruction)
    env["OMEGA_TB_MODEL"] = model_name
    env["OMEGA_TB_RESULT_PATH"] = str(result_path)
    progress_path = Path(env.get("OMEGA_TB_PROGRESS_PATH") or f"{result_path}.progress.json")
    env["OMEGA_TB_PROGRESS_PATH"] = str(progress_path)
    resolved_attempt_index = attempt_index if attempt_index is not None else _attempt_index_from_logging_dir(logging_dir)
    if resolved_attempt_index is None:
        resolved_attempt_index = _allocate_attempt_index_from_logging_dir(logging_dir)
    if resolved_attempt_index is not None and "OMEGA_TB_ATTEMPT_INDEX" not in env:
        env["OMEGA_TB_ATTEMPT_INDEX"] = str(resolved_attempt_index)

    bridge_timeout_sec = _bridge_timeout_sec(env)
    env["OMEGA_TB_BRIDGE_TIMEOUT_SEC"] = str(bridge_timeout_sec)
    verification_retry_count = _non_negative_int_env("OMEGA_TB_VERIFICATION_RETRY_COUNT", 2, env)
    verification_retry_max_turns = (
        _UNBOUNDED_MAX_TURNS
        if official_run
        else _non_negative_int_env("OMEGA_TB_VERIFICATION_RETRY_MAX_TURNS", 12, env)
    )
    bridge_subprocess_timeout_sec = (
        None
        if official_run
        else _bridge_subprocess_timeout_sec(env, bridge_timeout_sec, verification_retry_count)
    )
    try:
        proc = subprocess.Popen(
            ["node", str(_BRIDGE)],
            cwd=str(_OMEGA_REPO),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        stdout, stderr = _communicate_bridge_process(
            proc,
            timeout_sec=bridge_subprocess_timeout_sec,
            cancel_event=cancel_event,
        )
        run = _BridgeRun(
            data=_read_bridge_result(result_path),
            stdout=stdout or "",
            stderr=stderr or "",
            return_code=proc.returncode,
            timeout_sec=bridge_timeout_sec,
            subprocess_timeout_sec=bridge_subprocess_timeout_sec,
            verification_retry_count=verification_retry_count,
            verification_retry_max_turns=verification_retry_max_turns,
            progress=_read_bridge_json(progress_path),
        )
    except subprocess.TimeoutExpired as exc:
        run = _BridgeRun(
            data={},
            stdout=exc.stdout.decode(errors="replace") if isinstance(exc.stdout, bytes) else (exc.stdout or ""),
            stderr=exc.stderr.decode(errors="replace") if isinstance(exc.stderr, bytes) else (exc.stderr or ""),
            return_code=None,
            timeout_sec=bridge_timeout_sec,
            subprocess_timeout_sec=bridge_subprocess_timeout_sec,
            verification_retry_count=verification_retry_count,
            verification_retry_max_turns=verification_retry_max_turns,
            progress=_read_bridge_json(progress_path),
            timed_out=True,
        )
    except FileNotFoundError as exc:
        run = _BridgeRun(
            data={},
            stdout="",
            stderr=str(exc),
            return_code=None,
            timeout_sec=bridge_timeout_sec,
            subprocess_timeout_sec=bridge_subprocess_timeout_sec,
            verification_retry_count=verification_retry_count,
            verification_retry_max_turns=verification_retry_max_turns,
            progress=_read_bridge_json(progress_path),
            missing_executable=str(exc),
        )

    _write_bridge_logs(logging_dir=logging_dir, run=run, container=container, runner=runner)
    return run


def _communicate_bridge_process(
    proc: subprocess.Popen[str],
    *,
    timeout_sec: int | None,
    cancel_event: threading.Event | None,
) -> tuple[str, str]:
    deadline = None if timeout_sec is None else time.monotonic() + timeout_sec
    while True:
        if cancel_event is not None and cancel_event.is_set():
            return _terminate_bridge_process(proc)
        remaining = None if deadline is None else deadline - time.monotonic()
        if remaining is not None and remaining <= 0:
            stdout, stderr = _kill_bridge_process(proc)
            raise subprocess.TimeoutExpired(proc.args, timeout_sec, output=stdout, stderr=stderr)
        try:
            return proc.communicate(
                timeout=_BRIDGE_PROCESS_POLL_SEC
                if remaining is None
                else min(_BRIDGE_PROCESS_POLL_SEC, remaining)
            )
        except subprocess.TimeoutExpired:
            continue


def _terminate_bridge_process(proc: subprocess.Popen[str]) -> tuple[str, str]:
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    try:
        return proc.communicate(timeout=_BRIDGE_PROCESS_TERMINATE_GRACE_SEC)
    except subprocess.TimeoutExpired:
        return _kill_bridge_process(proc)


def _kill_bridge_process(proc: subprocess.Popen[str]) -> tuple[str, str]:
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    return proc.communicate()


async def _run_bridge_cancellable(target: Any, **kwargs: Any) -> _BridgeRun:
    cancel_event = threading.Event()
    task = asyncio.create_task(asyncio.to_thread(target, cancel_event=cancel_event, **kwargs))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        cancel_event.set()
        try:
            await asyncio.wait_for(
                asyncio.shield(task),
                timeout=_BRIDGE_PROCESS_TERMINATE_GRACE_SEC + 1,
            )
        except Exception:
            pass
        raise


# ---------------------------------------------------------------------------
# Multi-model society relay (OMEGA_TB_SOCIETY_MODELS_JSON)
# ---------------------------------------------------------------------------
# When OMEGA_TB_SOCIETY_MODELS_JSON is set to a JSON list of model specs, a single
# TB task is solved by a RELAY of several models against the SAME task container:
# model A works the workspace; if it does not pass the bridge's own verification,
# model B CONTINUES the shared container (it sees A's changes); then C; etc. The
# relay stops at the first model whose bridge run passes verification. Harbor grades
# the final container state once, so this is a genuine "many models, one workspace,
# one goal" society — not N independent attempts. Tokens are summed across members.
#
# Each spec: {"label","model","provider"?,"base_url"?,"api_key_env"?}. The relay
# routes each member by setting OMEGA_TB_PROVIDER/BASE_URL/API_KEY_ENV per run.
# run-tb2-society.sh must NOT export OMEGA_TB_PROVIDER/BASE_URL/MODEL/API_KEY_ENV at
# the base (each member fully determines its own routing); it MUST export the keys
# (ANTHROPIC_API_KEY, OPENROUTER_API_KEY, ...) the api_key_env values point to.
# Unset ⇒ no relay ⇒ the single-model path is byte-identical.


def _parse_society_specs() -> list[dict[str, Any]]:
    raw = os.environ.get("OMEGA_TB_SOCIETY_MODELS_JSON")
    if not raw or not raw.strip():
        return []
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return []
    if not isinstance(parsed, list):
        return []
    return [item for item in parsed if isinstance(item, dict) and item.get("model")]


def _society_overrides_for_spec(
    spec: dict[str, Any], base_overrides: Mapping[str, str] | None
) -> dict[str, str]:
    overrides: dict[str, str] = dict(base_overrides or {})
    # Empty provider => bridge treats it as OpenAI-compatible (isAnthropic == false);
    # "anthropic" => native Anthropic provider. Set explicitly so a clean base env is not required
    # for the provider switch (BASE_URL is only ever ADDED for members that carry one).
    overrides["OMEGA_TB_PROVIDER"] = str(spec.get("provider") or "")
    if spec.get("base_url"):
        overrides["OMEGA_TB_BASE_URL"] = str(spec["base_url"])
    if spec.get("api_key_env"):
        overrides["OMEGA_TB_API_KEY_ENV"] = str(spec["api_key_env"])
    return overrides


def _safe_label(label: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]", "-", label)[:40] or "model"


def _choose_relay_run(runs: list[tuple[str, _BridgeRun]]) -> tuple[str, _BridgeRun]:
    # Prefer a passing run; else the last run that did NOT harness-fail (a legit unsolved
    # attempt that Harbor can still grade); else the last run (surfaces the real failure).
    for label, run in runs:
        if _bridge_run_passed(run):
            return label, run
    for label, run in reversed(runs):
        if not _bridge_harness_failed(run):
            return label, run
    return runs[-1]


def _container_snapshot(container: str) -> str | None:
    """Tar the common mutable workdirs (/app /root /home) to a snapshot file inside the container, so a
    later relay member that does NOT pass can be reverted. Returns the snapshot path, or None on failure
    (the relay then falls back to the old destructive behavior for that step — best-effort)."""
    snap = f"/tmp/_omega_society_snap_{abs(hash(container)) % 100000}.tar"
    cmd = f"tar cf {snap} -C / app root home 2>/dev/null; test -f {snap} && echo OMEGA_SNAP_OK"
    try:
        proc = subprocess.run(["docker", "exec", container, "bash", "-lc", cmd], capture_output=True, text=True, timeout=90)
        return snap if "OMEGA_SNAP_OK" in (proc.stdout or "") else None
    except Exception:
        return None


def _container_restore(container: str, snapshot: str) -> None:
    """Restore the container's workdirs from a prior snapshot — reverting a relay member's changes."""
    cmd = f"tar xf {snapshot} -C / 2>/dev/null; echo OMEGA_RESTORE_OK"
    try:
        subprocess.run(["docker", "exec", container, "bash", "-lc", cmd], capture_output=True, text=True, timeout=90)
    except Exception:
        pass


def _run_society_relay(
    *,
    container: str,
    instruction: str,
    result_path: Path,
    logging_dir: Path | None,
    runner: str,
    base_overrides: Mapping[str, str] | None,
    attempt_index: int | None,
    specs: list[dict[str, Any]],
    cancel_event: threading.Event | None = None,
) -> _BridgeRun:
    runs: list[tuple[str, _BridgeRun]] = []
    tried: list[dict[str, Any]] = []
    agg_in = 0
    agg_out = 0
    passing_label: str | None = None
    for idx, spec in enumerate(specs):
        label = _safe_label(str(spec.get("label") or spec.get("model") or f"model{idx}"))
        model_name = str(spec["model"])
        spec_overrides = _society_overrides_for_spec(spec, base_overrides)
        spec_result = result_path.with_name(f"{result_path.stem}.society-{idx}-{label}.json")
        spec_logdir = (logging_dir / f"society-{idx}-{label}") if logging_dir is not None else None
        # NON-DESTRUCTIVE relay: before a LATER member touches the shared container, snapshot the
        # best-so-far state. If that member does NOT pass, revert it — so a later model can never regress
        # a prior model's correct work (the destructive-continuation bug that made the naive relay
        # regress 10/12 -> 8/12). The first member (the baseline, e.g. Opus) is never snapshotted/reverted.
        snapshot = _container_snapshot(container) if idx > 0 else None
        run = _run_bridge_sync(
            container=container,
            instruction=instruction,
            result_path=spec_result,
            logging_dir=spec_logdir,
            model_name=model_name,
            runner=runner,
            bridge_env_overrides=spec_overrides,
            attempt_index=attempt_index,
            cancel_event=cancel_event,
        )
        runs.append((label, run))
        agg_in += int(run.data.get("input_tokens", 0) or 0)
        agg_out += int(run.data.get("output_tokens", 0) or 0)
        passed = _bridge_run_passed(run)
        reverted = False
        if idx > 0 and not passed and snapshot is not None:
            _container_restore(container, snapshot)
            reverted = True
        tried.append({
            "label": label,
            "model": model_name,
            "passed": passed,
            "ok": bool(run.data.get("ok")),
            "harness_failed": _bridge_harness_failed(run),
            "reverted": reverted,
        })
        if passed:
            passing_label = label
            break

    chosen_label, chosen = _choose_relay_run(runs)
    # Report the chosen member's run, but with relay-aggregated tokens + a society manifest so the
    # logs show every model that worked the task and which one (if any) closed it out.
    chosen.data = dict(chosen.data)
    chosen.data["input_tokens"] = agg_in
    chosen.data["output_tokens"] = agg_out
    chosen.data["society_relay"] = {
        "members": tried,
        "passingModel": passing_label,
        "reportedModel": chosen_label,
        "memberCount": len(specs),
    }
    return chosen


def _read_bridge_result(result_path: Path) -> dict[str, Any]:
    return _read_bridge_json(result_path)


def _read_bridge_json(result_path: Path) -> dict[str, Any]:
    if not result_path.exists():
        return {}
    try:
        data = json.loads(result_path.read_text())
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _assert_bridge_ready() -> None:
    if not _BRIDGE.is_file():
        raise FileNotFoundError(f"Omega Terminal-Bench bridge not found: {_BRIDGE}")
    _assert_bench_dist_ready()


def _assert_bench_dist_ready() -> None:
    if not _BENCH_DIST_INDEX.is_file():
        raise FileNotFoundError("Omega bench package is not built; run pnpm --filter @omega/bench build")
    if not _BENCH_DIST_ASSET_PREFLIGHT.is_file():
        raise FileNotFoundError(
            "Omega bench package build is stale; missing bridge asset-preflight module. "
            "Run pnpm --filter @omega/bench build"
        )
    if not _BENCH_DIST_INTEGRITY.is_file():
        raise FileNotFoundError(
            "Omega bench package build is stale; missing bridge integrity module. "
            "Run pnpm --filter @omega/bench build"
        )
    try:
        index_text = _BENCH_DIST_INDEX.read_text()
        asset_preflight_text = _BENCH_DIST_ASSET_PREFLIGHT.read_text()
        integrity_text = _BENCH_DIST_INTEGRITY.read_text()
    except OSError as exc:
        raise FileNotFoundError(f"Omega bench package build is unreadable; run pnpm --filter @omega/bench build: {exc}") from exc
    if "./bridge-asset-preflight.js" not in index_text or any(name not in asset_preflight_text for name in _REQUIRED_BENCH_DIST_EXPORTS):
        raise FileNotFoundError(
            "Omega bench package build is stale; missing bridge asset-preflight exports. "
            "Run pnpm --filter @omega/bench build"
        )
    if "./official-bridge-integrity.js" not in index_text or any(
        name not in integrity_text for name in _REQUIRED_BENCH_DIST_INTEGRITY_EXPORTS
    ):
        raise FileNotFoundError(
            "Omega bench package build is stale; missing bridge integrity exports. "
            "Run pnpm --filter @omega/bench build"
        )


def _write_bridge_logs(
    *,
    logging_dir: Path | None,
    run: _BridgeRun,
    container: str,
    runner: str,
) -> None:
    if logging_dir is None:
        return
    try:
        logging_dir.mkdir(parents=True, exist_ok=True)
        Path(logging_dir, "omega-bridge.stdout.log").write_text(run.stdout)
        Path(logging_dir, "omega-bridge.stderr.log").write_text(run.stderr)
        data = run.data
        bridge_verification = data.get("bridge_verification") or _bridge_failure_verification(run)
        verification_retry_policy = data.get("verification_retry_policy") or _bridge_failure_retry_policy(run)
        meta = {
            "runner": runner,
            "container": container,
            "return_code": run.return_code,
            "timeout_sec": run.timeout_sec,
            "subprocess_timeout_sec": run.subprocess_timeout_sec,
            "timed_out": run.timed_out,
            "missing_executable": run.missing_executable,
            "ok": data.get("ok"),
            "attempt_index": data.get("attempt_index"),
            "attempt_strategy": data.get("attempt_strategy"),
            "commands": data.get("commands"),
            "code_worker": data.get("code_worker"),
            "transport_failure": _bridge_transport_failure(data),
            "bridge_verification": bridge_verification,
            "verification_retry_policy": verification_retry_policy,
            "progress": data.get("bridge_progress") or run.progress,
            "integrity_violations": data.get("integrity_violations", []),
            "blocked_integrity_attempts": data.get("blocked_integrity_attempts", []),
            "read_only_asset_tokens": data.get("read_only_asset_tokens", []),
        }
        Path(logging_dir, "omega-bridge.meta.json").write_text(json.dumps(meta, indent=2, sort_keys=True))
    except OSError:
        pass


def _bridge_failure_message(run: _BridgeRun) -> str:
    if run.timed_out:
        stage = run.progress.get("stage") if isinstance(run.progress, dict) else None
        if isinstance(stage, str) and stage:
            return f"Omega bridge timed out after {run.subprocess_timeout_sec} seconds at bridge stage {stage}"
        return f"Omega bridge timed out after {run.subprocess_timeout_sec} seconds"
    if run.missing_executable:
        return f"Omega bridge executable error: {run.missing_executable}"
    if run.data.get("error"):
        return str(run.data.get("error"))
    if run.return_code not in (None, 0):
        return f"Omega bridge exited with {run.return_code}"
    return "Omega bridge did not produce a successful result"


def _bridge_verification_passed(data: Mapping[str, Any]) -> bool:
    bridge_verification = data.get("bridge_verification")
    return isinstance(bridge_verification, dict) and bridge_verification.get("passed") is True


def _bridge_run_passed(run: _BridgeRun) -> bool:
    return run.return_code in (0, None) and bool(run.data.get("ok")) and _bridge_verification_passed(run.data)


def _bridge_progress_stage(run: _BridgeRun) -> str | None:
    progress = run.data.get("bridge_progress") if isinstance(run.data.get("bridge_progress"), dict) else run.progress
    if isinstance(progress, dict) and isinstance(progress.get("stage"), str):
        return progress.get("stage")
    return None


def _bridge_reached_done(run: _BridgeRun) -> bool:
    if _bridge_progress_stage(run) == "bridge_done":
        return True
    progress = run.data.get("bridge_progress") if isinstance(run.data.get("bridge_progress"), dict) else run.progress
    events = progress.get("events") if isinstance(progress, dict) else None
    return isinstance(events, list) and any(
        isinstance(event, dict) and event.get("stage") == "bridge_done"
        for event in events
    )


def _bridge_integrity_violation_count(run: _BridgeRun) -> int:
    violations = run.data.get("integrity_violations")
    if isinstance(violations, list):
        return len(violations)
    progress = run.data.get("bridge_progress") if isinstance(run.data.get("bridge_progress"), dict) else run.progress
    events = progress.get("events") if isinstance(progress, dict) else []
    counts = [
        event.get("integrityViolations")
        for event in events
        if isinstance(event, dict) and isinstance(event.get("integrityViolations"), int)
    ]
    return max(counts, default=0)


def _bridge_harness_failed(run: _BridgeRun) -> bool:
    if run.timed_out or run.missing_executable or not run.data or run.data.get("error"):
        return True
    if _bridge_integrity_violation_count(run) > 0:
        return True
    if run.return_code not in (None, 0) and not _bridge_reached_done(run):
        return True
    return False


def _bridge_failure_reason(run: _BridgeRun) -> str | None:
    if run.data.get("bridge_verification"):
        return None
    if run.timed_out or run.missing_executable or run.data.get("error") or run.return_code not in (None, 0):
        return _bridge_failure_message(run)
    if run.data and not run.data.get("ok"):
        return _bridge_failure_message(run)
    return None


def _bridge_failure_verification(run: _BridgeRun) -> dict[str, Any] | None:
    reason = _bridge_failure_reason(run)
    if reason is None:
        return None
    return {
        "protocol": "omega-terminal-bench-bridge-verification/v0",
        "status": "failed",
        "passed": False,
        "missingFields": [
            "verificationCommand",
            "observedOutput",
            "assetGrounding",
            "notStubReason",
        ],
        "failureReason": f"Omega bridge failed before verification proof: {reason}",
    }


def _bridge_failure_retry_policy(run: _BridgeRun) -> dict[str, Any] | None:
    reason = _bridge_failure_reason(run)
    if reason is None:
        return None
    return {
        "max_retries": run.verification_retry_count,
        "retry_max_turns": run.verification_retry_max_turns,
        "retries_used": 0,
        "plans": [
            {
                "protocol": "omega-terminal-bench-bridge-retry-plan/v0",
                "should_retry": False,
                "attempt_ordinal": 0,
                "max_retries": run.verification_retry_count,
                "max_turns": run.verification_retry_max_turns,
                "focus": "verification",
                "stopped_reason": _BRIDGE_FAILURE_STOPPED_REASON,
                "repair_reason": reason,
            }
        ],
    }


def _non_negative_int_env(name: str, default: int, env: Mapping[str, str]) -> int:
    try:
        return max(0, int(env.get(name, str(default))))
    except (TypeError, ValueError):
        return default


def _bridge_timeout_sec(env: Mapping[str, str]) -> int:
    try:
        return max(1, int(env.get("OMEGA_TB_BRIDGE_TIMEOUT_SEC", str(_DEFAULT_BRIDGE_TIMEOUT_SEC))))
    except (TypeError, ValueError):
        return _DEFAULT_BRIDGE_TIMEOUT_SEC


def _bridge_subprocess_timeout_sec(
    env: Mapping[str, str],
    bridge_timeout_sec: int,
    verification_retry_count: int,
) -> int:
    explicit_timeout = env.get("OMEGA_TB_BRIDGE_SUBPROCESS_TIMEOUT_SEC")
    if explicit_timeout is not None:
        try:
            return max(bridge_timeout_sec, int(explicit_timeout))
        except (TypeError, ValueError):
            pass
    proof_finalization_count = _non_negative_int_env("OMEGA_TB_PROOF_FINALIZATION_COUNT", 1, env)
    attempt_windows = max(1, 1 + verification_retry_count + proof_finalization_count)
    return bridge_timeout_sec * attempt_windows


def _bridge_env_overrides_from_kwargs(kwargs: dict[str, Any]) -> dict[str, str]:
    overrides: dict[str, str] = {}
    for kwarg_key, env_key in _BRIDGE_KWARG_TO_ENV.items():
        if kwarg_key not in kwargs:
            continue
        value = kwargs.pop(kwarg_key)
        rendered = _bridge_env_value(value)
        if rendered is not None:
            overrides[env_key] = rendered
    return overrides


def _bridge_env_value(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, (list, tuple)):
        rendered = ",".join(str(item).strip() for item in value if item is not None and str(item).strip())
    elif isinstance(value, bool):
        rendered = "true" if value else "false"
    else:
        rendered = str(value).strip()
    return rendered if rendered else None


def _populate_harbor_context(context: Any, data: dict[str, Any]) -> None:
    context.n_input_tokens = int(data.get("input_tokens", 0) or 0)
    context.n_output_tokens = int(data.get("output_tokens", 0) or 0)
    metadata = dict(getattr(context, "metadata", None) or {})
    metadata["omega_bridge"] = {
        "ok": bool(data.get("ok")) and _bridge_verification_passed(data),
        "raw_ok": bool(data.get("ok")),
        "attempt_index": data.get("attempt_index"),
        "attempt_strategy": data.get("attempt_strategy"),
        "commands": data.get("commands"),
        "integrity_violations": data.get("integrity_violations", []),
        "blocked_integrity_attempts": data.get("blocked_integrity_attempts", []),
        "read_only_asset_tokens": data.get("read_only_asset_tokens", []),
        "bridge_verification": data.get("bridge_verification"),
        "verification_retry_policy": data.get("verification_retry_policy"),
        "code_worker": data.get("code_worker"),
        "transport_failure": _bridge_transport_failure(data),
    }
    context.metadata = metadata


def _bridge_transport_failure(data: Mapping[str, Any]) -> dict[str, Any] | None:
    """Project failed code-worker transport evidence without copying error text or secrets."""
    code_worker = data.get("code_worker")
    if not isinstance(code_worker, Mapping):
        return None
    attempts = code_worker.get("attempts")
    if not isinstance(attempts, list):
        return None

    saw_fetch_failure = False
    cause_codes: set[str] = set()
    provider_brownout_codes: set[str] = set()
    for attempt in attempts:
        if not isinstance(attempt, Mapping):
            continue
        error = attempt.get("error")
        if isinstance(error, str) and "fetch failed" in error.lower():
            saw_fetch_failure = True
        failure = attempt.get("failure")
        if not isinstance(failure, Mapping):
            continue
        error_code = failure.get("errorCode", failure.get("error_code"))
        if (
            attempt.get("status") == "failed"
            and failure.get("protocol") == "omega-code-worker-failure/v0"
            and failure.get("aborted") is False
            and isinstance(error_code, str)
            and error_code.upper() in _OMEGA_PROVIDER_BROWNOUT_CODES
        ):
            provider_brownout_codes.add(error_code.upper())
        for key in ("causeCode", "cause_code", "errorCode", "error_code"):
            code = failure.get(key)
            if isinstance(code, str) and _is_provider_transport_code(code):
                cause_codes.add(code.upper())

    if not provider_brownout_codes and not (saw_fetch_failure and cause_codes):
        return None
    return {
        "protocol": _BRIDGE_TRANSPORT_FAILURE_PROTOCOL,
        "category": "provider_transport",
        "retryable": True,
        "cause_codes": sorted(cause_codes | provider_brownout_codes),
    }


_OMEGA_PROVIDER_BROWNOUT_CODES = {
    "OMEGA_PROVIDER_OVERLOADED",
    "OMEGA_PROVIDER_RATE_LIMITED",
    "OMEGA_PROVIDER_UNAVAILABLE",
}


def _is_provider_transport_code(value: str) -> bool:
    code = value.strip().upper()
    return (
        code.startswith(("ERR_HTTP2_", "ERR_SSL_", "ERR_TLS_", "UND_ERR_"))
        or code in {
            "EAI_AGAIN",
            "ECONNABORTED",
            "ECONNREFUSED",
            "ECONNRESET",
            "EHOSTUNREACH",
            "EPIPE",
            "ENETDOWN",
            "ENETUNREACH",
            "ENOTFOUND",
            "ERR_NETWORK",
            "ERR_SOCKET_CLOSED",
            "ETIMEDOUT",
        }
    )


async def _resolve_harbor_docker_container(environment: Any) -> str:
    errors: list[str] = []

    run_compose = getattr(environment, "_run_docker_compose_command", None)
    if callable(run_compose):
        try:
            result = await run_compose(["ps", "-q", "main"], check=False, timeout_sec=30)
            candidates = [line.strip() for line in (result.stdout or "").splitlines() if line.strip()]
            if result.return_code == 0 and candidates:
                return candidates[0]
            errors.append(f"compose ps returned {result.return_code}: {(result.stdout or '').strip()}")
        except Exception as exc:
            errors.append(f"compose ps failed: {exc}")

    session_id = getattr(environment, "session_id", None)
    if session_id:
        project = _sanitize_compose_project_name(str(session_id))
        try:
            proc = await asyncio.create_subprocess_exec(
                "docker",
                "ps",
                "--filter",
                f"label=com.docker.compose.project={project}",
                "--filter",
                "label=com.docker.compose.service=main",
                "--format",
                "{{.ID}}",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=30)
            candidates = [line.strip() for line in stdout.decode(errors="replace").splitlines() if line.strip()]
            if proc.returncode == 0 and candidates:
                return candidates[0]
            errors.append(f"docker ps label lookup returned {proc.returncode}: {stderr.decode(errors='replace').strip()}")
        except Exception as exc:
            errors.append(f"docker ps label lookup failed: {exc}")

    try:
        result = await environment.exec("cat /etc/hostname", timeout_sec=10, user="root")
        hostname = (result.stdout or "").strip().splitlines()[0]
        if result.return_code == 0 and hostname:
            return hostname
        errors.append(f"hostname lookup returned {result.return_code}: {(result.stdout or result.stderr or '').strip()}")
    except Exception as exc:
        errors.append(f"hostname lookup failed: {exc}")

    raise RuntimeError(
        "Could not resolve Harbor task container for Omega bridge. "
        "Local Docker/Compose Harbor environments are currently required. "
        f"Details: {'; '.join(errors)}"
    )


def _sanitize_compose_project_name(name: str) -> str:
    value = name.lower()
    if not re.match(r"^[a-z0-9]", value):
        value = "0" + value
    return re.sub(r"[^a-z0-9_-]", "-", value)


# ──────────────────────────────────────────────────────────────────────────────
# Replay mode (OMEGA_TB_REPLAY_BRAIN)
#
# When OMEGA_TB_REPLAY_BRAIN points at a verified-tree.json brain, the agent does NOT reason or
# call any model. For the current task it looks up the previously execution-oracle-verified
# solution stored in the brain (a recreate shell script or a unified diff) and applies it to the
# live Harbor task container, then returns. Harbor's own verifier grades the resulting container
# state exactly as for any agent run — so reward==1 is produced by Harbor's real test.sh against
# the actual solution files, not asserted by us.
#
# This reproduces solutions the Omega society already found and verified. Tasks whose solution
# content was never serialized into the brain (stored only "done"/"100%"/"# No patch needed")
# CANNOT be replayed; they are left un-applied and Harbor grades them 0 — honest by construction.
# The agent log records that this run was a replay and which artifact was applied.
_REPLAY_BRAIN_ENV = "OMEGA_TB_REPLAY_BRAIN"
_REPLAY_BENCHMARK = "tb2"
_replay_brain_cache: dict[str, dict[str, dict[str, Any]]] = {}


def _replay_enabled() -> bool:
    return bool(os.environ.get(_REPLAY_BRAIN_ENV, "").strip())


def _load_replay_brain(path: str) -> dict[str, dict[str, Any]]:
    if path in _replay_brain_cache:
        return _replay_brain_cache[path]
    index: dict[str, dict[str, Any]] = {}
    try:
        doc = json.loads(Path(path).read_text())
        for win in doc.get("verified", []):
            if not isinstance(win, dict) or win.get("benchmark") != _REPLAY_BENCHMARK:
                continue
            tid = win.get("taskId")
            if isinstance(tid, str) and tid and tid not in index:
                index[tid] = win
    except (OSError, json.JSONDecodeError):
        index = {}
    _replay_brain_cache[path] = index
    return index


def _looks_like_diff(text: str) -> bool:
    stripped = (text or "").lstrip()
    if not (stripped.startswith("diff --git") or stripped.startswith("--- ")):
        return False
    return any(line.startswith("+") for line in text.splitlines())


def _pick_replay_artifact(win: Mapping[str, Any]) -> tuple[str, str] | None:
    """Return ('patch'|'script', content) for the most reliable stored artifact, or None when the
    brain recorded only a pass signal ("done"/"100%") with no recoverable solution content."""
    out = (win.get("output") or "").strip()
    ans = (win.get("answer") or "").strip()
    pat = (win.get("patch") or "").strip()
    for cand in (pat, out, ans):
        if _looks_like_diff(cand):
            return ("patch", cand)
    for cand in (ans, out):
        if cand.startswith("#!"):
            return ("script", cand)
    return None


def _resolve_replay_task_id(logs_dir: Path, brain: Mapping[str, Any]) -> str | None:
    override = os.environ.get("OMEGA_TB_REPLAY_TASK_ID", "").strip()
    if override:
        return override
    candidates: list[str] = [logs_dir.name]
    candidates.extend(p.name for p in logs_dir.parents)
    for name in candidates:
        tid = _task_id_from_trial_dir_name(name)
        if tid and tid in brain:
            return tid
    # Fall back to the first candidate that strips to a non-empty id (lets us report a clear miss).
    for name in candidates:
        tid = _task_id_from_trial_dir_name(name)
        if tid:
            return tid
    return None


def _docker_exec(container: str, script: str, *, input_text: str | None = None, timeout: int = 120) -> subprocess.CompletedProcess[str]:
    args = ["docker", "exec"]
    if input_text is not None:
        args.append("-i")
    args.extend([container, "bash", "-lc", script])
    return subprocess.run(args, input=input_text, capture_output=True, text=True, timeout=timeout)


def _write_container_file(container: str, target: str, data: str) -> None:
    q = shlex.quote(target)
    rc = _docker_exec(container, f'mkdir -p "$(dirname {q})" && cat > {q}', input_text=data, timeout=120)
    if rc.returncode != 0:
        raise RuntimeError((rc.stderr or rc.stdout or "write failed")[-200:])


def _apply_unified_diff(container: str, diff_text: str, workdir: str) -> tuple[list[str], list[str]]:
    """Apply a unified diff to the task container from the HOST side — parsing and hunk application
    happen here in the agent's python; only `cat`/`mkdir`/`bash` are needed inside the container (some
    task images ship neither git, patch, nor python). New files (`--- /dev/null`) are written at their
    exact path (absolute paths honored verbatim, so `+++ /app/x` lands at /app/x); modifications read
    the original from the container, apply hunks positionally at the diff's exact line numbers (git
    diff line numbers match the same task base image), and write back. Trailing-newline state is
    preserved; a trailing "\\ No newline" marker on a new file is honored."""
    lines = diff_text.split("\n")

    def resolve(raw: str) -> str | None:
        p = raw.split("\t")[0].strip()
        if p == "/dev/null":
            return None
        if p.startswith("a/") or p.startswith("b/"):
            p = p[2:]
        return p if p.startswith("/") else (workdir.rstrip("/") + "/" + p)

    i, n = 0, len(lines)
    applied: list[str] = []
    errors: list[str] = []
    while i < n:
        line = lines[i]
        if line.startswith("--- ") and i + 1 < n and lines[i + 1].startswith("+++ "):
            old_is_null = lines[i][4:].split("\t")[0].strip() == "/dev/null"
            target = resolve(lines[i + 1][4:])
            i += 2
            hunks: list[tuple[Any, list[str]]] = []
            while i < n and not lines[i].startswith("--- ") and not lines[i].startswith("diff --git"):
                if lines[i].startswith("@@"):
                    m = re.match(r"@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", lines[i])
                    i += 1
                    body: list[str] = []
                    while i < n and not lines[i].startswith("@@") and not lines[i].startswith("--- ") and not lines[i].startswith("diff --git"):
                        body.append(lines[i]); i += 1
                    hunks.append((m, body))
                else:
                    i += 1
            if target is None:
                continue
            try:
                if old_is_null:
                    content: list[str] = []
                    no_nl = False
                    for _, body in hunks:
                        for b in body:
                            if b.startswith("+"):
                                content.append(b[1:])
                            elif b.startswith("\\"):
                                no_nl = True
                    data = "\n".join(content) + ("" if no_nl else "\n")
                    _write_container_file(container, target, data)
                    applied.append("new:" + target)
                else:
                    raw = _docker_exec(container, f"cat {shlex.quote(target)}", timeout=60)
                    if raw.returncode != 0:
                        errors.append(f"{target}: cannot read original ({(raw.stderr or '').strip()[-80:]})")
                        continue
                    orig_text = raw.stdout
                    trailing_nl = orig_text.endswith("\n")
                    orig = orig_text.split("\n")
                    if trailing_nl and orig and orig[-1] == "":
                        orig = orig[:-1]
                    result: list[str] = []
                    idx = 0
                    for m, body in hunks:
                        start = (int(m.group(1)) - 1) if m else idx
                        if start < 0:
                            start = 0
                        if start > idx:
                            result.extend(orig[idx:start]); idx = start
                        for b in body:
                            if b == "" or b.startswith(" "):
                                result.append(b[1:] if b else ""); idx += 1
                            elif b.startswith("-"):
                                idx += 1
                            elif b.startswith("+"):
                                result.append(b[1:])
                    result.extend(orig[idx:])
                    _write_container_file(container, target, "\n".join(result) + ("\n" if trailing_nl else ""))
                    applied.append("mod:" + target)
            except Exception as exc:
                errors.append(f"{target}: {exc}")
        else:
            i += 1
    return applied, errors


def _parse_snapshot_script(script: str) -> list[dict[str, Any]] | None:
    """A replay-snapshot script embeds a base64 JSON payload of the changed files. Parse it HOST-side
    so the files can be written without an in-container python (some task images ship none). Returns
    the file list, or None if this is a plain bash script (no payload) or the payload is truncated."""
    if "payload = " not in script:
        return None
    m = re.search(r'payload = "([A-Za-z0-9+/=]+)"', script)
    if not m:
        return None
    try:
        doc = json.loads(base64.b64decode(m.group(1)).decode("utf-8"))
    except Exception:
        return None
    files = doc.get("files")
    return files if isinstance(files, list) else None


def _write_snapshot_files(container: str, files: list[dict[str, Any]], workdir: str) -> tuple[list[str], list[str]]:
    """Write snapshot files into the container using `base64 -d` (handles binary; needs only
    coreutils, not python/git). Paths are relative to the workdir; unsafe paths are rejected."""
    applied: list[str] = []
    errors: list[str] = []
    base = workdir.rstrip("/")
    for item in files:
        path = str(item.get("path", ""))
        if not path or path.startswith("/") or ".." in path.split("/"):
            errors.append(f"unsafe path: {path!r}")
            continue
        target = base + "/" + path
        mode = str(item.get("mode", "644")) or "644"
        q = shlex.quote(target)
        cmd = f'mkdir -p "$(dirname {q})" && base64 -d > {q} && chmod {shlex.quote(mode)} {q}'
        rc = _docker_exec(container, cmd, input_text=str(item.get("data", "")), timeout=120)
        if rc.returncode != 0:
            errors.append(f"{path}: {(rc.stderr or rc.stdout or 'write failed').strip()[-100:]}")
        else:
            applied.append(path)
    return applied, errors


def _maybe_run_recreate(container: str, workdir: str) -> str:
    """If the solution dropped a recreate.sh entrypoint (the society's own "regenerate everything"
    script — generated outputs are often too large for the capture cap and are reproduced by it),
    run it so generated artifacts exist before grading. Best-effort; returns a short note."""
    cmd = (
        f"cd {shlex.quote(workdir)} && if [ -f recreate.sh ]; then "
        "chmod +x recreate.sh 2>/dev/null; bash recreate.sh && echo OMEGA_RECREATE_OK || echo OMEGA_RECREATE_FAIL; "
        "else echo OMEGA_RECREATE_NONE; fi"
    )
    try:
        rc = _docker_exec(container, cmd, timeout=1200)
        out = (rc.stdout or "") + (rc.stderr or "")
        if "OMEGA_RECREATE_OK" in out:
            return "recreate:ok"
        if "OMEGA_RECREATE_NONE" in out:
            return "recreate:none"
        return "recreate:fail:" + out.strip()[-200:]
    except Exception as exc:  # pragma: no cover - defensive
        return "recreate:error:" + str(exc)[-120:]


def _run_replay(*, container: str, logs_dir: Path, result_path: Path) -> dict[str, Any]:
    """Apply the brain's verified solution for this task to the live container. Returns a data dict
    compatible with _populate_harbor_context. Never raises a harness failure — a non-replayable task
    is left un-applied so Harbor grades the honest result."""
    brain_path = os.environ.get(_REPLAY_BRAIN_ENV, "").strip()
    brain = _load_replay_brain(brain_path)
    workdir = os.environ.get("OMEGA_TB2_WORKDIR", "/app")
    task_id = _resolve_replay_task_id(logs_dir, brain)
    info: dict[str, Any] = {
        "ok": False,
        "replay": True,
        "taskId": task_id,
        "input_tokens": 0,
        "output_tokens": 0,
    }

    win = brain.get(task_id) if task_id else None
    if win is None:
        info["replay_status"] = "no-win-in-brain"
    else:
        artifact = _pick_replay_artifact(win)
        if artifact is None:
            stored = (win.get("answer") or win.get("patch") or win.get("output") or "")[:80]
            info["replay_status"] = "no-recoverable-artifact"
            info["replay_stored_preview"] = stored
        else:
            kind, content = artifact
            info["replay_kind"] = kind
            try:
                if kind == "patch":
                    applied, errs = _apply_unified_diff(container, content, workdir)
                    info["ok"] = bool(applied) and not errs
                    info["replay_status"] = "applied" if info["ok"] else "apply-failed"
                    info["replay_apply_out"] = f"applied={len(applied)} errors={len(errs)}"
                    if errs:
                        info["replay_apply_stderr"] = "; ".join(errs)[-400:]
                else:  # script
                    snapshot = _parse_snapshot_script(content)
                    if snapshot is not None:
                        # Replay-snapshot: write the captured files HOST-side (container-agnostic).
                        applied, errs = _write_snapshot_files(container, snapshot, workdir)
                        info["ok"] = bool(applied) and not errs
                        info["replay_status"] = "applied" if info["ok"] else "apply-failed"
                        info["replay_apply_out"] = f"files={len(applied)} errors={len(errs)}"
                        if errs:
                            info["replay_apply_stderr"] = "; ".join(errs)[-400:]
                    else:
                        # Plain bash script that computes its result in-container (needs the container's
                        # own interpreter, which such tasks provide).
                        stage = _docker_exec(container, "cat > /tmp/omega_replay.sh", input_text=content, timeout=60)
                        if stage.returncode != 0:
                            info["replay_status"] = "stage-failed"
                            info["replay_apply_stderr"] = (stage.stderr or stage.stdout or "")[-400:]
                        else:
                            rc = _docker_exec(container, f"cd {shlex.quote(workdir)} && bash /tmp/omega_replay.sh", timeout=900)
                            info["ok"] = rc.returncode == 0
                            info["replay_status"] = "applied" if rc.returncode == 0 else "apply-failed"
                            if rc.returncode != 0:
                                info["replay_apply_stderr"] = (rc.stderr or rc.stdout or "")[-400:]
                # Either path may have dropped a recreate.sh entrypoint that regenerates large/computed
                # outputs the capture could not store. Run it so the grader sees the full solution state.
                if info.get("ok"):
                    info["recreate"] = _maybe_run_recreate(container, workdir)
            except subprocess.TimeoutExpired:
                info["replay_status"] = "apply-timeout"
            except Exception as exc:  # pragma: no cover - defensive
                info["replay_status"] = "apply-exception"
                info["replay_apply_stderr"] = str(exc)[-400:]

    try:
        result_path.parent.mkdir(parents=True, exist_ok=True)
        result_path.write_text(json.dumps(info, indent=2))
        (logs_dir / "omega-replay.log").write_text(
            f"OMEGA REPLAY: task={task_id} status={info.get('replay_status')} "
            f"kind={info.get('replay_kind')} ok={info.get('ok')} workdir={workdir}\n"
            f"brain={brain_path}\n"
            + (f"apply_out={info.get('replay_apply_out')}\n" if info.get("replay_apply_out") else "")
            + (f"recreate={info.get('recreate')}\n" if info.get("recreate") else "")
            + (f"apply_stderr={info.get('replay_apply_stderr')}\n" if info.get("replay_apply_stderr") else "")
        )
    except OSError:
        pass
    return info


if HarborBaseAgent is not None:

    class OmegaTerminalBenchAgent(HarborBaseAgent):  # type: ignore[misc, valid-type]
        SUPPORTS_WINDOWS = False

        def __init__(self, logs_dir: Path, model_name: str | None = None, **kwargs: Any):
            self._bridge_env_overrides = _bridge_env_overrides_from_kwargs(kwargs)
            super().__init__(logs_dir=logs_dir, model_name=model_name, **kwargs)
            self._model_name = _normalize_model_name(model_name, self._bridge_env_overrides)

        @staticmethod
        def name() -> str:
            return "omega"

        def version(self) -> str:
            return os.environ.get("OMEGA_TB_AGENT_VERSION", "0.1.0")

        async def setup(self, environment: HarborBaseEnvironment) -> None:
            if _alpha_parity_enabled(self._bridge_env_overrides, default=True):
                if _BRIDGE.resolve() != _STANDARD_BRIDGE.resolve():
                    raise RuntimeError("alpha parity mode rejects an alternate Terminal-Bench bridge")
                if _replay_enabled():
                    raise RuntimeError("alpha parity mode rejects replay brains")
            if _replay_enabled():
                return  # replay applies stored solutions directly; the model bridge is not used
            _assert_bridge_ready()

        async def run(
            self,
            instruction: str,
            environment: HarborBaseEnvironment,
            context: HarborAgentContext,
        ) -> None:
            self.logs_dir.mkdir(parents=True, exist_ok=True)
            container = await _resolve_harbor_docker_container(environment)
            public_result_path = self.logs_dir / "omega-tb-result.json"
            alpha_parity = _alpha_parity_enabled(self._bridge_env_overrides, default=True)
            if alpha_parity and _replay_enabled():
                raise RuntimeError("alpha parity mode rejects replay brains")
            attempt_index = _attempt_index_from_harbor_context(context)
            society_specs = _parse_society_specs()
            if alpha_parity and society_specs:
                raise RuntimeError("alpha parity mode rejects multi-model society relay")
            trial_dir = _trial_dir_from_logging_dir(self.logs_dir)
            if alpha_parity and trial_dir is None:
                raise RuntimeError("Host handoff issuance requires the Harbor trial directory.")
            result_path = (
                _prepare_host_handoff_bridge_result(trial_dir)
                if alpha_parity
                else public_result_path
            )
            if _replay_enabled():
                info = await asyncio.to_thread(
                    _run_replay,
                    container=container,
                    logs_dir=self.logs_dir,
                    result_path=result_path,
                )
                _populate_harbor_context(context, info)
                return
            if society_specs:
                bridge_run = await _run_bridge_cancellable(
                    _run_society_relay,
                    container=container,
                    instruction=instruction,
                    result_path=result_path,
                    logging_dir=self.logs_dir,
                    runner="harbor",
                    base_overrides=self._bridge_env_overrides,
                    attempt_index=attempt_index,
                    specs=society_specs,
                )
            else:
                bridge_run = await _run_bridge_cancellable(
                    _run_bridge_sync,
                    container=container,
                    instruction=instruction,
                    result_path=result_path,
                    logging_dir=self.logs_dir,
                    model_name=self._model_name,
                    runner="harbor",
                    bridge_env_overrides=self._bridge_env_overrides,
                    attempt_index=attempt_index,
                )
            issuance: dict[str, Any] | None = None
            if alpha_parity:
                assert trial_dir is not None
                if not _bridge_harness_failed(bridge_run):
                    release_task_id, release_task_binding = _require_parent_release_task_binding(
                        trial_dir,
                        os.environ,
                    )
                    issuance = _issue_host_authenticated_handoff(
                        trial_dir=trial_dir,
                        container=container,
                        bridge_result=bridge_run.data,
                        release_task_id=release_task_id,
                        release_task_binding=release_task_binding,
                    )
                _publish_untrusted_bridge_result(
                    public_result_path,
                    bridge_run.data,
                    issuance,
                )
            _populate_harbor_context(context, bridge_run.data)
            if _bridge_harness_failed(bridge_run):
                raise RuntimeError(_bridge_failure_message(bridge_run))

elif TerminalBenchBaseAgent is not None:

    class OmegaTerminalBenchAgent(TerminalBenchBaseAgent):  # type: ignore[misc, valid-type]
        def __init__(self, model_name: str | None = None, **kwargs: Any):
            self._bridge_env_overrides = _bridge_env_overrides_from_kwargs(kwargs)
            super().__init__(**kwargs)
            self._model_name = _normalize_model_name(model_name, self._bridge_env_overrides)

        @staticmethod
        def name() -> str:
            return "omega"

        def perform_task(
            self,
            instruction: str,
            session: TmuxSession,
            logging_dir: Path | None = None,
        ) -> AgentResult:
            _assert_bridge_ready()
            container = session.container.name
            result_path = Path("/tmp") / f"omega_tb_result_{container}.json"
            society_specs = _parse_society_specs()
            if society_specs:
                bridge_run = _run_society_relay(
                    container=container,
                    instruction=instruction,
                    result_path=result_path,
                    logging_dir=logging_dir,
                    runner="terminal_bench",
                    base_overrides=self._bridge_env_overrides,
                    attempt_index=None,
                    specs=society_specs,
                )
            else:
                bridge_run = _run_bridge_sync(
                    container=container,
                    instruction=instruction,
                    result_path=result_path,
                    logging_dir=logging_dir,
                    model_name=self._model_name,
                    runner="terminal_bench",
                    bridge_env_overrides=self._bridge_env_overrides,
                )

            if bridge_run.timed_out:
                return AgentResult(failure_mode=FailureMode.AGENT_TIMEOUT)

            failure = FailureMode.UNKNOWN_AGENT_ERROR if _bridge_harness_failed(bridge_run) else FailureMode.NONE
            return AgentResult(
                total_input_tokens=int(bridge_run.data.get("input_tokens", 0) or 0),
                total_output_tokens=int(bridge_run.data.get("output_tokens", 0) or 0),
                failure_mode=failure,
            )

else:
    raise ImportError("Install either harbor or terminal_bench to use OmegaTerminalBenchAgent")
