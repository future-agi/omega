/**
 * @module client
 *
 * High-level developer ergonomics over any {@link HostedBackend} (Omega Cloud, Modal, E2B, Daytona):
 *
 * - {@link SandboxImageBuilder}: Modal/Daytona-style fluent declarative image builder that renders a
 *   reproducible Dockerfile and a deterministic SHA-256 `contentDigest` for layer caching.
 * - {@link ManagedHostedSandbox}: unified ergonomic sandbox handle with live stdout/stderr streaming,
 *   chunk-boundary-safe secret redaction, filesystem helpers, stateful lifecycle (`pause`, `hibernate`,
 *   `resume`, `snapshot`, `restoreSnapshot`, `fork`), preview URLs, host metrics, stateful code
 *   interpreter execution, and `await using` (`[Symbol.asyncDispose]`).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createStreamingSecretRedactor } from "@omega/core";
import type {
  HostedAuthProxyResponse,
  HostedAuthProxyRule,
  HostedBackend,
  HostedCodeResult,
  HostedFileEntry,
  HostedGrepMatch,
  HostedImageRecord,
  HostedPortInfo,
  HostedPreviewUrl,
  HostedProcessInfo,
  HostedRunOutputChunk,
  HostedSandboxInfo,
  HostedSandboxMetrics,
  HostedSandboxResizeInput,
  HostedSandboxResizeResult,
  HostedSnapshotInfo,
  HostedWarmPoolAutoscalerPolicy,
  HostedWarmPoolBucket,
  HostedWarmPoolStatus
} from "./backend.js";
import { HostedSandboxError } from "./errors.js";
import {
  downloadFileVerified,
  uploadFileVerified,
  type VerifiedDownloadOptions,
  type VerifiedDownloadResult,
  type VerifiedUploadOptions,
  type VerifiedUploadReceipt
} from "./chunked-transfer.js";
import {
  FRONTIER_SANDBOX_TEMPLATES,
  getFrontierTemplate,
  parseDockerfileSpec,
  type FrontierTemplateId
} from "./frontier-templates.js";
import { ownField, regExpTest } from "./own-fields.js";
import { ownEnvironmentMap } from "./own-request.js";
import { resolveInside, shq } from "./shell.js";

const SAFE_IMAGE_REF = /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,255}$/u;
const SAFE_PKG_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._:+/@~^<>=,-]{0,127}$/u;
const SAFE_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const SAFE_PATH = /^[^\0\r\n]{1,512}$/u;

/** One immutable build step recorded by {@link SandboxImageBuilder}. */
export type SandboxImageStep =
  | { readonly kind: "apt"; readonly packages: readonly string[] }
  | { readonly kind: "pip"; readonly packages: readonly string[] }
  | { readonly kind: "uv"; readonly packages: readonly string[] }
  | { readonly kind: "npm"; readonly packages: readonly string[] }
  | { readonly kind: "cargo"; readonly packages: readonly string[] }
  | { readonly kind: "go"; readonly packages: readonly string[] }
  | { readonly kind: "workdir"; readonly dir: string }
  | { readonly kind: "env"; readonly entries: readonly (readonly [string, string])[] }
  | { readonly kind: "copy"; readonly source: string; readonly destination: string }
  | { readonly kind: "run"; readonly command: string }
  | { readonly kind: "expose"; readonly ports: readonly number[] };

/** Rendered declarative sandbox image specification with a content-addressed SHA-256 cache digest. */
export interface BuiltSandboxImage {
  readonly baseImage: string;
  readonly dockerfile: string;
  readonly contentDigest: string;
  readonly steps: readonly SandboxImageStep[];
  readonly exposedPorts: readonly number[];
  readonly gpuRequired?: boolean;
  readonly templateId?: FrontierTemplateId;
}

function assertCleanString(value: string, label: string, pattern: RegExp): string {
  if (typeof value !== "string" || !regExpTest(pattern, value)) {
    throw new HostedSandboxError("invalid_command", "bad_request", "image-builder", `Invalid ${label} in SandboxImageBuilder.`);
  }
  return value;
}

function assertPackages(packages: readonly string[], ecosystem: string): readonly string[] {
  if (packages.length === 0) {
    throw new HostedSandboxError("invalid_command", "bad_request", "image-builder", `${ecosystem} install requires at least one package.`);
  }
  const unique = [...new Set(packages.map((pkg) => assertCleanString(pkg.trim(), `${ecosystem} package`, SAFE_PKG_NAME)))];
  unique.sort();
  return Object.freeze(unique);
}

/**
 * Fluent immutable declarative builder for custom sandbox container images.
 * Every mutation returns a new builder instance, and {@link build} emits a reproducible
 * Dockerfile paired with a canonical SHA-256 `contentDigest`.
 */
export class SandboxImageBuilder {
  private constructor(
    private readonly baseImage: string,
    private readonly steps: readonly SandboxImageStep[],
    private readonly rawDockerfile?: string,
    private readonly meta?: { readonly gpuRequired?: boolean; readonly templateId?: FrontierTemplateId }
  ) {}

  /** Start from any base OCI image reference (digest-pinned or tagged). */
  static from(baseImage: string): SandboxImageBuilder {
    return new SandboxImageBuilder(assertCleanString(baseImage.trim(), "base image", SAFE_IMAGE_REF), []);
  }

  /** Alias for {@link from} matching Python `SandboxImage.from_base(...)`. */
  static fromBase(baseImage: string): SandboxImageBuilder {
    return SandboxImageBuilder.from(baseImage);
  }

  /** Start from a raw Dockerfile string or a Dockerfile path on disk. */
  static fromDockerfile(dockerfileOrPath: string, options: { readonly isFilePath?: boolean } = {}): SandboxImageBuilder {
    const raw = options.isFilePath === true ? readFileSync(dockerfileOrPath, "utf8") : dockerfileOrPath;
    const spec = parseDockerfileSpec(raw);
    return new SandboxImageBuilder(
      spec.baseImage,
      spec.exposedPorts.length > 0 ? [{ kind: "expose", ports: spec.exposedPorts }] : [],
      spec.dockerfile
    );
  }

  /** Start from one of Omega's 6 curated frontier templates. */
  static fromTemplate(templateId: FrontierTemplateId): SandboxImageBuilder {
    const tpl = getFrontierTemplate(templateId);
    return new SandboxImageBuilder(
      tpl.baseImage,
      tpl.exposedPorts.length > 0 ? [{ kind: "expose", ports: tpl.exposedPorts }] : [],
      tpl.dockerfile,
      { gpuRequired: tpl.gpuRequired, templateId: tpl.id }
    );
  }

  /** Frontier template preset: Python 3.12 ML & Data Science. */
  static pythonMl(): SandboxImageBuilder { return SandboxImageBuilder.fromTemplate("python-ml"); }
  /** Frontier template preset: Node 22 Full-Stack & Preview (ports 3000, 5173). */
  static nodeFullstack(): SandboxImageBuilder { return SandboxImageBuilder.fromTemplate("node-fullstack"); }
  /** Frontier template preset: Rust 1.85 Systems & Compilers. */
  static rustSystems(): SandboxImageBuilder { return SandboxImageBuilder.fromTemplate("rust-systems"); }
  /** Frontier template preset: Go 1.24 Cloud & Microservices. */
  static goCloud(): SandboxImageBuilder { return SandboxImageBuilder.fromTemplate("go-cloud"); }
  /** Frontier template preset: Playwright Chromium Browser Automation. */
  static browserPlaywright(): SandboxImageBuilder { return SandboxImageBuilder.fromTemplate("browser-playwright"); }
  /** Frontier template preset: NVIDIA CUDA 12.4 GPU Inference & Training. */
  static gpuCuda(): SandboxImageBuilder { return SandboxImageBuilder.fromTemplate("gpu-cuda"); }

  /** Convenience Debian slim base (optionally Python `3.11`/`3.12`/`3.13` slim). */
  static debianSlim(pythonVersion?: string): SandboxImageBuilder {
    const tag = pythonVersion === undefined
      ? "debian:bookworm-slim"
      : `python:${assertCleanString(pythonVersion.trim(), "python version", /^[0-9]+(?:\.[0-9]+){0,2}$/u)}-slim-bookworm`;
    return SandboxImageBuilder.from(tag);
  }

  /** Convenience Node.js Debian slim base (default Node 22). */
  static nodeSlim(nodeVersion = "22"): SandboxImageBuilder {
    const ver = assertCleanString(nodeVersion.trim(), "node version", /^[0-9]+(?:\.[0-9]+){0,2}$/u);
    return SandboxImageBuilder.from(`node:${ver}-bookworm-slim`);
  }

  private append(step: SandboxImageStep): SandboxImageBuilder {
    return new SandboxImageBuilder(this.baseImage, [...this.steps, step], this.rawDockerfile, this.meta);
  }

  /** Install Debian packages cleanly with `apt-get` and list cleanup. */
  aptInstall(...packages: readonly string[]): SandboxImageBuilder {
    return this.append({ kind: "apt", packages: assertPackages(packages, "apt") });
  }

  /** Install Python packages with `pip install --no-cache-dir`. */
  pipInstall(...packages: readonly string[]): SandboxImageBuilder {
    return this.append({ kind: "pip", packages: assertPackages(packages, "pip") });
  }

  /** Install Python packages cleanly via `uv pip install --system`. */
  uvInstall(...packages: readonly string[]): SandboxImageBuilder {
    return this.append({ kind: "uv", packages: assertPackages(packages, "uv") });
  }

  /** Install global Node packages with `npm install -g`. */
  npmInstall(...packages: readonly string[]): SandboxImageBuilder {
    return this.append({ kind: "npm", packages: assertPackages(packages, "npm") });
  }

  /** Install Rust crates via `cargo install --locked`. */
  cargoInstall(...packages: readonly string[]): SandboxImageBuilder {
    return this.append({ kind: "cargo", packages: assertPackages(packages, "cargo") });
  }

  /** Install Go tools via `go install`. */
  goInstall(...packages: readonly string[]): SandboxImageBuilder {
    return this.append({ kind: "go", packages: assertPackages(packages, "go") });
  }

  /** Set the image working directory (`WORKDIR`). */
  workdir(dir: string): SandboxImageBuilder {
    const clean = assertCleanString(dir.trim(), "workdir", SAFE_PATH);
    if (!clean.startsWith("/")) {
      throw new HostedSandboxError("invalid_command", "bad_request", "image-builder", "workdir must be an absolute container path.");
    }
    return this.append({ kind: "workdir", dir: clean });
  }

  /** Set build/runtime environment variables (`ENV`). */
  env(variables: Readonly<Record<string, string>>): SandboxImageBuilder {
    const own = ownEnvironmentMap(variables) ?? {};
    const entries = Object.entries(own)
      .map(([k, v]) => {
        assertCleanString(k, "env key", SAFE_ENV_KEY);
        if (typeof v !== "string" || regExpTest(/[\0\r\n]/u, v)) {
          throw new HostedSandboxError("invalid_command", "bad_request", "image-builder", `Invalid env value for ${k}.`);
        }
        return [k, v] as const;
      })
      .sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) return this;
    return this.append({ kind: "env", entries });
  }

  /** Copy files from build context into the image (`COPY`). */
  copy(source: string, destination: string): SandboxImageBuilder {
    const src = assertCleanString(source.trim(), "copy source", SAFE_PATH);
    const dst = assertCleanString(destination.trim(), "copy destination", SAFE_PATH);
    if (src.includes("..") || src.startsWith("/")) {
      throw new HostedSandboxError("invalid_command", "bad_request", "image-builder", "copy source must be a relative build-context path without '..'.");
    }
    return this.append({ kind: "copy", source: src, destination: dst });
  }

  /** Append one or more shell build commands (`RUN`). */
  runCommands(...commands: readonly string[]): SandboxImageBuilder {
    if (commands.length === 0) return this;
    const added: SandboxImageStep[] = commands.map((cmd) => {
      if (typeof cmd !== "string" || cmd.trim().length === 0 || regExpTest(/[\0\r\n]/u, cmd)) {
        throw new HostedSandboxError("invalid_command", "bad_request", "image-builder", "runCommands entries must be non-empty single-line shell commands.");
      }
      return { kind: "run", command: cmd.trim() };
    });
    return new SandboxImageBuilder(this.baseImage, [...this.steps, ...added], this.rawDockerfile, this.meta);
  }

  /** Declare service ports exposed by the image (`EXPOSE`). */
  expose(...ports: readonly number[]): SandboxImageBuilder {
    const valid = [...new Set(ports)].sort((a, b) => a - b);
    for (const port of valid) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new HostedSandboxError("invalid_command", "bad_request", "image-builder", `Invalid exposed port: ${String(port)}.`);
      }
    }
    if (valid.length === 0) return this;
    return this.append({ kind: "expose", ports: valid });
  }

  /** Render the Dockerfile and compute its canonical content-addressed SHA-256 digest. */
  build(): BuiltSandboxImage {
    const exposed = new Set<number>();
    const renderSteps = (steps: readonly SandboxImageStep[]): string[] => {
      const rendered: string[] = [];
      for (const step of steps) {
        switch (step.kind) {
          case "apt":
            rendered.push(
              `RUN apt-get update && apt-get install -y --no-install-recommends ${step.packages.map(shq).join(" ")} && rm -rf /var/lib/apt/lists/*`
            );
            break;
          case "pip":
            rendered.push(`RUN python3 -m pip install --no-cache-dir ${step.packages.map(shq).join(" ")}`);
            break;
          case "uv":
            rendered.push(`RUN uv pip install --system --no-cache ${step.packages.map(shq).join(" ")}`);
            break;
          case "npm":
            rendered.push(`RUN npm install -g --no-audit --no-fund ${step.packages.map(shq).join(" ")}`);
            break;
          case "cargo":
            rendered.push(`RUN cargo install --locked ${step.packages.map(shq).join(" ")}`);
            break;
          case "go":
            for (const pkg of step.packages) rendered.push(`RUN go install ${shq(pkg)}`);
            break;
          case "workdir":
            rendered.push(`WORKDIR ${step.dir}`);
            break;
          case "env":
            for (const [k, v] of step.entries) {
              rendered.push(`ENV ${k}=${JSON.stringify(v)}`);
            }
            break;
          case "copy":
            rendered.push(`COPY ${JSON.stringify([step.source, step.destination])}`);
            break;
          case "run":
            rendered.push(`RUN ${step.command}`);
            break;
          case "expose":
            for (const port of step.ports) exposed.add(port);
            rendered.push(`EXPOSE ${step.ports.join(" ")}`);
            break;
        }
      }
      return rendered;
    };

    let dockerfile: string;
    if (this.rawDockerfile !== undefined) {
      // Steps after index 0 if rawDockerfile already contains initial EXPOSE
      const extraSteps = this.steps.filter((step, idx) => !(idx === 0 && step.kind === "expose"));
      for (const step of this.steps) {
        if (step.kind === "expose") for (const port of step.ports) exposed.add(port);
      }
      const extraLines = renderSteps(extraSteps);
      dockerfile = extraLines.length === 0
        ? this.rawDockerfile
        : `${this.rawDockerfile.trimEnd()}\n${extraLines.join("\n")}\n`;
    } else {
      const lines: string[] = [
        `FROM ${this.baseImage}`,
        "ENV DEBIAN_FRONTEND=noninteractive",
        ...renderSteps(this.steps)
      ];
      dockerfile = `${lines.join("\n")}\n`;
    }
    const contentDigest = `sha256:${createHash("sha256").update(dockerfile, "utf8").digest("hex")}`;
    return Object.freeze({
      baseImage: this.baseImage,
      dockerfile,
      contentDigest,
      steps: Object.freeze([...this.steps]),
      exposedPorts: Object.freeze([...exposed].sort((a, b) => a - b)),
      ...(this.meta?.gpuRequired !== undefined ? { gpuRequired: this.meta.gpuRequired } : {}),
      ...(this.meta?.templateId !== undefined ? { templateId: this.meta.templateId } : {})
    });
  }
}

/** Options for {@link ManagedHostedSandbox.exec}. */
export interface ManagedHostedExecOptions {
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutSec?: number;
  readonly signal?: AbortSignal;
  /** Called live with stdout chunks when the backend streams output. */
  readonly onStdout?: (chunk: string) => void;
  /** Called live with stderr chunks when the backend streams output. */
  readonly onStderr?: (chunk: string) => void;
  /** Secret values to redact in real time across arbitrary streaming chunk boundaries. */
  readonly sensitiveValues?: readonly string[];
}

/** Result returned by {@link ManagedHostedSandbox.exec}. */
export interface ManagedHostedExecResult {
  readonly exitCode: number;
  readonly output: string;
  readonly timedOut: boolean;
  readonly redactedCount: number;
}

/** Result of an exact-match file edit operation. */
export interface ManagedFileEditResult {
  readonly path: string;
  readonly occurrences: number;
}

/** Result of a batch file upload item. */
export interface ManagedFileUploadResult {
  readonly path: string;
  readonly ok: boolean;
  readonly error?: string;
}

/** Result of a batch file download item. */
export interface ManagedFileDownloadResult {
  readonly path: string;
  readonly content?: Uint8Array;
  readonly error?: string;
}

/** Filesystem operations on a {@link ManagedHostedSandbox} (full Modal + E2B + DeepAgents parity). */
export interface ManagedHostedSandboxFiles {
  read(path: string): Promise<Uint8Array>;
  readText(path: string): Promise<string>;
  write(path: string, content: string | Uint8Array): Promise<void>;
  edit(path: string, oldString: string, newString: string, options?: { readonly replaceAll?: boolean }): Promise<ManagedFileEditResult>;
  upload(remotePath: string, content: string | Uint8Array): Promise<void>;
  uploadVerified(remotePath: string, content: string | Uint8Array, options?: VerifiedUploadOptions): Promise<VerifiedUploadReceipt>;
  uploadFiles(entries: readonly (readonly [string, string | Uint8Array])[]): Promise<readonly ManagedFileUploadResult[]>;
  download(remotePath: string): Promise<Uint8Array>;
  downloadVerified(remotePath: string, options?: VerifiedDownloadOptions): Promise<VerifiedDownloadResult>;
  downloadFiles(paths: readonly string[]): Promise<readonly ManagedFileDownloadResult[]>;
  generateDownloadUrl(path: string, options?: { readonly ttlSeconds?: number }): Promise<{ readonly url: string; readonly expiresAt?: string }>;
  list(path?: string): Promise<string[]>;
  lsInfo(path?: string): Promise<readonly HostedFileEntry[]>;
  glob(pattern: string, basePath?: string): Promise<readonly HostedFileEntry[]>;
  grep(pattern: string, options?: { readonly path?: string; readonly glob?: string; readonly maxMatches?: number }): Promise<readonly HostedGrepMatch[]>;
  diff(pathA?: string, pathB?: string): Promise<string>;
  patch(unifiedDiff: string, options?: { readonly cwd?: string }): Promise<{ readonly ok: boolean; readonly output: string }>;
  remove(path: string): Promise<void>;
}

/** Git workspace helpers on a {@link ManagedHostedSandbox}. */
export interface ManagedHostedSandboxGit {
  clone(repoUrl: string, destDir?: string, options?: { readonly branch?: string; readonly depth?: number }): Promise<ManagedHostedExecResult>;
  status(cwd?: string): Promise<string>;
  branch(name?: string, cwd?: string): Promise<string>;
  diff(cwd?: string): Promise<string>;
}

/** Stateful Code Interpreter interface (`sandbox.code.run(...)`, beating `@e2b/code-interpreter`). */
export interface ManagedHostedSandboxCode {
  run(
    code: string,
    options?: { readonly language?: string; readonly contextId?: string; readonly timeoutSec?: number }
  ): Promise<HostedCodeResult>;
}

/** Background daemon / process manager interface (`sandbox.processes.*`). */
export interface ManagedHostedSandboxProcesses {
  start(
    command: string,
    options?: { readonly cwd?: string; readonly env?: Readonly<Record<string, string>>; readonly stdinOpen?: boolean }
  ): Promise<HostedProcessInfo>;
  list(): Promise<readonly HostedProcessInfo[]>;
  logs(processId: string, options?: { readonly tail?: number }): Promise<string>;
  stop(processId: string, signal?: string): Promise<void>;
  writeStdin(processId: string, data: string, close?: boolean): Promise<void>;
}

/** Bolt-grade live HTTPS preview ports interface (`sandbox.ports.*`). */
export interface ManagedHostedSandboxPorts {
  list(): Promise<readonly HostedPortInfo[]>;
  expose(port: number, options?: { readonly name?: string; readonly protocol?: "http" | "https"; readonly hmr?: boolean }): Promise<HostedPreviewUrl>;
  previewUrl(port: number): Promise<HostedPreviewUrl>;
}

/** Outbound Auth Proxy interface (secrets injected at egress proxy, never inside sandbox env). */
export interface ManagedHostedSandboxAuthProxy {
  getRules(): Promise<readonly HostedAuthProxyRule[]>;
  setRules(rules: readonly HostedAuthProxyRule[]): Promise<readonly HostedAuthProxyRule[]>;
  request(input: {
    readonly url: string;
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
  }): Promise<HostedAuthProxyResponse>;
}

function unsupported(service: string, verb: string): HostedSandboxError {
  return new HostedSandboxError(
    "invalid_command",
    "bad_request",
    service,
    `${service} backend does not support ${verb}.`
  );
}

/**
 * Ergonomic multi-backend hosted sandbox handle unifying Omega Cloud, Modal, E2B, Daytona, and Docker.
 * Supports `await using` (`Symbol.asyncDispose`) for deterministic cleanup.
 */
export class ManagedHostedSandbox {
  readonly id: string;
  readonly service: string;
  readonly files: ManagedHostedSandboxFiles;
  readonly git: ManagedHostedSandboxGit;
  readonly code: ManagedHostedSandboxCode;
  readonly processes: ManagedHostedSandboxProcesses;
  readonly ports: ManagedHostedSandboxPorts;
  readonly authProxy: ManagedHostedSandboxAuthProxy;
  readonly workspaceRoot: string;
  private closed = false;

  constructor(
    private readonly backend: HostedBackend,
    sandboxId: string,
    private readonly deleteOnClose: boolean,
    workspaceRoot = "/workspace"
  ) {
    this.id = sandboxId;
    this.service = backend.service;
    this.workspaceRoot = workspaceRoot.replace(/\/+$/u, "") || "/workspace";
    const confine = (filePath: string): string => resolveInside(this.workspaceRoot, filePath);
    const writeBytes = async (filePath: string, content: string | Uint8Array): Promise<void> => {
      const safePath = confine(filePath);
      if (safePath === this.workspaceRoot) {
        throw new HostedSandboxError("invalid_command", "bad_request", this.service, `Cannot write workspace root as a file: ${filePath}.`);
      }
      return this.backend.writeFile(this.id, safePath, typeof content === "string" ? new TextEncoder().encode(content) : content);
    };
    const readBytes = async (filePath: string): Promise<Uint8Array> => {
      const safePath = confine(filePath);
      return this.backend.readFile(this.id, safePath);
    };
    const readText = async (filePath: string): Promise<string> =>
      new TextDecoder().decode(await readBytes(filePath));

    this.files = Object.freeze({
      read: readBytes,
      readText,
      write: writeBytes,
      edit: async (
        filePath: string,
        oldString: string,
        newString: string,
        opts: { readonly replaceAll?: boolean } = {}
      ): Promise<ManagedFileEditResult> => {
        if (oldString.length === 0) {
          throw new HostedSandboxError("invalid_command", "bad_request", this.service, "oldString must be non-empty.");
        }
        const safePath = confine(filePath);
        const current = await readText(safePath);
        const parts = current.split(oldString);
        const occurrences = parts.length - 1;
        if (occurrences === 0) {
          throw new HostedSandboxError("invalid_command", "bad_request", this.service, `Text not found in ${filePath}.`);
        }
        if (occurrences > 1 && opts.replaceAll !== true) {
          throw new HostedSandboxError(
            "invalid_command",
            "bad_request",
            this.service,
            `Found ${occurrences} occurrences in ${filePath}; pass replaceAll: true to replace all.`
          );
        }
        const updated = opts.replaceAll === true
          ? parts.join(newString)
          : `${parts[0]!}${newString}${parts.slice(1).join(oldString)}`;
        await writeBytes(safePath, updated);
        return { path: safePath, occurrences: opts.replaceAll === true ? occurrences : 1 };
      },
      upload: writeBytes,
      uploadVerified: (remotePath: string, content: string | Uint8Array, opts?: VerifiedUploadOptions) =>
        uploadFileVerified(this.backend, this.id, remotePath, content, { workspaceRoot: this.workspaceRoot, ...opts }),
      uploadFiles: async (entries: readonly (readonly [string, string | Uint8Array])[]): Promise<readonly ManagedFileUploadResult[]> => {
        const out: ManagedFileUploadResult[] = [];
        for (const [remotePath, content] of entries) {
          try {
            await writeBytes(remotePath, content);
            out.push({ path: remotePath, ok: true });
          } catch (error) {
            out.push({ path: remotePath, ok: false, error: error instanceof Error ? error.message : String(error) });
          }
        }
        return out;
      },
      download: readBytes,
      downloadVerified: (filePath: string, opts?: VerifiedDownloadOptions) =>
        downloadFileVerified(this.backend, this.id, filePath, { workspaceRoot: this.workspaceRoot, ...opts }),
      downloadFiles: async (paths: readonly string[]): Promise<readonly ManagedFileDownloadResult[]> => {
        const out: ManagedFileDownloadResult[] = [];
        for (const p of paths) {
          try {
            const content = await readBytes(p);
            out.push({ path: p, content });
          } catch (error) {
            out.push({ path: p, error: error instanceof Error ? error.message : String(error) });
          }
        }
        return out;
      },
      generateDownloadUrl: async (filePath: string, opts?: { readonly ttlSeconds?: number }) => {
        if (this.backend.generateDownloadUrl === undefined) throw unsupported(this.service, "generateDownloadUrl");
        return this.backend.generateDownloadUrl(this.id, confine(filePath), opts);
      },
      list: async (dirPath = this.workspaceRoot): Promise<string[]> => {
        const safeDir = confine(dirPath);
        const res = await this.exec(`ls -1A -- ${shq(safeDir)}`);
        if (res.exitCode !== 0) {
          throw new HostedSandboxError("invalid_command", "api_error", this.service, `Failed to list directory ${dirPath}.`);
        }
        return res.output.split(/\r?\n/u).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
      },
      lsInfo: async (dirPath = this.workspaceRoot): Promise<readonly HostedFileEntry[]> => {
        const safeDir = confine(dirPath);
        const py = [
          "import json, os, sys",
          "root = sys.argv[1]",
          "out = []",
          "for name in sorted(os.listdir(root)):",
          "    p = os.path.join(root, name)",
          "    st = os.lstat(p)",
          "    out.append({'path': p, 'isDir': os.path.isdir(p), 'sizeBytes': st.st_size})",
          "print(json.dumps(out))"
        ].join("\n");
        const res = await this.exec(`python3 -c ${shq(py)} ${shq(safeDir)}`);
        if (res.exitCode === 0) {
          try {
            const parsed = JSON.parse(res.output.trim()) as HostedFileEntry[];
            if (Array.isArray(parsed)) return parsed;
          } catch {
            // Fall through to ls fallback
          }
        }
        const names = await this.files.list(safeDir);
        const base = safeDir.replace(/\/+$/u, "");
        return names.map((name) => ({ path: `${base}/${name}`, isDir: false }));
      },
      glob: async (pattern: string, basePath = this.workspaceRoot): Promise<readonly HostedFileEntry[]> => {
        const safeBase = confine(basePath);
        const py = [
          "import fnmatch, json, os, pathlib, sys",
          "base, pat = sys.argv[1], sys.argv[2]",
          "root = pathlib.Path(base)",
          "out = []",
          "for p in sorted(root.glob(pat)):",
          "    st = p.lstat()",
          "    out.append({'path': str(p), 'isDir': p.is_dir(), 'sizeBytes': st.st_size})",
          "print(json.dumps(out))"
        ].join("\n");
        const res = await this.exec(`python3 -c ${shq(py)} ${shq(safeBase)} ${shq(pattern)}`);
        if (res.exitCode !== 0) {
          throw new HostedSandboxError("invalid_command", "api_error", this.service, `glob failed for pattern ${pattern}.`);
        }
        try {
          const parsed = JSON.parse(res.output.trim()) as HostedFileEntry[];
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      },
      grep: async (
        pattern: string,
        opts: { readonly path?: string; readonly glob?: string; readonly maxMatches?: number } = {}
      ): Promise<readonly HostedGrepMatch[]> => {
        const basePath = confine(ownField(opts, "path") ?? this.workspaceRoot);
        const fileGlob = ownField(opts, "glob") ?? "*";
        const maxMatches = ownField(opts, "maxMatches") ?? 200;
        const py = [
          "import fnmatch, json, os, re, sys",
          "pat, root, g, lim = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])",
          "rx = re.compile(pat)",
          "out = []",
          "for dirpath, _, files in os.walk(root):",
          "    for fn in sorted(files):",
          "        if g and not fnmatch.fnmatch(fn, g): continue",
          "        fp = os.path.join(dirpath, fn)",
          "        try:",
          "            with open(fp, 'r', encoding='utf-8', errors='ignore') as fh:",
          "                for idx, line in enumerate(fh, 1):",
          "                    if rx.search(line):",
          "                        out.append({'path': fp, 'line': idx, 'text': line.rstrip('\\r\\n')})",
          "                        if len(out) >= lim:",
          "                            print(json.dumps(out)); sys.exit(0)",
          "        except OSError: pass",
          "print(json.dumps(out))"
        ].join("\n");
        const res = await this.exec(`python3 -c ${shq(py)} ${shq(pattern)} ${shq(basePath)} ${shq(fileGlob)} ${shq(String(maxMatches))}`);
        if (res.exitCode !== 0) return [];
        try {
          const parsed = JSON.parse(res.output.trim()) as HostedGrepMatch[];
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      },
      diff: async (pathA?: string, pathB?: string): Promise<string> => {
        const safeA = pathA !== undefined ? confine(pathA) : undefined;
        const safeB = pathB !== undefined ? confine(pathB) : undefined;
        const cmd = safeA !== undefined && safeB !== undefined
          ? `diff -u -- ${shq(safeA)} ${shq(safeB)}`
          : safeA !== undefined
            ? `git diff -- ${shq(safeA)}`
            : "git diff";
        const res = await this.exec(cmd);
        return res.output;
      },
      patch: async (
        unifiedDiff: string,
        opts: { readonly cwd?: string } = {}
      ): Promise<{ readonly ok: boolean; readonly output: string }> => {
        const cwd = confine(ownField(opts, "cwd") ?? this.workspaceRoot);
        const b64 = Buffer.from(unifiedDiff, "utf8").toString("base64");
        const res = await this.exec(
          `printf '%s' ${shq(b64)} | base64 -d | (git apply - 2>&1 || patch -p1 2>&1)`,
          { cwd }
        );
        return { ok: res.exitCode === 0, output: res.output };
      },
      remove: async (filePath: string): Promise<void> => {
        const normalized = filePath.trim().replace(/\/+$/u, "");
        if (normalized.length === 0 || normalized === "/") {
          throw new HostedSandboxError("invalid_command", "bad_request", this.service, `Refusing to remove root or empty path: ${JSON.stringify(filePath)}.`);
        }
        const safePath = confine(filePath);
        if (safePath === this.workspaceRoot) {
          throw new HostedSandboxError("invalid_command", "bad_request", this.service, `Refusing to remove workspace root: ${JSON.stringify(filePath)}.`);
        }
        const res = await this.exec(`rm -rf -- ${shq(safePath)}`);
        if (res.exitCode !== 0) {
          throw new HostedSandboxError("invalid_command", "api_error", this.service, `Failed to remove path ${filePath}.`);
        }
      }
    });

    this.git = Object.freeze({
      clone: async (
        repoUrl: string,
        destDir = "/workspace/repo",
        opts: { readonly branch?: string; readonly depth?: number } = {}
      ): Promise<ManagedHostedExecResult> => {
        const args: string[] = ["clone"];
        const branch = ownField(opts, "branch");
        const depth = ownField(opts, "depth");
        if (branch !== undefined) args.push("--branch", branch);
        if (depth !== undefined && Number.isInteger(depth) && depth > 0) args.push("--depth", String(depth));
        args.push("--", repoUrl, destDir);
        return this.exec("git", { args });
      },
      status: async (cwd = "/workspace"): Promise<string> => (await this.exec("git status --short", { cwd })).output,
      branch: async (name?: string, cwd = "/workspace"): Promise<string> =>
        name === undefined
          ? (await this.exec("git branch --show-current", { cwd })).output.trim()
          : (await this.exec("git", { args: ["checkout", "-B", name], cwd })).output,
      diff: async (cwd = "/workspace"): Promise<string> => (await this.exec("git diff", { cwd })).output
    });

    this.code = Object.freeze({
      run: (code: string, opts: { readonly language?: string; readonly contextId?: string; readonly timeoutSec?: number } = {}) =>
        this.runCode(code, opts)
    });

    this.processes = Object.freeze({
      start: async (
        command: string,
        opts: { readonly cwd?: string; readonly env?: Readonly<Record<string, string>>; readonly stdinOpen?: boolean } = {}
      ): Promise<HostedProcessInfo> => {
        if (this.backend.startProcess === undefined) throw unsupported(this.service, "processes.start");
        return this.backend.startProcess(this.id, command, opts);
      },
      list: async (): Promise<readonly HostedProcessInfo[]> => {
        if (this.backend.listProcesses === undefined) throw unsupported(this.service, "processes.list");
        return this.backend.listProcesses(this.id);
      },
      logs: async (processId: string, opts: { readonly tail?: number } = {}): Promise<string> => {
        if (this.backend.getProcessLogs === undefined) throw unsupported(this.service, "processes.logs");
        return this.backend.getProcessLogs(this.id, processId, opts);
      },
      stop: async (processId: string, signal?: string): Promise<void> => {
        if (this.backend.stopProcess === undefined) throw unsupported(this.service, "processes.stop");
        return this.backend.stopProcess(this.id, processId, signal);
      },
      writeStdin: async (processId: string, data: string, close?: boolean): Promise<void> => {
        if (this.backend.writeProcessStdin === undefined) throw unsupported(this.service, "processes.writeStdin");
        return this.backend.writeProcessStdin(this.id, processId, data, close);
      }
    });

    this.ports = Object.freeze({
      list: async (): Promise<readonly HostedPortInfo[]> => {
        if (this.backend.listPorts === undefined) throw unsupported(this.service, "ports.list");
        return this.backend.listPorts(this.id);
      },
      expose: async (
        port: number,
        opts: { readonly name?: string; readonly protocol?: "http" | "https"; readonly hmr?: boolean } = {}
      ): Promise<HostedPreviewUrl> => {
        if (this.backend.exposePort !== undefined) {
          return this.backend.exposePort(this.id, port, opts);
        }
        return this.getPreviewUrl(port);
      },
      previewUrl: (port: number) => this.getPreviewUrl(port)
    });

    this.authProxy = Object.freeze({
      getRules: async (): Promise<readonly HostedAuthProxyRule[]> => {
        if (this.backend.getAuthProxyRules === undefined) throw unsupported(this.service, "authProxy.getRules");
        return this.backend.getAuthProxyRules(this.id);
      },
      setRules: async (rules: readonly HostedAuthProxyRule[]): Promise<readonly HostedAuthProxyRule[]> => {
        if (this.backend.setAuthProxyRules === undefined) throw unsupported(this.service, "authProxy.setRules");
        return this.backend.setAuthProxyRules(this.id, rules);
      },
      request: async (input: {
        readonly url: string;
        readonly method?: string;
        readonly headers?: Readonly<Record<string, string>>;
        readonly body?: string;
      }): Promise<HostedAuthProxyResponse> => {
        if (this.backend.authProxyRequest === undefined) throw unsupported(this.service, "authProxy.request");
        return this.backend.authProxyRequest(this.id, input);
      }
    });
  }

  /** Run a command with live streaming output and optional chunk-boundary-safe secret redaction. */
  async exec(command: string, options: ManagedHostedExecOptions = {}): Promise<ManagedHostedExecResult> {
    if (this.closed) {
      throw new HostedSandboxError("invalid_workspace", "bad_request", this.service, `Sandbox ${this.id} is closed.`);
    }
    const args = ownField(options, "args");
    const cwd = ownField(options, "cwd");
    const env = ownEnvironmentMap(ownField(options, "env")) ?? {};
    const timeoutSec = ownField(options, "timeoutSec") ?? 60;
    const signal = ownField(options, "signal");
    const onStdout = ownField(options, "onStdout");
    const onStderr = ownField(options, "onStderr");
    const sensitiveValues = ownField(options, "sensitiveValues") ?? [];

    const cmdLine = args === undefined || args.length === 0
      ? command
      : `${shq(command)} ${args.map(shq).join(" ")}`;
    const script = cwd === undefined ? cmdLine : `cd ${shq(cwd)} && ${cmdLine}`;

    const outRedactor = createStreamingSecretRedactor(sensitiveValues);
    const errRedactor = createStreamingSecretRedactor(sensitiveValues);
    let streamed = false;
    let redactedOutput = "";

    const handleChunk = (chunk: HostedRunOutputChunk): void => {
      streamed = true;
      const clean = chunk.stream === "stderr" ? errRedactor.push(chunk.data) : outRedactor.push(chunk.data);
      if (clean.length > 0) {
        redactedOutput += clean;
        if (chunk.stream === "stderr") onStderr?.(clean);
        else onStdout?.(clean);
      }
    };

    const wantsStreaming = onStdout !== undefined || onStderr !== undefined || sensitiveValues.length > 0;
    const baseRequest = {
      script,
      env,
      timeoutSec,
      ...(signal === undefined ? {} : { signal })
    };
    const result = wantsStreaming && typeof this.backend.runStreaming === "function"
      ? await this.backend.runStreaming(this.id, { ...baseRequest, onOutput: handleChunk })
      : await this.backend.run(this.id, baseRequest);

    if (streamed) {
      const outTail = outRedactor.flush();
      const errTail = errRedactor.flush();
      if (outTail.length > 0) {
        redactedOutput += outTail;
        onStdout?.(outTail);
      }
      if (errTail.length > 0) {
        redactedOutput += errTail;
        onStderr?.(errTail);
      }
      return {
        exitCode: result.exitCode,
        output: redactedOutput,
        timedOut: result.serviceTimedOut === true,
        redactedCount: outRedactor.redactedCount() + errRedactor.redactedCount()
      };
    }

    const fallbackRedactor = createStreamingSecretRedactor(sensitiveValues);
    const clean = fallbackRedactor.push(result.output) + fallbackRedactor.flush();
    if (clean.length > 0) onStdout?.(clean);
    return {
      exitCode: result.exitCode,
      output: clean,
      timedOut: result.serviceTimedOut === true,
      redactedCount: fallbackRedactor.redactedCount()
    };
  }

  async getInfo(): Promise<HostedSandboxInfo> {
    if (this.backend.getInfo === undefined) throw unsupported(this.service, "getInfo");
    return this.backend.getInfo(this.id);
  }

  async pause(): Promise<void> {
    if (this.backend.pause === undefined) throw unsupported(this.service, "pause");
    return this.backend.pause(this.id);
  }

  async hibernate(): Promise<void> {
    if (this.backend.hibernate === undefined) throw unsupported(this.service, "hibernate");
    return this.backend.hibernate(this.id);
  }

  async resume(): Promise<void> {
    if (this.backend.resume === undefined) throw unsupported(this.service, "resume");
    return this.backend.resume(this.id);
  }

  async snapshot(options?: { readonly name?: string }): Promise<HostedSnapshotInfo> {
    if (this.backend.snapshot === undefined) throw unsupported(this.service, "snapshot");
    return this.backend.snapshot(this.id, options);
  }

  async listSnapshots(): Promise<readonly HostedSnapshotInfo[]> {
    if (this.backend.listSnapshots === undefined) throw unsupported(this.service, "listSnapshots");
    return this.backend.listSnapshots(this.id);
  }

  async restoreSnapshot(snapshotId: string): Promise<ManagedHostedSandbox> {
    if (this.backend.restoreSnapshot === undefined) throw unsupported(this.service, "restoreSnapshot");
    const nextId = await this.backend.restoreSnapshot(this.id, snapshotId);
    return new ManagedHostedSandbox(this.backend, nextId, this.deleteOnClose);
  }

  async fork(options?: { readonly snapshotId?: string; readonly name?: string; readonly count?: number }): Promise<readonly ManagedHostedSandbox[]> {
    if (this.backend.fork === undefined) throw unsupported(this.service, "fork");
    const ids = await this.backend.fork(this.id, options);
    return ids.map((forkedId) => new ManagedHostedSandbox(this.backend, forkedId, this.deleteOnClose));
  }

  async getPreviewUrl(port: number): Promise<HostedPreviewUrl> {
    if (this.backend.getPreviewUrl === undefined) throw unsupported(this.service, "getPreviewUrl");
    return this.backend.getPreviewUrl(this.id, port);
  }

  async getMetrics(): Promise<HostedSandboxMetrics> {
    if (this.backend.getMetrics === undefined) throw unsupported(this.service, "getMetrics");
    return this.backend.getMetrics(this.id);
  }

  async runCode(
    code: string,
    options?: { readonly language?: string; readonly contextId?: string; readonly timeoutSec?: number }
  ): Promise<HostedCodeResult> {
    if (this.backend.runCode === undefined) throw unsupported(this.service, "runCode");
    return this.backend.runCode(this.id, code, options);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.deleteOnClose) {
      await this.backend.remove(this.id);
    }
  }

  /** Vertically upscale or downscale CPU, memory, or GPU tier without losing filesystem/volume state. */
  async resize(input: HostedSandboxResizeInput): Promise<HostedSandboxResizeResult> {
    if (this.backend.resize === undefined) throw unsupported(this.service, "resize");
    return this.backend.resize(this.id, input);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/** Boot a fresh sandbox on `backend` and wrap it in a {@link ManagedHostedSandbox}. */
export async function createManagedHostedSandbox(
  backend: HostedBackend,
  options: { readonly deleteOnClose?: boolean; readonly workspaceRoot?: string } = {}
): Promise<ManagedHostedSandbox> {
  const id = await backend.create();
  return new ManagedHostedSandbox(backend, id, ownField(options, "deleteOnClose") !== false, ownField(options, "workspaceRoot"));
}

/** Attach a {@link ManagedHostedSandbox} handle to an existing sandbox id without deleting it on close by default. */
export function connectManagedHostedSandbox(
  backend: HostedBackend,
  sandboxId: string,
  options: { readonly deleteOnClose?: boolean; readonly workspaceRoot?: string } = {}
): ManagedHostedSandbox {
  return new ManagedHostedSandbox(backend, sandboxId, ownField(options, "deleteOnClose") === true, ownField(options, "workspaceRoot"));
}

/**
 * Custom Image & Warm-Pool Registry Manager over any {@link HostedBackend} that supports
 * declarative image builds, tagging, pre-warming, and warm-pool telemetry.
 */
export class SandboxImageManager {
  constructor(private readonly backend: HostedBackend) {}

  /** Curated built-in frontier templates catalog (offline-available). */
  frontierTemplates() {
    return FRONTIER_SANDBOX_TEMPLATES;
  }

  async build(
    imageOrDockerfile: SandboxImageBuilder | BuiltSandboxImage | string,
    options: {
      readonly name: string;
      readonly tag?: string;
      readonly warmPoolTarget?: number;
      readonly gpuRequired?: boolean;
      readonly onLog?: (line: string) => void;
    }
  ): Promise<HostedImageRecord> {
    if (this.backend.buildImage === undefined) throw unsupported(this.backend.service, "images.build");
    const built: BuiltSandboxImage =
      typeof imageOrDockerfile === "string"
        ? SandboxImageBuilder.fromDockerfile(imageOrDockerfile).build()
        : imageOrDockerfile instanceof SandboxImageBuilder
          ? imageOrDockerfile.build()
          : imageOrDockerfile;
    return this.backend.buildImage({
      name: options.name,
      ...(options.tag !== undefined ? { tag: options.tag } : {}),
      dockerfile: built.dockerfile,
      baseImage: built.baseImage,
      exposedPorts: built.exposedPorts,
      ...(options.gpuRequired !== undefined
        ? { gpuRequired: options.gpuRequired }
        : built.gpuRequired !== undefined
          ? { gpuRequired: built.gpuRequired }
          : {}),
      ...(options.warmPoolTarget !== undefined ? { warmPoolTarget: options.warmPoolTarget } : {}),
      ...(options.onLog !== undefined ? { onLog: options.onLog } : {})
    });
  }

  async list(): Promise<readonly HostedImageRecord[]> {
    if (this.backend.listImages === undefined) throw unsupported(this.backend.service, "images.list");
    return this.backend.listImages();
  }

  async get(imageId: string): Promise<HostedImageRecord> {
    if (this.backend.getImage === undefined) throw unsupported(this.backend.service, "images.get");
    return this.backend.getImage(imageId);
  }

  async tag(imageId: string, tag: string): Promise<HostedImageRecord> {
    if (this.backend.tagImage === undefined) throw unsupported(this.backend.service, "images.tag");
    return this.backend.tagImage(imageId, tag);
  }

  async warm(imageId: string, targetCount: number): Promise<HostedWarmPoolBucket> {
    if (this.backend.warmImage === undefined) throw unsupported(this.backend.service, "images.warm");
    return this.backend.warmImage(imageId, targetCount);
  }

  async delete(imageId: string): Promise<void> {
    if (this.backend.deleteImage === undefined) throw unsupported(this.backend.service, "images.delete");
    return this.backend.deleteImage(imageId);
  }

  async warmPoolStatus(): Promise<HostedWarmPoolStatus> {
    if (this.backend.getWarmPoolStatus === undefined) throw unsupported(this.backend.service, "warmPoolStatus");
    return this.backend.getWarmPoolStatus();
  }

  async configureAutoscaler(policy: HostedWarmPoolAutoscalerPolicy): Promise<HostedWarmPoolAutoscalerPolicy> {
    if (this.backend.configureWarmPoolAutoscaler === undefined) throw unsupported(this.backend.service, "configureAutoscaler");
    return this.backend.configureWarmPoolAutoscaler(policy);
  }
}

/** Alias matching founder & Python SDK ergonomics (`SandboxImage.fromBase(...)`). */
export const SandboxImage = SandboxImageBuilder;
