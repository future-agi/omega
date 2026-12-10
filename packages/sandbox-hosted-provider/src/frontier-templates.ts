/**
 * @module frontier-templates
 *
 * Curated frontier sandbox templates (`python-ml`, `node-fullstack`, `rust-systems`,
 * `go-cloud`, `browser-playwright`, `gpu-cuda`) with deterministic OCI content digests,
 * plus safe Dockerfile parsing for `SandboxImageBuilder.fromDockerfile(...)`.
 */
import { createHash } from "node:crypto";
import { HostedSandboxError } from "./errors.js";

export type FrontierTemplateId =
  | "python-ml"
  | "node-fullstack"
  | "rust-systems"
  | "go-cloud"
  | "browser-playwright"
  | "gpu-cuda";

export interface FrontierSandboxTemplate {
  readonly id: FrontierTemplateId;
  readonly name: string;
  readonly description: string;
  readonly baseImage: string;
  readonly packages: readonly string[];
  readonly exposedPorts: readonly number[];
  readonly recommendedSize: "small" | "medium" | "large" | "xl";
  readonly gpuRequired: boolean;
  readonly gpuProfile?: "T4" | "L4" | "A10G" | "L40S" | "A100" | "H100";
  readonly dockerfile: string;
  readonly contentDigest: string;
}

function digestOf(dockerfile: string): string {
  return `sha256:${createHash("sha256").update(dockerfile, "utf8").digest("hex")}`;
}

function defineTemplate(
  spec: Omit<FrontierSandboxTemplate, "contentDigest">
): FrontierSandboxTemplate {
  return Object.freeze({
    ...spec,
    packages: Object.freeze([...spec.packages]),
    exposedPorts: Object.freeze([...spec.exposedPorts]),
    contentDigest: digestOf(spec.dockerfile)
  });
}

export const FRONTIER_SANDBOX_TEMPLATES: readonly FrontierSandboxTemplate[] = Object.freeze([
  defineTemplate({
    id: "python-ml",
    name: "Python ML & Data Science",
    description: "Python 3.12 with scientific stack, stateful kernel support, and fast wheel caches.",
    baseImage: "python:3.12-slim-bookworm",
    packages: ["git", "curl", "build-essential", "numpy", "pandas", "scipy", "matplotlib", "scikit-learn", "httpx"],
    exposedPorts: [8000, 8888],
    recommendedSize: "medium",
    gpuRequired: false,
    dockerfile: [
      "FROM python:3.12-slim-bookworm",
      "ENV DEBIAN_FRONTEND=noninteractive",
      "RUN apt-get update && apt-get install -y --no-install-recommends build-essential curl git && rm -rf /var/lib/apt/lists/*",
      "RUN python3 -m pip install --no-cache-dir httpx matplotlib numpy pandas scikit-learn scipy",
      "ENV PYTHONUNBUFFERED=\"1\"",
      "WORKDIR /workspace",
      "EXPOSE 8000 8888"
    ].join("\n") + "\n"
  }),
  defineTemplate({
    id: "node-fullstack",
    name: "Node 22 Full-Stack & Preview",
    description: "Node.js 22 with pnpm, TypeScript, Vite, and live HMR preview ports pre-exposed.",
    baseImage: "node:22-bookworm-slim",
    packages: ["git", "curl", "ripgrep", "pnpm", "typescript", "tsx", "vite"],
    exposedPorts: [3000, 5173],
    recommendedSize: "small",
    gpuRequired: false,
    dockerfile: [
      "FROM node:22-bookworm-slim",
      "ENV DEBIAN_FRONTEND=noninteractive",
      "RUN apt-get update && apt-get install -y --no-install-recommends curl git ripgrep && rm -rf /var/lib/apt/lists/*",
      "RUN npm install -g --no-audit --no-fund pnpm tsx typescript vite",
      "WORKDIR /workspace",
      "EXPOSE 3000 5173"
    ].join("\n") + "\n"
  }),
  defineTemplate({
    id: "rust-systems",
    name: "Rust Systems & Compilers",
    description: "Rust 1.85 toolchain with OpenSSL headers, pkg-config, and fast cargo incremental builds.",
    baseImage: "rust:1.85-slim-bookworm",
    packages: ["git", "curl", "pkg-config", "libssl-dev", "ripgrep"],
    exposedPorts: [8080],
    recommendedSize: "large",
    gpuRequired: false,
    dockerfile: [
      "FROM rust:1.85-slim-bookworm",
      "ENV DEBIAN_FRONTEND=noninteractive",
      "RUN apt-get update && apt-get install -y --no-install-recommends curl git libssl-dev pkg-config ripgrep && rm -rf /var/lib/apt/lists/*",
      "ENV CARGO_TERM_COLOR=\"always\"",
      "WORKDIR /workspace",
      "EXPOSE 8080"
    ].join("\n") + "\n"
  }),
  defineTemplate({
    id: "go-cloud",
    name: "Go 1.24 Cloud & Microservices",
    description: "Go 1.24 with race detector, make, git, and low-latency HTTP service tooling.",
    baseImage: "golang:1.24-bookworm",
    packages: ["git", "curl", "ca-certificates", "make"],
    exposedPorts: [8080],
    recommendedSize: "small",
    gpuRequired: false,
    dockerfile: [
      "FROM golang:1.24-bookworm",
      "ENV DEBIAN_FRONTEND=noninteractive",
      "RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git make && rm -rf /var/lib/apt/lists/*",
      "ENV CGO_ENABLED=\"0\"",
      "WORKDIR /workspace",
      "EXPOSE 8080"
    ].join("\n") + "\n"
  }),
  defineTemplate({
    id: "browser-playwright",
    name: "Browser & Playwright Automation",
    description: "Headless Chromium/Playwright runtime for web agents, visual verification, and scraping.",
    baseImage: "mcr.microsoft.com/playwright:v1.52.0-noble",
    packages: ["chromium", "playwright", "curl", "git", "python3"],
    exposedPorts: [3000, 9222],
    recommendedSize: "medium",
    gpuRequired: false,
    dockerfile: [
      "FROM mcr.microsoft.com/playwright:v1.52.0-noble",
      "ENV DEBIAN_FRONTEND=noninteractive",
      "RUN apt-get update && apt-get install -y --no-install-recommends curl git python3 && rm -rf /var/lib/apt/lists/*",
      "ENV PLAYWRIGHT_BROWSERS_PATH=\"/ms-playwright\"",
      "WORKDIR /workspace",
      "EXPOSE 3000 9222"
    ].join("\n") + "\n"
  }),
  defineTemplate({
    id: "gpu-cuda",
    name: "GPU CUDA 12.4 Inference & Training",
    description: "CUDA 12.4 runtime with PyTorch, Triton, and vLLM support for T4/L4/A10G/L40S/A100/H100.",
    baseImage: "nvidia/cuda:12.4.1-runtime-ubuntu22.04",
    packages: ["python3", "python3-pip", "git", "curl", "torch", "triton", "numpy"],
    exposedPorts: [8000, 8888],
    recommendedSize: "xl",
    gpuRequired: true,
    gpuProfile: "L4",
    dockerfile: [
      "FROM nvidia/cuda:12.4.1-runtime-ubuntu22.04",
      "ENV DEBIAN_FRONTEND=noninteractive",
      "RUN apt-get update && apt-get install -y --no-install-recommends curl git python3 python3-pip && rm -rf /var/lib/apt/lists/*",
      "RUN python3 -m pip install --no-cache-dir numpy torch triton",
      "ENV NVIDIA_VISIBLE_DEVICES=\"all\"",
      "WORKDIR /workspace",
      "EXPOSE 8000 8888"
    ].join("\n") + "\n"
  })
]);

export function getFrontierTemplate(id: FrontierTemplateId): FrontierSandboxTemplate {
  const found = FRONTIER_SANDBOX_TEMPLATES.find((tpl) => tpl.id === id);
  if (found === undefined) {
    throw new HostedSandboxError("invalid_command", "bad_request", "image-builder", `Unknown frontier template: ${String(id)}.`);
  }
  return found;
}

export interface ParsedDockerfileSpec {
  readonly baseImage: string;
  readonly dockerfile: string;
  readonly contentDigest: string;
  readonly exposedPorts: readonly number[];
  readonly instructions: readonly string[];
}

function isSafeBaseImageRef(value: string): boolean {
  if (value.length === 0 || value.length > 256) return false;
  const first = value.charCodeAt(0);
  const firstOk =
    (first >= 48 && first <= 57) ||
    (first >= 65 && first <= 90) ||
    (first >= 97 && first <= 122);
  if (!firstOk) return false;
  for (let i = 1; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    const ok =
      (c >= 48 && c <= 57) ||
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      c === 46 || c === 95 || c === 47 || c === 58 || c === 64 || c === 45;
    if (!ok) return false;
  }
  return true;
}

/** Join backslash-continued Dockerfile lines into logical instructions for security validation. */
function collectLogicalInstructions(lines: readonly string[]): string[] {
  const instructions: string[] = [];
  let current = "";
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      if (current.length > 0 && !current.endsWith("\\")) {
        instructions.push(current);
        current = "";
      }
      continue;
    }
    if (current.length > 0) {
      current = `${current} ${trimmed}`;
    } else {
      current = trimmed;
    }
    if (current.endsWith("\\")) {
      current = current.slice(0, -1).trimEnd();
    } else {
      instructions.push(current);
      current = "";
    }
  }
  if (current.length > 0) instructions.push(current);
  return instructions;
}

const UNSAFE_RUN_DIRECTIVE_RE =
  /^RUN\s+(?:.*\s)?(?:--mount=[^\s]*type=(?:secret|ssh)\b|--network=host\b|--security=insecure\b)/i;
const UNSAFE_ADD_URL_RE = /^ADD\s+(?:--\S+\s+)*(?:https?|ftp|git):\/\//i;
const SAFE_PLATFORM_RE = /^[A-Za-z0-9._/-]+$/;

/** Validate and normalize a raw Dockerfile string into a canonical content-addressed image spec. */
export function parseDockerfileSpec(rawDockerfile: string): ParsedDockerfileSpec {
  if (typeof rawDockerfile !== "string" || rawDockerfile.trim().length === 0) {
    throw new HostedSandboxError("invalid_command", "bad_request", "image-builder", "Dockerfile content must be non-empty.");
  }
  if (rawDockerfile.includes("\0")) {
    throw new HostedSandboxError("invalid_command", "bad_request", "image-builder", "Dockerfile content must not contain NUL bytes.");
  }
  const normalizedLines = rawDockerfile.replace(/\r\n/g, "\n").split("\n").map((line) => line.trimEnd());
  const nonEmpty = normalizedLines.filter((line) => {
    const trimmed = line.trim();
    return trimmed.length > 0 && !trimmed.startsWith("#");
  });
  const logical = collectLogicalInstructions(normalizedLines);
  let baseImage: string | undefined;
  const exposed = new Set<number>();
  for (const instruction of logical) {
    if (/^ONBUILD\b/i.test(instruction)) {
      throw new HostedSandboxError(
        "invalid_command",
        "bad_request",
        "image-builder",
        "Disallowed Dockerfile directive: ONBUILD is not permitted."
      );
    }
    if (UNSAFE_RUN_DIRECTIVE_RE.test(instruction)) {
      throw new HostedSandboxError(
        "invalid_command",
        "bad_request",
        "image-builder",
        "Disallowed Dockerfile RUN flag: secret/ssh mounts, host networking, and insecure security modes are not permitted."
      );
    }
    if (UNSAFE_ADD_URL_RE.test(instruction)) {
      throw new HostedSandboxError(
        "invalid_command",
        "bad_request",
        "image-builder",
        "Disallowed Dockerfile ADD URL directive: remote ADD URLs are not permitted."
      );
    }
    if (/^FROM\b/i.test(instruction)) {
      const rest = instruction.slice(4).trim();
      const tokens = rest.split(/\s+/u).filter(Boolean);
      let idx = 0;
      while (idx < tokens.length && tokens[idx]!.startsWith("--")) {
        const flag = tokens[idx]!;
        const platformMatch = /^--platform=(\S+)$/i.exec(flag);
        if (!platformMatch || !SAFE_PLATFORM_RE.test(platformMatch[1]!)) {
          throw new HostedSandboxError("invalid_command", "bad_request", "image-builder", `Invalid FROM flag: ${flag}`);
        }
        idx += 1;
      }
      const ref = tokens[idx];
      if (ref === undefined || !isSafeBaseImageRef(ref)) {
        throw new HostedSandboxError("invalid_command", "bad_request", "image-builder", `Invalid FROM base image reference: ${ref ?? ""}`);
      }
      // Optional `AS <stage>` validation
      if (tokens[idx + 1] !== undefined) {
        const asKw = tokens[idx + 1]!;
        const stageName = tokens[idx + 2];
        if (asKw.toUpperCase() !== "AS" || stageName === undefined || !/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(stageName) || tokens.length > idx + 3) {
          throw new HostedSandboxError("invalid_command", "bad_request", "image-builder", `Invalid FROM stage alias in: ${instruction}`);
        }
      }
      if (baseImage === undefined) {
        baseImage = ref;
      }
      continue;
    }
    const exposeMatch = /^EXPOSE\s+(.+)$/i.exec(instruction);
    if (exposeMatch) {
      for (const token of exposeMatch[1]!.split(/\s+/u)) {
        const portNum = Number.parseInt(token.split("/")[0] ?? "", 10);
        if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
          exposed.add(portNum);
        }
      }
    }
  }
  if (baseImage === undefined) {
    throw new HostedSandboxError("invalid_command", "bad_request", "image-builder", "Dockerfile must declare a valid FROM instruction.");
  }
  const canonical = `${normalizedLines.join("\n").trimEnd()}\n`;
  return Object.freeze({
    baseImage,
    dockerfile: canonical,
    contentDigest: digestOf(canonical),
    exposedPorts: Object.freeze([...exposed].sort((a, b) => a - b)),
    instructions: Object.freeze(nonEmpty)
  });
}
