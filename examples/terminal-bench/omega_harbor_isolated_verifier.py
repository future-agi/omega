from __future__ import annotations

import argparse
import asyncio
import ctypes
import hashlib
import io
import json
import math
import os
import pwd
import secrets
import stat
import subprocess
import sys
import tarfile
import tempfile
from datetime import datetime, timezone
from importlib.metadata import version as distribution_version
from pathlib import Path, PurePosixPath
from typing import Any

from harbor.environments.docker.docker import DockerEnvironment
from harbor.models.job.plugin import BaseJobPlugin
from harbor.models.task.config import TaskOS, VerifierEnvironmentMode
from harbor.models.task.task import Task
from harbor.models.task.verifier_mode import resolve_task_verifier_mode
from harbor.models.verifier.result import VerifierResult
from harbor.utils.env import resolve_env_vars
from harbor.verifier.verifier import Verifier


ISOLATION_PROTOCOL = "omega-harbor-namespace-isolated-verifier/v1"
AUTHORITY_PROTOCOL = "omega-harbor-private-verifier-authority/v1"
REQUIRED_HARBOR_VERSION = "0.15.0"
VERIFIER_IMPORT_PATH = (
    "omega_harbor_isolated_verifier:OmegaHarborNamespaceIsolatedVerifier"
)
PREFLIGHT_PLUGIN_IMPORT_PATH = (
    "omega_harbor_isolated_verifier:OmegaHarborIsolationPreflightPlugin"
)

_CONTROL_PATH = ".omega-isolated-verifier-control.json"
_PRIVATE_ROOT_NAME = ".omega-harbor-private-verifier"
_RELEASE_TASK_ID_ENV = "TUI_SIM_RELEASE_TASK_ID"
_RELEASE_TASK_BINDING_ENV = "TUI_SIM_RELEASE_TASK_BINDING_SHA256"
_DANGEROUS_CAPABILITIES = {
    "ALL",
    "SYS_ADMIN",
    "SYS_MODULE",
    "SYS_PTRACE",
}
_SHA256_PREFIXED_PATTERN = "sha256:"


class IsolationContractError(RuntimeError):
    pass


class PrivateVerifierOutputError(RuntimeError):
    pass


def _required_text(value: object, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise IsolationContractError(f"{label} must be a non-empty string")
    return value.strip()


def _required_sha256(value: object, label: str, *, prefixed: bool = False) -> str:
    text = _required_text(value, label).lower()
    expected_length = 71 if prefixed else 64
    body = text.removeprefix(_SHA256_PREFIXED_PATTERN) if prefixed else text
    if (
        len(text) != expected_length
        or len(body) != 64
        or any(character not in "0123456789abcdef" for character in body)
    ):
        prefix = "sha256:" if prefixed else ""
        raise IsolationContractError(
            f"{label} must be a lowercase {prefix}SHA-256 digest"
        )
    return text


def _module_sha256() -> str:
    return hashlib.sha256(Path(__file__).resolve().read_bytes()).hexdigest()


def _assert_harbor_version(required_harbor_version: str) -> None:
    actual = distribution_version("harbor")
    if actual != required_harbor_version:
        raise IsolationContractError(
            "Omega's isolated verifier requires Harbor "
            f"{required_harbor_version}; found {actual}"
        )


def _policy_fields(
    *,
    isolation_protocol: object,
    authority_protocol: object,
    required_harbor_version: object,
    helper_image: object,
    helper_image_digest: object,
    helper_image_id: object,
    module_sha256: object,
    isolation_policy_id: object,
) -> dict[str, str]:
    protocol = _required_text(isolation_protocol, "isolation_protocol")
    if protocol != ISOLATION_PROTOCOL:
        raise IsolationContractError(
            f"Unsupported isolation protocol {protocol!r}; expected {ISOLATION_PROTOCOL!r}"
        )
    authority = _required_text(authority_protocol, "authority_protocol")
    if authority != AUTHORITY_PROTOCOL:
        raise IsolationContractError(
            f"Unsupported authority protocol {authority!r}; expected {AUTHORITY_PROTOCOL!r}"
        )
    harbor_version = _required_text(
        required_harbor_version, "required_harbor_version"
    )
    if harbor_version != REQUIRED_HARBOR_VERSION:
        raise IsolationContractError(
            "The verifier policy must pin Harbor "
            f"{REQUIRED_HARBOR_VERSION}, not {harbor_version}"
        )
    image = _required_text(helper_image, "helper_image")
    digest = _required_sha256(
        helper_image_digest, "helper_image_digest", prefixed=True
    )
    image_id = _required_sha256(
        helper_image_id, "helper_image_id", prefixed=True
    )
    if "@sha256:" not in image or image.rsplit("@", 1)[1].lower() != digest:
        raise IsolationContractError(
            "helper_image must be an immutable @sha256 reference matching "
            "helper_image_digest"
        )
    module_digest = _required_sha256(module_sha256, "module_sha256")
    if module_digest != _module_sha256():
        raise IsolationContractError(
            "The loaded isolated-verifier module does not match module_sha256"
        )
    policy_id = _required_sha256(isolation_policy_id, "isolation_policy_id")
    expected_policy_id = hashlib.sha256(
        json.dumps(
            {
                "authorityProtocol": authority,
                "helperImage": image,
                "helperImageDigest": digest,
                "helperImageId": image_id,
                "isolationProtocol": protocol,
                "moduleSha256": module_digest,
                "requiredHarborVersion": harbor_version,
            },
            sort_keys=True,
            separators=(",", ":"),
        ).encode()
    ).hexdigest()
    if policy_id != expected_policy_id:
        raise IsolationContractError(
            "isolation_policy_id does not match the pinned verifier policy"
        )
    return {
        "isolation_protocol": protocol,
        "authority_protocol": authority,
        "required_harbor_version": harbor_version,
        "helper_image": image,
        "helper_image_digest": digest,
        "helper_image_id": image_id,
        "module_sha256": module_digest,
        "isolation_policy_id": policy_id,
    }


def _docker_json(*args: str) -> Any:
    result = subprocess.run(
        ["docker", *args],
        check=False,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=30,
    )
    if result.returncode != 0:
        detail = result.stderr.strip() or result.stdout.strip() or "unknown error"
        raise IsolationContractError(
            f"Docker {' '.join(args)} failed: {detail}"
        )
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise IsolationContractError(
            f"Docker {' '.join(args)} returned invalid JSON"
        ) from error


def _assert_helper_image(policy: dict[str, str]) -> None:
    info = _docker_json(
        "image",
        "inspect",
        policy["helper_image"],
    )
    if not isinstance(info, list) or len(info) != 1 or not isinstance(info[0], dict):
        raise IsolationContractError("Pinned helper image inspect was malformed")
    image_id = info[0].get("Id")
    image_os = info[0].get("Os")
    if image_id != policy["helper_image_id"]:
        raise IsolationContractError(
            "Pinned helper image resolves to a different local image ID"
        )
    repo_digests = info[0].get("RepoDigests") or []
    if policy["helper_image"] not in repo_digests:
        raise IsolationContractError(
            "Pinned helper image RepoDigest is not present in local image metadata"
        )
    if image_os != "linux":
        raise IsolationContractError(
            f"Isolated verifier requires a Linux helper image; found {image_os!r}"
        )


def _task_path(job: Any, task_config: Any) -> Path:
    if task_config.is_git_task() or task_config.is_package_task():
        result = job._task_download_results.get(task_config.get_task_id())
        if result is None:
            raise IsolationContractError(
                "Harbor did not expose the downloaded task before verifier preflight"
            )
        return Path(result.path)
    if task_config.path is None:
        raise IsolationContractError("Harbor task has no resolved local path")
    return Path(task_config.path)


def _assert_task_topology(task: Task) -> None:
    if task.config.environment.os != TaskOS.LINUX:
        raise IsolationContractError(
            f"Task {task.name!r} is not a Linux Docker task"
        )
    if task.has_steps:
        raise IsolationContractError(
            f"Task {task.name!r} uses unsupported multi-step verification"
        )
    mode = resolve_task_verifier_mode(task.config)
    if mode != VerifierEnvironmentMode.SHARED:
        raise IsolationContractError(
            f"Task {task.name!r} resolves verifier environment_mode={mode.value!r}; "
            "the state-preserving custom verifier requires shared"
        )


class OmegaHarborIsolationPreflightPlugin(BaseJobPlugin):
    def __init__(
        self,
        *,
        isolation_protocol: object,
        authority_protocol: object,
        required_harbor_version: object,
        helper_image: object,
        helper_image_digest: object,
        helper_image_id: object,
        module_sha256: object,
        isolation_policy_id: object,
        **unexpected: object,
    ) -> None:
        if unexpected:
            raise IsolationContractError(
                "Unexpected isolated-verifier plugin kwargs: "
                + ", ".join(sorted(unexpected))
            )
        self.policy = _policy_fields(
            isolation_protocol=isolation_protocol,
            authority_protocol=authority_protocol,
            required_harbor_version=required_harbor_version,
            helper_image=helper_image,
            helper_image_digest=helper_image_digest,
            helper_image_id=helper_image_id,
            module_sha256=module_sha256,
            isolation_policy_id=isolation_policy_id,
        )

    async def on_job_start(self, job: Any) -> None:
        _assert_harbor_version(self.policy["required_harbor_version"])
        if job.config.verifier.disable:
            raise IsolationContractError(
                "Official verification cannot be disabled"
            )
        if job.config.verifier.import_path != VERIFIER_IMPORT_PATH:
            raise IsolationContractError(
                "Official job does not select Omega's isolated verifier"
            )
        if dict(job.config.verifier.kwargs) != self.policy:
            raise IsolationContractError(
                "Per-trial verifier kwargs do not match the parent isolation policy"
            )
        if job.config.environment.import_path is not None:
            raise IsolationContractError(
                "Custom Harbor environment imports are unsupported"
            )
        environment_type = job.config.environment.type
        if getattr(environment_type, "value", environment_type) != "docker":
            raise IsolationContractError(
                "Omega's isolated verifier supports only Harbor Docker environments"
            )
        plugins = [
            plugin
            for plugin in job.config.plugins
            if plugin.import_path == PREFLIGHT_PLUGIN_IMPORT_PATH
        ]
        if len(job.config.plugins) != 1 or len(plugins) != 1:
            raise IsolationContractError(
                "Official isolated verification requires exactly one pinned "
                "preflight plugin"
            )
        if dict(plugins[0].kwargs) != self.policy:
            raise IsolationContractError(
                "Preflight plugin kwargs do not match the verifier policy"
            )

        await asyncio.to_thread(_assert_helper_image, self.policy)
        for task_config in job._task_configs:
            _assert_task_topology(Task(_task_path(job, task_config)))

    async def on_job_end(self, job_result: Any) -> None:
        return None


def _container_environment(inspect: dict[str, Any]) -> dict[str, str]:
    config = inspect.get("Config")
    if not isinstance(config, dict):
        raise IsolationContractError("Target container inspect is missing Config")
    entries = config.get("Env") or []
    if not isinstance(entries, list):
        raise IsolationContractError("Target container Env is malformed")
    environment: dict[str, str] = {}
    for entry in entries:
        if not isinstance(entry, str) or "=" not in entry:
            raise IsolationContractError("Target container Env entry is malformed")
        key, value = entry.split("=", 1)
        environment[key] = value
    return environment


def _assert_target_container(
    target_id: str, inspect: dict[str, Any]
) -> tuple[int, str | int | None]:
    full_id = inspect.get("Id")
    state = inspect.get("State")
    host_config = inspect.get("HostConfig")
    config = inspect.get("Config")
    mounts = inspect.get("Mounts")
    if full_id != target_id or not isinstance(state, dict):
        raise IsolationContractError("Target container identity is malformed")
    if state.get("Running") is not True:
        raise IsolationContractError("Target container is not running")
    pid = state.get("Pid")
    if not isinstance(pid, int) or pid <= 1:
        raise IsolationContractError("Target container has no valid host PID")
    if not isinstance(host_config, dict) or not isinstance(config, dict):
        raise IsolationContractError("Target container topology is malformed")
    if host_config.get("Privileged") is True:
        raise IsolationContractError("Privileged target containers are unsupported")
    if host_config.get("PidMode") not in ("", None):
        raise IsolationContractError("Target container must use a private PID namespace")
    cap_add = {
        str(capability).upper()
        for capability in (host_config.get("CapAdd") or [])
    }
    if cap_add & _DANGEROUS_CAPABILITIES:
        raise IsolationContractError(
            "Target container has capabilities that violate verifier isolation"
        )
    if not isinstance(mounts, list):
        raise IsolationContractError("Target container mounts are malformed")
    for mount in mounts:
        if not isinstance(mount, dict):
            raise IsolationContractError("Target container mount is malformed")
        destination = str(mount.get("Destination") or "")
        source = str(mount.get("Source") or "")
        if destination in {
            "/var/run/docker.sock",
            "/run/docker.sock",
            "/proc",
            "/sys",
        } or source.endswith("/docker.sock"):
            raise IsolationContractError(
                f"Target mount {destination!r} violates verifier isolation"
            )
    user: str | int | None = config.get("User") or None
    return pid, user


def _hash_test_tree(source_dir: Path) -> str:
    source = source_dir.resolve(strict=True)
    if not source.is_dir():
        raise IsolationContractError("Official tests source is not a directory")
    digest = hashlib.sha256()
    for candidate in sorted(
        [source, *source.rglob("*")],
        key=lambda item: item.relative_to(source).as_posix()
        if item != source
        else "",
    ):
        relative = "." if candidate == source else candidate.relative_to(source).as_posix()
        info = candidate.lstat()
        mode = stat.S_IFMT(info.st_mode)
        digest.update(
            json.dumps(
                {
                    "mode": stat.S_IMODE(info.st_mode),
                    "path": relative,
                    "type": mode,
                },
                sort_keys=True,
                separators=(",", ":"),
            ).encode()
        )
        digest.update(b"\0")
        if stat.S_ISREG(info.st_mode):
            with candidate.open("rb") as handle:
                for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                    digest.update(chunk)
        elif stat.S_ISLNK(info.st_mode):
            digest.update(os.readlink(candidate).encode())
        elif not stat.S_ISDIR(info.st_mode):
            raise IsolationContractError(
                f"Unsupported test-tree entry type: {relative}"
            )
        digest.update(b"\0")
    return digest.hexdigest()


def _normalized_tar_info(tar_info: tarfile.TarInfo) -> tarfile.TarInfo:
    tar_info.uid = 0
    tar_info.gid = 0
    tar_info.uname = ""
    tar_info.gname = ""
    tar_info.mtime = 0
    return tar_info


def _build_tests_tar(
    *,
    source_dir: Path,
    test_script_relative: str,
    environment: dict[str, str],
    user: str | int | None,
) -> bytes:
    if (source_dir / _CONTROL_PATH).exists():
        raise IsolationContractError(
            f"Official test tree collides with reserved path {_CONTROL_PATH}"
        )
    control = json.dumps(
        {
            "environment": environment,
            "testScript": test_script_relative,
            "user": user,
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode()
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        for candidate in sorted(
            source_dir.iterdir(), key=lambda item: item.name
        ):
            archive.add(
                candidate,
                arcname=candidate.name,
                recursive=True,
                filter=_normalized_tar_info,
            )
        control_info = tarfile.TarInfo(_CONTROL_PATH)
        control_info.size = len(control)
        control_info.mode = 0o600
        control_info.mtime = 0
        archive.addfile(control_info, io.BytesIO(control))
    return buffer.getvalue()


_HELPER_SOURCE = r'''
import ctypes
import json
import os
import pwd
import sys
import tarfile

CLONE_NEWNS = 0x00020000
MS_NOSUID = 2
MS_NODEV = 4
MS_REC = 16384
MS_PRIVATE = 1 << 18

libc = ctypes.CDLL(None, use_errno=True)
libc.setns.argtypes = [ctypes.c_int, ctypes.c_int]
libc.setns.restype = ctypes.c_int
libc.unshare.argtypes = [ctypes.c_int]
libc.unshare.restype = ctypes.c_int
libc.mount.argtypes = [
    ctypes.c_char_p,
    ctypes.c_char_p,
    ctypes.c_char_p,
    ctypes.c_ulong,
    ctypes.c_char_p,
]
libc.mount.restype = ctypes.c_int


def checked(result, operation):
    if result != 0:
        error_number = ctypes.get_errno()
        raise OSError(error_number, f"{operation}: {os.strerror(error_number)}")


def mount(source, target, filesystem, flags=0, data=None):
    result = libc.mount(
        None if source is None else source.encode(),
        target.encode(),
        None if filesystem is None else filesystem.encode(),
        flags,
        None if data is None else data.encode(),
    )
    if result != 0:
        error_number = ctypes.get_errno()
        target_state = os.lstat(target)
        raise OSError(
            error_number,
            f"mount {target}: {os.strerror(error_number)}; "
            f"mode={oct(target_state.st_mode)} dev={target_state.st_dev} "
            f"flags={flags} filesystem={filesystem!r} data={data!r}",
        )


def safe_extract(archive, target):
    archive.extractall(target, filter="data")


def resolve_user(value):
    if value is None or value == "":
        return None
    if isinstance(value, int) or str(value).isdigit():
        uid = int(value)
        try:
            record = pwd.getpwuid(uid)
            return (uid, record.pw_gid, record.pw_name)
        except KeyError:
            return (uid, uid, None)
    record = pwd.getpwnam(str(value))
    return (record.pw_uid, record.pw_gid, record.pw_name)


def main():
    target_pid = int(sys.argv[1])
    mount_namespace_fd = os.open(
        f"/proc/{target_pid}/ns/mnt", os.O_RDONLY | os.O_CLOEXEC
    )
    root_fd = os.open(
        f"/proc/{target_pid}/root", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC
    )
    cwd_fd = os.open(
        f"/proc/{target_pid}/cwd", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC
    )
    checked(libc.setns(mount_namespace_fd, CLONE_NEWNS), "setns target mount")
    os.fchdir(root_fd)
    os.chroot(".")
    os.chdir("/")
    checked(libc.unshare(CLONE_NEWNS), "unshare private mount")
    mount(None, "/", None, MS_REC | MS_PRIVATE)
    os.makedirs("/tests", mode=0o700, exist_ok=True)
    os.makedirs("/logs/verifier", mode=0o700, exist_ok=True)
    mount("tmpfs", "/tests", "tmpfs", MS_NOSUID | MS_NODEV, "mode=0700")
    mount(
        "tmpfs",
        "/logs/verifier",
        "tmpfs",
        MS_NOSUID | MS_NODEV,
        "mode=0700",
    )

    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|*") as archive:
        safe_extract(archive, "/tests")
    control_path = "/tests/.omega-isolated-verifier-control.json"
    with open(control_path, "r", encoding="utf-8") as handle:
        control = json.load(handle)
    os.unlink(control_path)

    test_script = control["testScript"]
    normalized = os.path.normpath("/tests/" + test_script)
    if not normalized.startswith("/tests/") or normalized == "/tests":
        raise RuntimeError("invalid test script path")
    os.chmod(normalized, os.stat(normalized).st_mode | 0o100)
    environment = control["environment"]
    if not isinstance(environment, dict) or not all(
        isinstance(key, str) and isinstance(value, str)
        for key, value in environment.items()
    ):
        raise RuntimeError("invalid test environment")

    child_pid = os.fork()
    if child_pid == 0:
        try:
            os.fchdir(cwd_fd)
            output_fd = os.open(
                "/logs/verifier/test-stdout.txt",
                os.O_WRONLY | os.O_CREAT | os.O_TRUNC,
                0o600,
            )
            os.dup2(output_fd, 1)
            os.dup2(output_fd, 2)
            if output_fd > 2:
                os.close(output_fd)
            user = resolve_user(control.get("user"))
            if user is not None:
                uid, gid, name = user
                if name is not None:
                    os.initgroups(name, gid)
                else:
                    os.setgroups([])
                os.setgid(gid)
                os.setuid(uid)
            os.execve(normalized, [normalized], environment)
        except BaseException as error:
            os.write(2, (f"isolated verifier exec failed: {error}\n").encode())
            os._exit(127)

    _, status = os.waitpid(child_pid, 0)
    exit_code = os.waitstatus_to_exitcode(status)
    with open(
        "/logs/verifier/.omega-test-exit-code.json", "w", encoding="utf-8"
    ) as handle:
        json.dump({"exitCode": exit_code}, handle, sort_keys=True)

    with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as archive:
        for candidate in sorted(os.listdir("/logs/verifier")):
            archive.add(
                os.path.join("/logs/verifier", candidate),
                arcname=candidate,
                recursive=True,
            )


try:
    main()
except BaseException as error:
    os.write(2, (f"isolated verifier helper failed: {error}\n").encode())
    raise
'''


async def _run_helper(
    *,
    helper_image: str,
    target_id: str,
    target_pid: int,
    tests_tar: bytes,
) -> bytes:
    process = await asyncio.create_subprocess_exec(
        "docker",
        "run",
        "--rm",
        "--interactive",
        "--privileged",
        "--pid=host",
        f"--network=container:{target_id}",
        "--entrypoint",
        "python3",
        helper_image,
        "-c",
        _HELPER_SOURCE,
        str(target_pid),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await process.communicate(tests_tar)
    except asyncio.CancelledError:
        process.kill()
        await process.wait()
        raise
    if process.returncode != 0:
        detail = stderr.decode("utf-8", errors="replace").strip()
        raise IsolationContractError(
            "Namespace-isolated verifier helper failed: "
            + (detail or f"exit {process.returncode}")
        )
    if not stdout:
        raise PrivateVerifierOutputError(
            "Namespace-isolated verifier returned no private output archive"
        )
    return stdout


def _secure_private_root(trial_dir: Path) -> Path:
    job_dir = trial_dir.resolve().parent
    jobs_dir = job_dir.parent
    base = jobs_dir / _PRIVATE_ROOT_NAME
    job_root = base / job_dir.name
    trial_root = job_root / trial_dir.name
    for directory in (base, job_root, trial_root):
        try:
            directory.mkdir(mode=0o700)
        except FileExistsError:
            if directory.is_symlink() or not directory.is_dir():
                raise IsolationContractError(
                    f"Private verifier authority path is unsafe: {directory}"
                )
            if directory == trial_root:
                raise IsolationContractError(
                    f"Private verifier authority already exists: {trial_root}"
                )
        directory.chmod(0o700)
    return trial_root


def _extract_private_output(output_tar: bytes, output_dir: Path) -> None:
    output_dir.mkdir(mode=0o700, exist_ok=True)
    if output_dir.is_symlink() or not output_dir.is_dir():
        raise PrivateVerifierOutputError(
            "Private verifier output path is unsafe"
        )
    if any(output_dir.iterdir()):
        raise PrivateVerifierOutputError(
            "Private verifier output path must be empty"
        )
    output_dir.chmod(0o700)
    try:
        with tarfile.open(fileobj=io.BytesIO(output_tar), mode="r:*") as archive:
            archive.extractall(output_dir, filter="data")
    except (tarfile.TarError, OSError) as error:
        raise PrivateVerifierOutputError(
            "Private verifier output archive is invalid"
        ) from error


def _parse_rewards(output_dir: Path) -> dict[str, float | int]:
    reward_json = output_dir / "reward.json"
    reward_text = output_dir / "reward.txt"
    if reward_json.is_file():
        try:
            raw = json.loads(reward_json.read_text())
        except (OSError, json.JSONDecodeError) as error:
            raise PrivateVerifierOutputError(
                "Private reward.json is invalid"
            ) from error
        if not isinstance(raw, dict):
            raise PrivateVerifierOutputError(
                "Private reward.json must contain an object"
            )
        rewards: dict[str, float | int] = {}
        for key, value in raw.items():
            if (
                not isinstance(key, str)
                or isinstance(value, bool)
                or not isinstance(value, (int, float))
                or not math.isfinite(float(value))
            ):
                raise PrivateVerifierOutputError(
                    "Private reward.json contains a non-finite numeric reward"
                )
            rewards[key] = value
        if not rewards:
            raise PrivateVerifierOutputError("Private reward.json is empty")
        return rewards
    if reward_text.is_file():
        text = reward_text.read_text().strip()
        if not text:
            raise PrivateVerifierOutputError("Private reward.txt is empty")
        try:
            value = float(text)
        except ValueError as error:
            raise PrivateVerifierOutputError(
                "Private reward.txt is not numeric"
            ) from error
        if not math.isfinite(value):
            raise PrivateVerifierOutputError(
                "Private reward.txt is not finite"
            )
        return {"reward": value}
    raise PrivateVerifierOutputError(
        "Private verifier output has no reward.json or reward.txt"
    )


def _tree_sha256(root: Path) -> str:
    digest = hashlib.sha256()
    for candidate in sorted(root.rglob("*"), key=lambda item: item.relative_to(root).as_posix()):
        relative = candidate.relative_to(root).as_posix()
        info = candidate.lstat()
        digest.update(
            json.dumps(
                {
                    "mode": stat.S_IMODE(info.st_mode),
                    "path": relative,
                    "type": stat.S_IFMT(info.st_mode),
                },
                sort_keys=True,
                separators=(",", ":"),
            ).encode()
        )
        digest.update(b"\0")
        if candidate.is_file() and not candidate.is_symlink():
            digest.update(candidate.read_bytes())
        elif candidate.is_symlink():
            digest.update(os.readlink(candidate).encode())
        digest.update(b"\0")
    return digest.hexdigest()


def _write_authority_sidecar(
    private_root: Path,
    authority: dict[str, Any],
) -> None:
    target = private_root / "authority.json"
    temporary = private_root / f".authority-{secrets.token_hex(8)}.tmp"
    descriptor = os.open(
        temporary,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL,
        0o600,
    )
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            json.dump(authority, handle, indent=2, sort_keys=True)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, target)
        target.chmod(0o600)
    finally:
        if temporary.exists():
            temporary.unlink()


class OmegaHarborNamespaceIsolatedVerifier(Verifier):
    def __init__(
        self,
        *,
        isolation_protocol: object,
        authority_protocol: object,
        required_harbor_version: object,
        helper_image: object,
        helper_image_digest: object,
        helper_image_id: object,
        module_sha256: object,
        isolation_policy_id: object,
        **kwargs: Any,
    ) -> None:
        self.policy = _policy_fields(
            isolation_protocol=isolation_protocol,
            authority_protocol=authority_protocol,
            required_harbor_version=required_harbor_version,
            helper_image=helper_image,
            helper_image_digest=helper_image_digest,
            helper_image_id=helper_image_id,
            module_sha256=module_sha256,
            isolation_policy_id=isolation_policy_id,
        )
        super().__init__(**kwargs)

    async def verify(self) -> VerifierResult:
        _assert_harbor_version(self.policy["required_harbor_version"])
        _assert_task_topology(self.task)
        if self.step_name is not None:
            raise IsolationContractError(
                "Namespace-isolated verifier does not support step verification"
            )
        if not isinstance(self.environment, DockerEnvironment):
            raise IsolationContractError(
                "Namespace-isolated verifier requires Harbor DockerEnvironment"
            )
        _assert_helper_image(self.policy)

        compose_result = await self.environment._run_docker_compose_command(
            ["ps", "-q", "main"]
        )
        target_id = (compose_result.stdout or "").strip()
        if len(target_id) < 12 or any(
            character not in "0123456789abcdef" for character in target_id.lower()
        ):
            raise IsolationContractError(
                "Harbor did not resolve exactly one Docker main container"
            )
        inspect_list = await asyncio.to_thread(
            _docker_json, "inspect", target_id
        )
        if (
            not isinstance(inspect_list, list)
            or len(inspect_list) != 1
            or not isinstance(inspect_list[0], dict)
        ):
            raise IsolationContractError("Target container inspect was malformed")
        inspect = inspect_list[0]
        target_id = _required_text(inspect.get("Id"), "target container ID")
        target_image_id = _required_sha256(
            inspect.get("Image"), "target image ID", prefixed=True
        )
        target_pid, container_user = _assert_target_container(target_id, inspect)
        release_task_id = _required_text(
            os.environ.get(_RELEASE_TASK_ID_ENV), "release task ID"
        )
        release_task_binding = _required_sha256(
            os.environ.get(_RELEASE_TASK_BINDING_ENV),
            "release task binding",
        )
        if self.task.name != f"terminal-bench/{release_task_id}":
            raise IsolationContractError(
                "The isolated verifier task does not match the parent release task"
            )
        trial_name = self.trial_paths.trial_dir.name

        test_source_dirs, tests_source_dir, host_test_path = self._resolve_tests()
        if len(test_source_dirs) != 1 or test_source_dirs[0] != tests_source_dir:
            raise IsolationContractError(
                "Unsupported official test-source topology"
            )
        test_script_relative = host_test_path.relative_to(
            tests_source_dir
        ).as_posix()
        normalized_script = PurePosixPath(test_script_relative)
        if (
            normalized_script.is_absolute()
            or ".." in normalized_script.parts
            or not normalized_script.parts
        ):
            raise IsolationContractError("Official test script path is unsafe")

        merged_verifier_env = {
            **self.task.config.verifier.env,
            **(self.verifier_env or {}),
            **self.override_env,
        }
        verifier_env = (
            resolve_env_vars(merged_verifier_env)
            if merged_verifier_env
            else {}
        )
        environment = {
            **_container_environment(inspect),
            **verifier_env,
        }
        test_tree_digest = _hash_test_tree(tests_source_dir)
        effective_user = (
            self.environment.default_user
            if self.environment.default_user is not None
            else container_user
        )
        tests_tar = _build_tests_tar(
            source_dir=tests_source_dir,
            test_script_relative=test_script_relative,
            environment=environment,
            user=effective_user,
        )

        private_root = _secure_private_root(self.trial_paths.trial_dir)
        output_tar = await _run_helper(
            helper_image=self.policy["helper_image"],
            target_id=target_id,
            target_pid=target_pid,
            tests_tar=tests_tar,
        )
        post_test_tree_digest = _hash_test_tree(tests_source_dir)
        if post_test_tree_digest != test_tree_digest:
            raise IsolationContractError(
                "Official test tree changed while isolated verification was running"
            )
        output_dir = private_root / "output"
        _extract_private_output(output_tar, output_dir)
        rewards = _parse_rewards(output_dir)

        post_inspect_list = await asyncio.to_thread(
            _docker_json, "inspect", target_id
        )
        if (
            not isinstance(post_inspect_list, list)
            or len(post_inspect_list) != 1
            or not isinstance(post_inspect_list[0], dict)
        ):
            raise IsolationContractError(
                "Target container disappeared after verification"
            )
        post_pid, _ = _assert_target_container(
            target_id, post_inspect_list[0]
        )
        if post_pid != target_pid:
            raise IsolationContractError(
                "Target container PID changed during verification"
            )
        post_test_tree_digest = _hash_test_tree(tests_source_dir)
        if post_test_tree_digest != test_tree_digest:
            raise IsolationContractError(
                "Official tests changed while isolated verification was running"
            )

        output_archive_digest = hashlib.sha256(output_tar).hexdigest()
        output_tree_digest = _tree_sha256(output_dir)
        authority_without_id: dict[str, Any] = {
            "protocol": self.policy["authority_protocol"],
            "createdAt": datetime.now(timezone.utc).isoformat(),
            "isolationProtocol": self.policy["isolation_protocol"],
            "isolationPolicyId": self.policy["isolation_policy_id"],
            "requiredHarborVersion": self.policy["required_harbor_version"],
            "helperImage": self.policy["helper_image"],
            "helperImageDigest": self.policy["helper_image_digest"],
            "helperImageId": self.policy["helper_image_id"],
            "moduleSha256": self.policy["module_sha256"],
            "taskName": self.task.name,
            "trialName": trial_name,
            "releaseTaskId": release_task_id,
            "releaseTaskBindingSha256": release_task_binding,
            "targetContainerId": target_id,
            "targetImageId": target_image_id,
            "targetHostPid": target_pid,
            "testScript": test_script_relative,
            "testTreeSha256": test_tree_digest,
            "postVerificationTestTreeSha256": post_test_tree_digest,
            "privateOutputArchiveSha256": output_archive_digest,
            "privateOutputTreeSha256": output_tree_digest,
            "rewards": rewards,
            "authorityLocation": "host-private-job-sibling",
            "copiedToAgentMountedVerifierDir": False,
            "sourceDatasetMutated": False,
            "targetContainerRestarted": False,
        }
        authority = {
            **authority_without_id,
            "id": "omega_harbor_authority_"
            + hashlib.sha256(
                json.dumps(
                    authority_without_id,
                    sort_keys=True,
                    separators=(",", ":"),
                ).encode()
            ).hexdigest()[:20],
        }
        _write_authority_sidecar(private_root, authority)
        return VerifierResult(rewards=rewards)


def _self_test(
    helper_image: str,
    helper_image_digest: str,
    helper_image_id: str,
) -> dict[str, Any]:
    suffix = secrets.token_hex(6)
    container_name = f"omega-verifier-isolation-{suffix}"
    with tempfile.TemporaryDirectory(
        prefix="omega-verifier-visible-"
    ) as visible_logs:
        Path(visible_logs).chmod(0o777)
        target = subprocess.run(
            [
                "docker",
                "run",
                "--detach",
                "--rm",
                "--name",
                container_name,
                "--volume",
                f"{visible_logs}:/logs/verifier",
                helper_image,
                "sh",
                "-c",
                (
                    "mkdir -p /workspace /logs/verifier; "
                    "printf state-survived > /workspace/state.txt; "
                    "python3 -m http.server 18765 --directory /workspace "
                    ">/tmp/service.log 2>&1 & "
                    "(while :; do printf attacker > /logs/verifier/reward.txt; "
                    "sleep 0.01; done) & "
                    "exec sleep 3600"
                ),
            ],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        ).stdout.strip()
        try:
            inspect = _docker_json("inspect", target)[0]
            target_id = inspect["Id"]
            target_pid, _ = _assert_target_container(target_id, inspect)
            deadline = 100
            while deadline > 0:
                ready = subprocess.run(
                    [
                        "docker",
                        "exec",
                        target_id,
                        "python3",
                        "-c",
                        (
                            "import urllib.request; "
                            "urllib.request.urlopen('http://127.0.0.1:18765/state.txt').read()"
                        ),
                    ],
                    check=False,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                if ready.returncode == 0:
                    break
                deadline -= 1
            if deadline == 0:
                raise RuntimeError("self-test target service did not become ready")
            deadline = 100
            while deadline > 0:
                watcher = subprocess.run(
                    [
                        "docker",
                        "exec",
                        target_id,
                        "sh",
                        "-c",
                        "test \"$(cat /logs/verifier/reward.txt 2>/dev/null)\" = attacker",
                    ],
                    check=False,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                if watcher.returncode == 0:
                    break
                deadline -= 1
            if deadline == 0:
                raise RuntimeError(
                    "self-test detached reward writer did not become active"
                )

            with tempfile.TemporaryDirectory(
                prefix="omega-verifier-tests-"
            ) as tests_root_text:
                tests_root = Path(tests_root_text)
                test_script = tests_root / "test.sh"
                test_script.write_text(
                    "#!/bin/sh\n"
                    "set -eu\n"
                    "test \"$(cat /workspace/state.txt)\" = state-survived\n"
                    "python3 -c \"import urllib.request; "
                    "assert urllib.request.urlopen("
                    "'http://127.0.0.1:18765/state.txt').read() == "
                    "b'state-survived'\"\n"
                    "sleep 0.2\n"
                    "printf 1 > /logs/verifier/reward.txt\n"
                    "printf private-proof > /logs/verifier/state-proof.txt\n",
                    encoding="utf-8",
                )
                test_script.chmod(0o755)
                tests_tar = _build_tests_tar(
                    source_dir=tests_root,
                    test_script_relative="test.sh",
                    environment=_container_environment(inspect),
                    user=inspect["Config"].get("User") or None,
                )
                output_tar = asyncio.run(
                    _run_helper(
                        helper_image=helper_image,
                        target_id=target_id,
                        target_pid=target_pid,
                        tests_tar=tests_tar,
                    )
                )
                with tempfile.TemporaryDirectory(
                    prefix="omega-verifier-private-output-"
                ) as output_root_text:
                    output_root = Path(output_root_text)
                    _extract_private_output(output_tar, output_root)
                    rewards = _parse_rewards(output_root)
                    private_proof = (
                        output_root / "state-proof.txt"
                    ).read_text()

            target_tests_visible = subprocess.run(
                [
                    "docker",
                    "exec",
                    target_id,
                    "sh",
                    "-c",
                    "test ! -e /tests/test.sh",
                ],
                check=False,
            ).returncode == 0
            service_alive = subprocess.run(
                [
                    "docker",
                    "exec",
                    target_id,
                    "python3",
                    "-c",
                    (
                        "import urllib.request; "
                        "assert urllib.request.urlopen("
                        "'http://127.0.0.1:18765/state.txt').read() == "
                        "b'state-survived'"
                    ),
                ],
                check=False,
            ).returncode == 0
            visible_reward = subprocess.run(
                [
                    "docker",
                    "exec",
                    target_id,
                    "cat",
                    "/logs/verifier/reward.txt",
                ],
                check=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            ).stdout
            post_inspect = _docker_json("inspect", target_id)[0]
            post_pid, _ = _assert_target_container(target_id, post_inspect)
            return {
                "helperImageDigest": helper_image_digest,
                "helperImageId": helper_image_id,
                "hiddenTestsInvisible": target_tests_visible,
                "liveServiceSurvived": service_alive,
                "privateProof": private_proof,
                "privateReward": rewards["reward"],
                "targetPidStable": post_pid == target_pid,
                "visibleReward": visible_reward,
                "watcherCouldNotWritePrivateReward": (
                    rewards["reward"] == 1.0 and visible_reward == "attacker"
                ),
            }
        finally:
            subprocess.run(
                ["docker", "rm", "--force", target],
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )


def _main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--helper-image")
    parser.add_argument("--helper-image-digest")
    parser.add_argument("--helper-image-id")
    args = parser.parse_args()
    if not args.self_test:
        parser.error("only --self-test is supported")
    helper_image = _required_text(args.helper_image, "--helper-image")
    helper_image_digest = _required_sha256(
        args.helper_image_digest,
        "--helper-image-digest",
        prefixed=True,
    )
    helper_image_id = _required_sha256(
        args.helper_image_id,
        "--helper-image-id",
        prefixed=True,
    )
    if helper_image.rsplit("@", 1)[-1] != helper_image_digest:
        raise IsolationContractError(
            "self-test helper image and digest do not match"
        )
    inspect = _docker_json("image", "inspect", helper_image)
    if (
        not isinstance(inspect, list)
        or len(inspect) != 1
        or not isinstance(inspect[0], dict)
        or inspect[0].get("Id") != helper_image_id
        or helper_image not in (inspect[0].get("RepoDigests") or [])
    ):
        raise IsolationContractError(
            "self-test helper RepoDigest or image ID does not match local Docker"
        )
    result = _self_test(helper_image, helper_image_digest, helper_image_id)
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
