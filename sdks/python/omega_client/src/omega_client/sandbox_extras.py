"""Extended Omega Sandbox primitives: Frontier Templates, Custom Image Registry,
Warm Pool Telemetry, Stateful Code Interpreter with rich artifacts, Background Daemons,
Outbound Credential-Injecting Auth Proxy, Git helpers, and LangChain DeepAgents
`SandboxBackendProtocol` adapter (`OmegaLangChainSandbox`).

Zero external dependencies: Python 3.10+ standard library only.
"""
from __future__ import annotations

import asyncio
import base64
import dataclasses
import hashlib
import json
import os
import re
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any, Literal, Optional, Union
from urllib.parse import quote, urlsplit

from .sandbox import (
    BuiltSandboxImage,
    FileEntry,
    PortInfo,
    Sandbox,
    SandboxError,
    SandboxImage,
    _SandboxHttp,
    _shq,
)

__all__ = [
    "FRONTIER_SANDBOX_TEMPLATES",
    "AuthProxyResponse",
    "AuthProxyRule",
    "CodeArtifact",
    "CodeResult",
    "FrontierSandboxTemplate",
    "GrepMatch",
    "ImageLayer",
    "ImageRecord",
    "OmegaLangChainSandbox",
    "ProcessInfo",
    "SandboxAuthProxy",
    "SandboxCodeInterpreter",
    "SandboxGit",
    "SandboxImageRegistry",
    "SandboxPorts",
    "SandboxProcesses",
    "WarmPoolBucket",
    "WarmPoolStatus",
    "get_frontier_template",
    "image_from_dockerfile",
]

_SAFE_BASE_REF = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$")


@dataclasses.dataclass(frozen=True)
class FrontierSandboxTemplate:
    id: str
    name: str
    description: str
    base_image: str
    packages: tuple[str, ...]
    exposed_ports: tuple[int, ...]
    recommended_size: str
    gpu_required: bool
    dockerfile: str
    content_digest: str
    gpu_profile: Optional[str] = None


def _digest(dockerfile: str) -> str:
    return f"sha256:{hashlib.sha256(dockerfile.encode('utf-8')).hexdigest()}"


def _make_template(
    *,
    id: str,
    name: str,
    description: str,
    base_image: str,
    packages: tuple[str, ...],
    exposed_ports: tuple[int, ...],
    recommended_size: str,
    gpu_required: bool,
    dockerfile: str,
    gpu_profile: Optional[str] = None,
) -> FrontierSandboxTemplate:
    return FrontierSandboxTemplate(
        id=id,
        name=name,
        description=description,
        base_image=base_image,
        packages=packages,
        exposed_ports=exposed_ports,
        recommended_size=recommended_size,
        gpu_required=gpu_required,
        gpu_profile=gpu_profile,
        dockerfile=dockerfile,
        content_digest=_digest(dockerfile),
    )


FRONTIER_SANDBOX_TEMPLATES: tuple[FrontierSandboxTemplate, ...] = (
    _make_template(
        id="python-ml",
        name="Python ML & Data Science",
        description="Python 3.12 with scientific stack, stateful kernel support, and fast wheel caches.",
        base_image="python:3.12-slim-bookworm",
        packages=("git", "curl", "build-essential", "numpy", "pandas", "scipy", "matplotlib", "scikit-learn", "httpx"),
        exposed_ports=(8000, 8888),
        recommended_size="medium",
        gpu_required=False,
        dockerfile="\n".join([
            "FROM python:3.12-slim-bookworm",
            "ENV DEBIAN_FRONTEND=noninteractive",
            "RUN apt-get update && apt-get install -y --no-install-recommends build-essential curl git && rm -rf /var/lib/apt/lists/*",
            "RUN python3 -m pip install --no-cache-dir httpx matplotlib numpy pandas scikit-learn scipy",
            'ENV PYTHONUNBUFFERED="1"',
            "WORKDIR /workspace",
            "EXPOSE 8000 8888",
        ]) + "\n",
    ),
    _make_template(
        id="node-fullstack",
        name="Node 22 Full-Stack & Preview",
        description="Node.js 22 with pnpm, TypeScript, Vite, and live HMR preview ports pre-exposed.",
        base_image="node:22-bookworm-slim",
        packages=("git", "curl", "ripgrep", "pnpm", "typescript", "tsx", "vite"),
        exposed_ports=(3000, 5173),
        recommended_size="small",
        gpu_required=False,
        dockerfile="\n".join([
            "FROM node:22-bookworm-slim",
            "ENV DEBIAN_FRONTEND=noninteractive",
            "RUN apt-get update && apt-get install -y --no-install-recommends curl git ripgrep && rm -rf /var/lib/apt/lists/*",
            "RUN npm install -g --no-audit --no-fund pnpm tsx typescript vite",
            "WORKDIR /workspace",
            "EXPOSE 3000 5173",
        ]) + "\n",
    ),
    _make_template(
        id="rust-systems",
        name="Rust Systems & Compilers",
        description="Rust 1.85 toolchain with OpenSSL headers, pkg-config, and fast cargo incremental builds.",
        base_image="rust:1.85-slim-bookworm",
        packages=("git", "curl", "pkg-config", "libssl-dev", "ripgrep"),
        exposed_ports=(8080,),
        recommended_size="large",
        gpu_required=False,
        dockerfile="\n".join([
            "FROM rust:1.85-slim-bookworm",
            "ENV DEBIAN_FRONTEND=noninteractive",
            "RUN apt-get update && apt-get install -y --no-install-recommends curl git libssl-dev pkg-config ripgrep && rm -rf /var/lib/apt/lists/*",
            'ENV CARGO_TERM_COLOR="always"',
            "WORKDIR /workspace",
            "EXPOSE 8080",
        ]) + "\n",
    ),
    _make_template(
        id="go-cloud",
        name="Go 1.24 Cloud & Microservices",
        description="Go 1.24 with race detector, make, git, and low-latency HTTP service tooling.",
        base_image="golang:1.24-bookworm",
        packages=("git", "curl", "ca-certificates", "make"),
        exposed_ports=(8080,),
        recommended_size="small",
        gpu_required=False,
        dockerfile="\n".join([
            "FROM golang:1.24-bookworm",
            "ENV DEBIAN_FRONTEND=noninteractive",
            "RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git make && rm -rf /var/lib/apt/lists/*",
            'ENV CGO_ENABLED="0"',
            "WORKDIR /workspace",
            "EXPOSE 8080",
        ]) + "\n",
    ),
    _make_template(
        id="browser-playwright",
        name="Browser & Playwright Automation",
        description="Headless Chromium/Playwright runtime for web agents, visual verification, and scraping.",
        base_image="mcr.microsoft.com/playwright:v1.52.0-noble",
        packages=("chromium", "playwright", "curl", "git", "python3"),
        exposed_ports=(3000, 9222),
        recommended_size="medium",
        gpu_required=False,
        dockerfile="\n".join([
            "FROM mcr.microsoft.com/playwright:v1.52.0-noble",
            "ENV DEBIAN_FRONTEND=noninteractive",
            "RUN apt-get update && apt-get install -y --no-install-recommends curl git python3 && rm -rf /var/lib/apt/lists/*",
            'ENV PLAYWRIGHT_BROWSERS_PATH="/ms-playwright"',
            "WORKDIR /workspace",
            "EXPOSE 3000 9222",
        ]) + "\n",
    ),
    _make_template(
        id="gpu-cuda",
        name="GPU CUDA 12.4 Inference & Training",
        description="CUDA 12.4 runtime with PyTorch, Triton, and vLLM support for T4/L4/A10G/L40S/A100/H100.",
        base_image="nvidia/cuda:12.4.1-runtime-ubuntu22.04",
        packages=("python3", "python3-pip", "git", "curl", "torch", "triton", "numpy"),
        exposed_ports=(8000, 8888),
        recommended_size="xl",
        gpu_required=True,
        gpu_profile="L4",
        dockerfile="\n".join([
            "FROM nvidia/cuda:12.4.1-runtime-ubuntu22.04",
            "ENV DEBIAN_FRONTEND=noninteractive",
            "RUN apt-get update && apt-get install -y --no-install-recommends curl git python3 python3-pip && rm -rf /var/lib/apt/lists/*",
            "RUN python3 -m pip install --no-cache-dir numpy torch triton",
            'ENV NVIDIA_VISIBLE_DEVICES="all"',
            "WORKDIR /workspace",
            "EXPOSE 8000 8888",
        ]) + "\n",
    ),
)


def get_frontier_template(template_id: str) -> FrontierSandboxTemplate:
    for tpl in FRONTIER_SANDBOX_TEMPLATES:
        if tpl.id == template_id:
            return tpl
    raise SandboxError(f"Unknown frontier template: {template_id}", code="validation")


def image_from_dockerfile(dockerfile_or_path: Union[str, os.PathLike[str]], *, is_file_path: bool = False) -> BuiltSandboxImage:
    """Parse a Dockerfile string or file path into a deterministic content-addressed BuiltSandboxImage."""
    if is_file_path or isinstance(dockerfile_or_path, os.PathLike):
        raw = Path(dockerfile_or_path).read_text(encoding="utf-8")
    else:
        raw = str(dockerfile_or_path)
    if not raw.strip() or "\0" in raw:
        raise SandboxError("Dockerfile content must be non-empty without NUL bytes.", code="validation")
    lines = [line.rstrip() for line in raw.replace("\r\n", "\n").split("\n")]
    base_image: Optional[str] = None
    exposed: set[int] = set()
    for line in lines:
        trimmed = line.strip()
        if not trimmed or trimmed.startswith("#"):
            continue
        m_from = re.match(r"^FROM\s+(?:--platform=\S+\s+)?(\S+)", trimmed, re.IGNORECASE)
        if m_from and base_image is None:
            candidate = m_from.group(1)
            if not _SAFE_BASE_REF.fullmatch(candidate):
                raise SandboxError(f"Invalid FROM base image reference: {candidate}", code="validation")
            base_image = candidate
            continue
        m_exp = re.match(r"^EXPOSE\s+(.+)$", trimmed, re.IGNORECASE)
        if m_exp:
            for tok in m_exp.group(1).split():
                try:
                    p = int(tok.split("/")[0])
                    if 1 <= p <= 65535:
                        exposed.add(p)
                except ValueError:
                    pass
    if base_image is None:
        raise SandboxError("Dockerfile must declare a valid FROM instruction.", code="validation")
    canonical = "\n".join(lines).rstrip() + "\n"
    return BuiltSandboxImage(
        base_image=base_image,
        dockerfile=canonical,
        content_digest=_digest(canonical),
        steps=(),
        exposed_ports=tuple(sorted(exposed)),
    )


@dataclasses.dataclass(frozen=True)
class CodeArtifact:
    mime_type: str
    data: str
    encoding: str = "utf8"
    title: Optional[str] = None


@dataclasses.dataclass(frozen=True)
class CodeResult:
    ok: bool
    stdout: str
    stderr: str
    result: Any = None
    artifacts: tuple[CodeArtifact, ...] = ()
    error: Optional[str] = None
    traceback: Optional[str] = None
    context_id: Optional[str] = None
    execution_count: Optional[int] = None


@dataclasses.dataclass(frozen=True)
class ProcessInfo:
    id: str
    command: str
    status: str
    exit_code: Optional[int] = None
    pid: Optional[int] = None
    started_at: Optional[str] = None
    ended_at: Optional[str] = None
    stdin_open: bool = False


@dataclasses.dataclass(frozen=True)
class AuthProxyRule:
    host_pattern: str
    secret_ref: str
    auth_scheme: Literal["bearer", "header", "aws_sigv4"] = "bearer"
    header_name: Optional[str] = None
    id: Optional[str] = None
    allowed_methods: tuple[str, ...] = ()
    path_prefixes: tuple[str, ...] = ()
    aws_region: Optional[str] = None
    aws_service: Optional[str] = None

    def to_wire(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "hostPattern": self.host_pattern,
            "authScheme": self.auth_scheme,
            "secretRef": self.secret_ref,
        }
        if self.id is not None:
            out["id"] = self.id
        if self.header_name is not None:
            out["headerName"] = self.header_name
        if self.allowed_methods:
            out["allowedMethods"] = list(self.allowed_methods)
        if self.path_prefixes:
            out["pathPrefixes"] = list(self.path_prefixes)
        if self.aws_region is not None:
            out["awsRegion"] = self.aws_region
        if self.aws_service is not None:
            out["awsService"] = self.aws_service
        return out


@dataclasses.dataclass(frozen=True)
class AuthProxyResponse:
    status: int
    headers: dict[str, str]
    body: str
    host: str
    injected_rule_id: Optional[str] = None


@dataclasses.dataclass(frozen=True)
class GrepMatch:
    path: str
    line: int
    text: str


@dataclasses.dataclass(frozen=True)
class ImageLayer:
    index: int
    instruction: str
    digest: str
    cached: bool
    duration_ms: Optional[int] = None
    size_bytes: Optional[int] = None


@dataclasses.dataclass(frozen=True)
class ImageRecord:
    id: str
    name: str
    tag: str
    base_image: str
    content_digest: str
    dockerfile: str
    status: str
    source: str
    description: Optional[str] = None
    exposed_ports: tuple[int, ...] = ()
    gpu_required: bool = False
    warm_pool_target: int = 0
    warm_pool_ready: int = 0
    build_logs: tuple[str, ...] = ()
    created_at: Optional[str] = None


@dataclasses.dataclass(frozen=True)
class WarmPoolBucket:
    image_or_template: str
    target: int
    ready: int
    claims: int
    misses: int
    p50_claim_ms: Optional[float] = None
    p95_claim_ms: Optional[float] = None


@dataclasses.dataclass(frozen=True)
class WarmPoolStatus:
    total_ready: int
    total_target: int
    hit_rate: float
    p50_claim_ms: float
    p95_claim_ms: float
    buckets: tuple[WarmPoolBucket, ...]
    updated_at: Optional[str] = None


def _parse_image_record(raw: Mapping[str, Any]) -> ImageRecord:
    rec = raw.get("image") if isinstance(raw.get("image"), Mapping) else raw
    return ImageRecord(
        id=str(rec.get("id") or ""),
        name=str(rec.get("name") or ""),
        tag=str(rec.get("tag") or "latest"),
        base_image=str(rec.get("baseImage") or rec.get("base_image") or ""),
        content_digest=str(rec.get("contentDigest") or rec.get("content_digest") or ""),
        dockerfile=str(rec.get("dockerfile") or ""),
        status=str(rec.get("status") or "ready"),
        source=str(rec.get("source") or "custom"),
        description=rec.get("description"),
        exposed_ports=tuple(int(p) for p in (rec.get("exposedPorts") or ())),
        gpu_required=bool(rec.get("gpuRequired")),
        warm_pool_target=int(rec.get("warmPoolTarget") or 0),
        warm_pool_ready=int(rec.get("warmPoolReady") or 0),
        build_logs=tuple(str(l) for l in (rec.get("buildLogs") or ())),
        created_at=rec.get("createdAt"),
    )


def _parse_warm_bucket(raw: Mapping[str, Any]) -> WarmPoolBucket:
    b = raw.get("bucket") if isinstance(raw.get("bucket"), Mapping) else raw
    return WarmPoolBucket(
        image_or_template=str(b.get("imageOrTemplate") or b.get("template") or ""),
        target=int(b.get("target") or 0),
        ready=int(b.get("ready") or 0),
        claims=int(b.get("claims") or 0),
        misses=int(b.get("misses") or 0),
        p50_claim_ms=b.get("p50ClaimMs"),
        p95_claim_ms=b.get("p95ClaimMs"),
    )


class SandboxImageRegistry:
    """Custom Image & Warm-Pool Registry client (beats Modal Image + E2B Templates)."""

    def __init__(
        self,
        *,
        base_url: Optional[str] = None,
        token: Optional[str] = None,
        api_key: Optional[str] = None,
        fi_api_key: Optional[str] = None,
        fi_secret_key: Optional[str] = None,
        workspace_id: Optional[str] = None,
        org_id: Optional[str] = None,
        headers: Optional[Mapping[str, str]] = None,
        timeout: float = 120.0,
    ) -> None:
        self._http = _SandboxHttp(
            base_url=base_url,
            token=token,
            api_key=api_key,
            fi_api_key=fi_api_key,
            fi_secret_key=fi_secret_key,
            workspace_id=workspace_id,
            org_id=org_id,
            headers=headers,
            timeout=timeout,
        )

    @staticmethod
    def frontier_templates() -> tuple[FrontierSandboxTemplate, ...]:
        return FRONTIER_SANDBOX_TEMPLATES

    def build(
        self,
        image: Union[SandboxImage, BuiltSandboxImage, str],
        *,
        name: str,
        tag: str = "latest",
        warm_pool_target: Optional[int] = None,
        gpu_required: Optional[bool] = None,
        on_log: Optional[Callable[[str], None]] = None,
    ) -> ImageRecord:
        if isinstance(image, SandboxImage):
            built = image.build()
        elif isinstance(image, BuiltSandboxImage):
            built = image
        else:
            built = image_from_dockerfile(image)
        payload: dict[str, Any] = {
            "name": name,
            "tag": tag,
            "dockerfile": built.dockerfile,
            "baseImage": built.base_image,
            "exposedPorts": list(built.exposed_ports),
        }
        if warm_pool_target is not None:
            payload["warmPoolTarget"] = int(warm_pool_target)
        if gpu_required is not None:
            payload["gpuRequired"] = bool(gpu_required)
        if on_log is not None:
            resp = self._http.open_raw(
                "POST",
                "/workspace/sandboxes/images/build",
                body=json.dumps(payload).encode("utf-8"),
                extra_headers={"Content-Type": "application/json", "Accept": "text/event-stream, application/json"},
            )
            try:
                ct = (resp.headers.get("Content-Type") or "").lower()
                if "text/event-stream" in ct:
                    event_name = "message"
                    data_lines: list[str] = []
                    final_rec: Optional[ImageRecord] = None

                    def flush() -> None:
                        nonlocal event_name, final_rec
                        if not data_lines:
                            event_name = "message"
                            return
                        raw_str = "\n".join(data_lines)
                        data_lines.clear()
                        ev = event_name
                        event_name = "message"
                        try:
                            parsed = json.loads(raw_str)
                        except ValueError:
                            if ev == "log":
                                on_log(raw_str)
                            return
                        if ev == "log":
                            line = parsed.get("line") or parsed.get("message")
                            if isinstance(line, str):
                                on_log(line)
                        elif ev in ("done", "image") and isinstance(parsed, Mapping):
                            final_rec = _parse_image_record(parsed)

                    for raw_line in resp:
                        line = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
                        if not line:
                            flush()
                        elif line.startswith("event:"):
                            event_name = line[6:].strip()
                        elif line.startswith("data:"):
                            data_lines.append(line[5:].lstrip(" "))
                    flush()
                    if final_rec is not None:
                        return final_rec
                    raise SandboxError("Image build stream ended without an image record.", code="api_error")
                body = json.loads(resp.read().decode("utf-8") or "{}")
                rec = _parse_image_record(body)
                for log_line in rec.build_logs:
                    on_log(log_line)
                return rec
            finally:
                resp.close()
        raw = self._http.json_request("POST", "/workspace/sandboxes/images/build", payload=payload)
        return _parse_image_record(raw)

    def list(self) -> list[ImageRecord]:
        raw = self._http.json_request("GET", "/workspace/sandboxes/images")
        items = raw.get("images")
        return [_parse_image_record(item) for item in items if isinstance(item, Mapping)] if isinstance(items, list) else []

    def get(self, image_id: str) -> ImageRecord:
        raw = self._http.json_request("GET", f"/workspace/sandboxes/images/{quote(image_id, safe='')}")
        return _parse_image_record(raw)

    def tag(self, image_id: str, tag: str) -> ImageRecord:
        raw = self._http.json_request("POST", f"/workspace/sandboxes/images/{quote(image_id, safe='')}/tag", payload={"tag": tag})
        return _parse_image_record(raw)

    def warm(self, image_id: str, target_count: int) -> WarmPoolBucket:
        raw = self._http.json_request(
            "POST",
            f"/workspace/sandboxes/images/{quote(image_id, safe='')}/warm",
            payload={"target": int(target_count)},
        )
        return _parse_warm_bucket(raw)

    def delete(self, image_id: str) -> bool:
        self._http.json_request("DELETE", f"/workspace/sandboxes/images/{quote(image_id, safe='')}")
        return True

    def warm_pool_status(self) -> WarmPoolStatus:
        raw = self._http.json_request("GET", "/workspace/sandboxes/warm-pool")
        wp = raw.get("warmPool") if isinstance(raw.get("warmPool"), Mapping) else raw
        buckets = tuple(_parse_warm_bucket(b) for b in (wp.get("buckets") or ()) if isinstance(b, Mapping))
        return WarmPoolStatus(
            total_ready=int(wp.get("totalReady") or 0),
            total_target=int(wp.get("totalTarget") or 0),
            hit_rate=float(wp.get("hitRate") or 0.0),
            p50_claim_ms=float(wp.get("p50ClaimMs") or 0.0),
            p95_claim_ms=float(wp.get("p95ClaimMs") or 0.0),
            buckets=buckets,
            updated_at=wp.get("updatedAt"),
        )


class SandboxCodeInterpreter:
    """Stateful Code Interpreter (`sandbox.code.run(...)`) with persistent kernels & rich artifacts."""

    def __init__(self, sandbox: Sandbox) -> None:
        self._sandbox = sandbox

    def run(
        self,
        code: str,
        *,
        language: str = "python",
        context_id: Optional[str] = None,
        timeout_seconds: Optional[int] = None,
    ) -> CodeResult:
        payload: dict[str, Any] = {"code": code, "language": language}
        if context_id is not None:
            payload["contextId"] = context_id
        if timeout_seconds is not None:
            payload["timeoutSeconds"] = int(timeout_seconds)
        resp = self._sandbox._http.open_raw(
            "POST",
            f"/workspace/sandboxes/{quote(self._sandbox.id, safe='')}/code",
            body=json.dumps(payload).encode("utf-8"),
            extra_headers={"Content-Type": "application/json", "Accept": "text/event-stream, application/json"},
        )
        try:
            ct = (resp.headers.get("Content-Type") or "").lower()
            if "text/event-stream" in ct:
                event_name = "message"
                data_lines: list[str] = []
                stdout_parts: list[str] = []
                stderr_parts: list[str] = []
                artifacts: list[CodeArtifact] = []
                result_val: Any = None
                err_text: Optional[str] = None
                tb_text: Optional[str] = None
                ctx_id: Optional[str] = None
                exec_count: Optional[int] = None

                def flush() -> None:
                    nonlocal event_name, result_val, err_text, tb_text, ctx_id, exec_count
                    if not data_lines:
                        event_name = "message"
                        return
                    raw_str = "\n".join(data_lines)
                    data_lines.clear()
                    ev = event_name
                    event_name = "message"
                    try:
                        parsed = json.loads(raw_str)
                    except ValueError:
                        parsed = None
                    if ev == "started" and isinstance(parsed, Mapping):
                        ctx_id = parsed.get("contextId") or ctx_id
                        if isinstance(parsed.get("executionCount"), int):
                            exec_count = parsed["executionCount"]
                    elif ev == "stdout":
                        stdout_parts.append(str(parsed.get("data")) if isinstance(parsed, Mapping) and "data" in parsed else raw_str)
                    elif ev == "stderr":
                        stderr_parts.append(str(parsed.get("data")) if isinstance(parsed, Mapping) and "data" in parsed else raw_str)
                    elif ev == "artifact" and isinstance(parsed, Mapping) and "mimeType" in parsed and "data" in parsed:
                        artifacts.append(
                            CodeArtifact(
                                mime_type=str(parsed["mimeType"]),
                                data=str(parsed["data"]),
                                encoding=str(parsed.get("encoding") or "utf8"),
                                title=parsed.get("title"),
                            )
                        )
                    elif ev == "result":
                        result_val = parsed
                    elif ev == "error" and isinstance(parsed, Mapping):
                        err_text = str(parsed.get("value") or parsed.get("message") or parsed.get("name") or raw_str)
                        tb_text = parsed.get("traceback")

                for raw_line in resp:
                    line = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
                    if not line:
                        flush()
                    elif line.startswith("event:"):
                        event_name = line[6:].strip()
                    elif line.startswith("data:"):
                        data_lines.append(line[5:].lstrip(" "))
                flush()
                return CodeResult(
                    ok=err_text is None,
                    stdout="".join(stdout_parts),
                    stderr="".join(stderr_parts),
                    result=result_val,
                    artifacts=tuple(artifacts),
                    error=err_text,
                    traceback=tb_text,
                    context_id=ctx_id,
                    execution_count=exec_count,
                )
            body = json.loads(resp.read().decode("utf-8") or "{}")
            rec = body.get("execution") if isinstance(body.get("execution"), Mapping) else body
            arts = tuple(
                CodeArtifact(
                    mime_type=str(a["mimeType"]),
                    data=str(a["data"]),
                    encoding=str(a.get("encoding") or "utf8"),
                    title=a.get("title"),
                )
                for a in (rec.get("artifacts") or ())
                if isinstance(a, Mapping) and "mimeType" in a and "data" in a
            )
            return CodeResult(
                ok=rec.get("ok") is not False and rec.get("error") is None,
                stdout=str(rec.get("stdout") or ""),
                stderr=str(rec.get("stderr") or ""),
                result=rec.get("result"),
                artifacts=arts,
                error=rec.get("error"),
                traceback=rec.get("traceback"),
                context_id=rec.get("contextId"),
                execution_count=rec.get("executionCount"),
            )
        finally:
            resp.close()


class SandboxProcesses:
    """Detached background daemon/process control (`sandbox.processes.*`)."""

    def __init__(self, sandbox: Sandbox) -> None:
        self._sandbox = sandbox

    def start(
        self,
        command: str,
        *,
        cwd: Optional[str] = None,
        env: Optional[Mapping[str, str]] = None,
        stdin_open: bool = False,
    ) -> ProcessInfo:
        payload: dict[str, Any] = {"command": command, "detached": True, "stdinOpen": bool(stdin_open)}
        if cwd is not None:
            payload["cwd"] = cwd
        if env:
            payload["env"] = {str(k): str(v) for k, v in env.items()}
        raw = self._sandbox._http.json_request("POST", f"/workspace/sandboxes/{quote(self._sandbox.id, safe='')}/exec", payload=payload)
        proc = raw.get("process") if isinstance(raw.get("process"), Mapping) else raw
        pid = str(proc.get("id") or raw.get("execId") or "")
        return ProcessInfo(
            id=pid,
            command=str(proc.get("command") or command),
            status=str(proc.get("status") or "running"),
            exit_code=proc.get("exitCode"),
            pid=proc.get("pid"),
            started_at=proc.get("startedAt"),
            stdin_open=bool(proc.get("stdinOpen")),
        )

    def list(self) -> list[ProcessInfo]:
        raw = self._sandbox._http.json_request("GET", f"/workspace/sandboxes/{quote(self._sandbox.id, safe='')}/exec")
        items = raw.get("processes") or raw.get("executions") or []
        return [
            ProcessInfo(
                id=str(p["id"]),
                command=str(p.get("command") or ""),
                status=str(p.get("status") or "running"),
                exit_code=p.get("exitCode"),
                pid=p.get("pid"),
                started_at=p.get("startedAt"),
                ended_at=p.get("endedAt"),
                stdin_open=bool(p.get("stdinOpen")),
            )
            for p in items
            if isinstance(p, Mapping) and "id" in p
        ]

    def logs(self, process_id: str, *, tail: Optional[int] = None) -> str:
        suffix = f"?tail={int(tail)}" if tail is not None else ""
        raw, _ = self._sandbox._http.bytes_request(
            "GET", f"/workspace/sandboxes/{quote(self._sandbox.id, safe='')}/exec/{quote(process_id, safe='')}/logs{suffix}"
        )
        text = raw.decode("utf-8", errors="replace")
        try:
            parsed = json.loads(text)
            if isinstance(parsed, Mapping) and isinstance(parsed.get("logs"), str):
                return parsed["logs"]
        except ValueError:
            pass
        return text

    def write_stdin(self, process_id: str, data: str, *, close: bool = False) -> None:
        payload: dict[str, Any] = {"data": data}
        if close:
            payload["eof"] = True
        self._sandbox._http.json_request(
            "POST",
            f"/workspace/sandboxes/{quote(self._sandbox.id, safe='')}/exec/{quote(process_id, safe='')}/stdin",
            payload=payload,
        )

    def stop(self, process_id: str, *, signal: str = "SIGTERM") -> None:
        self._sandbox._http.json_request(
            "POST",
            f"/workspace/sandboxes/{quote(self._sandbox.id, safe='')}/exec/{quote(process_id, safe='')}/signal",
            payload={"signal": signal},
        )


class SandboxPorts:
    """Bolt-grade live HTTPS port previews & service exposure (`sandbox.ports_api.*` / `expose_port`)."""

    def __init__(self, sandbox: Sandbox) -> None:
        self._sandbox = sandbox

    def list(self) -> list[PortInfo]:
        return self._sandbox.ports()

    def expose(self, port: int, *, name: Optional[str] = None, protocol: str = "http", hmr: bool = True) -> dict[str, Any]:
        svc_name = name or f"port-{port}"
        try:
            created = self._sandbox._http.json_request(
                "POST",
                f"/workspace/sandboxes/{quote(self._sandbox.id, safe='')}/services",
                payload={"name": svc_name, "port": int(port), "protocol": protocol, "hmr": bool(hmr)},
            )
            svc = created.get("service") if isinstance(created.get("service"), Mapping) else created
            if isinstance(svc, Mapping) and isinstance(svc.get("previewUrl"), str):
                return {"url": svc["previewUrl"], "port": int(port), "serviceId": svc.get("id", svc_name), "hmr": bool(hmr)}
            target = str(svc.get("id") or svc_name) if isinstance(svc, Mapping) else str(port)
        except SandboxError:
            target = str(port)
        return self._sandbox.preview_url(target)

    def preview_url(self, port_or_service_id: Union[int, str]) -> dict[str, Any]:
        return self._sandbox.preview_url(port_or_service_id)


class SandboxAuthProxy:
    """Outbound credential-injecting Auth Proxy (secrets never enter the sandbox container)."""

    def __init__(self, sandbox: Sandbox) -> None:
        self._sandbox = sandbox

    def get_rules(self) -> list[AuthProxyRule]:
        raw = self._sandbox._http.json_request("GET", f"/workspace/sandboxes/{quote(self._sandbox.id, safe='')}/auth-proxy")
        rules = raw.get("rules") if isinstance(raw.get("rules"), list) else []
        out: list[AuthProxyRule] = []
        for r in rules:
            if not isinstance(r, Mapping):
                continue
            out.append(
                AuthProxyRule(
                    id=r.get("id"),
                    host_pattern=str(r.get("hostPattern") or ""),
                    auth_scheme=r.get("authScheme") or "bearer",
                    header_name=r.get("headerName"),
                    secret_ref=str(r.get("secretRef") or ""),
                    allowed_methods=tuple(r.get("allowedMethods") or ()),
                    path_prefixes=tuple(r.get("pathPrefixes") or ()),
                    aws_region=r.get("awsRegion"),
                    aws_service=r.get("awsService"),
                )
            )
        return out

    def set_rules(self, rules: Sequence[Union[AuthProxyRule, Mapping[str, Any]]]) -> list[AuthProxyRule]:
        wire = [r.to_wire() if isinstance(r, AuthProxyRule) else dict(r) for r in rules]
        self._sandbox._http.json_request(
            "PUT",
            f"/workspace/sandboxes/{quote(self._sandbox.id, safe='')}/auth-proxy",
            payload={"rules": wire},
        )
        return self.get_rules()

    def request(
        self,
        url: str,
        *,
        method: str = "GET",
        headers: Optional[Mapping[str, str]] = None,
        body: Optional[str] = None,
    ) -> AuthProxyResponse:
        payload: dict[str, Any] = {"url": url, "method": method}
        if headers:
            payload["headers"] = {str(k): str(v) for k, v in headers.items()}
        if body is not None:
            payload["body"] = body
        raw = self._sandbox._http.json_request(
            "POST",
            f"/workspace/sandboxes/{quote(self._sandbox.id, safe='')}/auth-proxy/forward",
            payload=payload,
        )
        rec = raw.get("response") if isinstance(raw.get("response"), Mapping) else raw
        hdrs = rec.get("headers") if isinstance(rec.get("headers"), Mapping) else {}
        return AuthProxyResponse(
            status=int(rec.get("status") or 200),
            headers={str(k): str(v) for k, v in hdrs.items()},
            body=str(rec.get("body") or ""),
            host=str(rec.get("host") or (urlsplit(url).hostname or "")),
            injected_rule_id=rec.get("injectedRuleId"),
        )


class SandboxGit:
    """Git workspace utilities inside a sandbox (`sandbox.git.*`)."""

    def __init__(self, sandbox: Sandbox) -> None:
        self._sandbox = sandbox

    def clone(self, repo_url: str, dest_dir: str = "/workspace/repo", *, branch: Optional[str] = None, depth: Optional[int] = None) -> Any:
        parts = ["git", "clone"]
        if branch:
            parts.extend(["--branch", branch])
        if depth is not None and depth > 0:
            parts.extend(["--depth", str(int(depth))])
        parts.extend(["--", repo_url, dest_dir])
        return self._sandbox.exec(" ".join(_shq(p) for p in parts))

    def status(self, cwd: str = "/workspace") -> str:
        return self._sandbox.exec("git status --short", cwd=cwd).stdout

    def branch(self, name: Optional[str] = None, cwd: str = "/workspace") -> str:
        if name is None:
            return self._sandbox.exec("git branch --show-current", cwd=cwd).stdout.strip()
        return self._sandbox.exec(f"git checkout -B {_shq(name)}", cwd=cwd).stdout

    def diff(self, cwd: str = "/workspace") -> str:
        return self._sandbox.exec("git diff", cwd=cwd).stdout


class OmegaLangChainSandbox:
    """Zero-friction LangChain DeepAgents `SandboxBackendProtocol` adapter for Omega Sandboxes.

    Implements every method of LangChain DeepAgents `SandboxBackendProtocol`:
    `id`, `execute`, `aexecute`, `ls_info`, `read`, `write`, `edit`,
    `glob_info`, `grep_raw`, `upload_files`, `download_files`.
    """

    def __init__(self, sandbox: Sandbox) -> None:
        self._sandbox = sandbox
        self.id = sandbox.id

    def execute(self, command: str, *, timeout: Optional[int] = None, cwd: Optional[str] = None) -> dict[str, Any]:
        kwargs: dict[str, Any] = {}
        if timeout is not None:
            kwargs["timeout_seconds"] = int(timeout)
        if cwd is not None:
            kwargs["cwd"] = cwd
        res = self._sandbox.exec(command, **kwargs)
        return {"output": res.stdout + res.stderr, "exit_code": res.exit_code, "truncated": False}

    async def aexecute(self, command: str, *, timeout: Optional[int] = None, cwd: Optional[str] = None) -> dict[str, Any]:
        return await asyncio.to_thread(self.execute, command, timeout=timeout, cwd=cwd)

    def ls_info(self, path: str = "") -> list[dict[str, Any]]:
        entries = self._sandbox.files.ls(path)
        return [
            {
                "path": e.path or e.name,
                "is_dir": e.is_dir,
                "size": e.size,
                **({"mtime_ms": e.mtime_ms} if e.mtime_ms is not None else {}),
            }
            for e in entries
        ]

    def read(self, file_path: str, offset: int = 0, limit: int = 2000) -> str:
        text = str(self._sandbox.files.read(file_path))
        lines = text.splitlines()
        start = max(0, int(offset))
        end = start + max(1, int(limit))
        return "\n".join(f"{idx:>6}\t{line}" for idx, line in enumerate(lines[start:end], start=start + 1))

    def write(self, file_path: str, content: str) -> dict[str, Any]:
        try:
            self._sandbox.files.write(file_path, content)
            return {"path": file_path, "error": None}
        except Exception as exc:
            return {"path": file_path, "error": str(exc)}

    def edit(self, file_path: str, old_string: str, new_string: str, replace_all: bool = False) -> dict[str, Any]:
        try:
            occurrences = self._sandbox.files.edit(file_path, old_string, new_string, replace_all=replace_all)
            return {"path": file_path, "occurrences": occurrences, "error": None}
        except Exception as exc:
            return {"path": file_path, "error": str(exc)}

    def glob_info(self, pattern: str, path: str = "/workspace") -> list[dict[str, Any]]:
        return [
            {"path": e.path or e.name, "is_dir": e.is_dir, "size": e.size}
            for e in self._sandbox.files.glob(pattern, path)
        ]

    def grep_raw(self, pattern: str, path: Optional[str] = None, glob: Optional[str] = None) -> list[dict[str, Any]]:
        matches = self._sandbox.files.grep(pattern, path=path or "/workspace", glob=glob or "*")
        return [{"path": m.path, "line": m.line, "text": m.text} for m in matches]

    def upload_files(self, files: Sequence[tuple[str, Union[bytes, str]]]) -> list[dict[str, Any]]:
        return self._sandbox.files.upload_files(files)

    def download_files(self, paths: Sequence[str]) -> list[dict[str, Any]]:
        return self._sandbox.files.download_files(paths)
