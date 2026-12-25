/**
 * @module provider
 *
 * {@link HostedSandboxProvider}: a {@link SandboxProvider} over any {@link HostedBackend}.
 *
 * ## Lifecycle
 *
 * One hosted sandbox per provider instance, created lazily on the first `createWorkspace` and
 * deleted by {@link HostedSandboxProvider.close}. A workspace is a directory inside that sandbox
 * (the machine-exec provider's model), so a whole conformance run costs one paid sandbox, not one
 * per case. `destroyWorkspace` removes the directory only; `close()` is what stops the billing.
 * The vendor-side TTL each factory sets is the backstop for a process that dies before `close()`.
 *
 * ## Isolation, stated honestly
 *
 * The boundary is the vendor's sandbox (a VM or container on the vendor's host), not this class.
 * Workspaces in one provider instance are NOT isolated from each other: code running in one can
 * reach a sibling's directory. Use one provider (one sandbox) per tenant.
 *
 * ## Differences from the local provider
 *
 * - `onOutput` is called once per stream after the command ends; the services' command calls do not stream here.
 * - Cancelling with `signal` stops waiting and reports `cancelled`; the program inside runs on until
 *   its own timeout, which the wrapper always sets.
 * - Sensitive-environment injection is not offered: env values travel to the vendor in the request body.
 */
import { randomBytes } from "node:crypto";
import { SandboxError } from "@omega/core";
import type {
  ArtifactFS,
  ArtifactRef,
  CollectArtifactsOptions,
  SandboxExecInput,
  SandboxExecResult,
  SandboxOutputObserver,
  SandboxProvider,
  SandboxWorkspace,
  SandboxWorkspaceSpec
} from "@omega/core";
import type { HostedBackend } from "./backend.js";
import { HostedSandboxError } from "./errors.js";
import {
  confinedRealPaths,
  filePermissions,
  deleteConfined,
  listConfined,
  readConfined,
  runPlain,
  setFilePermissions,
  writeConfined,
  type WorkspaceFileContext
} from "./files.js";
import {
  assertEnvKey,
  buildExecScript,
  globToRegExp,
  isSensitiveHostCredentialEnvName,
  parseExecOutput,
  resolveInside,
  shq,
  signalFromExit,
  truncateUtf8Bytes
} from "./shell.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const DEFAULT_MAX_COLLECT_FILES = 1000;
const INLINE_STDIN_LIMIT_BYTES = 48 * 1024;
/** Seconds added to the script's own timeout before the service gives up on the call. */
const SERVICE_DEADLINE_SLACK_SEC = 20;

/** Options for {@link createHostedSandboxProvider}. */
export interface HostedSandboxProviderOptions {
  readonly backend: HostedBackend;
  /** Directory in the sandbox that holds workspaces. Default `$HOME/omega-workspaces`. */
  readonly baseDir?: string;
  /** Used when an exec sets no `timeoutMs`. Default 30000. */
  readonly defaultTimeoutMs?: number;
  /** Used when an exec sets no `maxOutputBytes`. Default 1000000. */
  readonly maxOutputBytes?: number;
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** A {@link SandboxProvider} that runs workspaces inside one hosted sandbox. Build it with {@link createHostedSandboxProvider}. */
export class HostedSandboxProvider implements SandboxProvider {
  readonly kind: string;
  /** True when the backend cut the sandbox off from the network, so the kit's network case applies. */
  readonly supportsNetworkNone: boolean;
  readonly providerId: string;
  private readonly backend: HostedBackend;
  private readonly baseDir: string | undefined;
  private readonly defaultTimeoutMs: number;
  /** @internal The normalized default exec cap and the Sandbox adapter's upper bound. */
  readonly maxOutputBytes: number;
  private sandbox: Promise<string> | undefined;
  private pendingDeletion: Promise<string> | undefined;
  private removal: Promise<void> | undefined;
  private closed = false;
  private readonly owned = new Map<string, SandboxWorkspace>();
  private readonly destroyed = new Set<string>();

  constructor(options: HostedSandboxProviderOptions) {
    this.backend = options.backend;
    this.kind = options.backend.service;
    this.providerId = `hosted-${options.backend.service}`;
    this.supportsNetworkNone = options.backend.networkBlocked;
    this.baseDir = ownField(options, "baseDir");
    this.defaultTimeoutMs = positive(ownField(options, "defaultTimeoutMs"), DEFAULT_TIMEOUT_MS);
    this.maxOutputBytes = positive(ownField(options, "maxOutputBytes"), DEFAULT_MAX_OUTPUT_BYTES);
  }

  /** The hosted sandbox's id once it exists (for logs and cleanup checks); never a credential. */
  async sandboxId(): Promise<string> {
    if (this.closed) throw new SandboxError("invalid_workspace", `The ${this.kind} provider is closed.`);
    this.sandbox ??= this.backend.create().catch((error: unknown) => {
      this.sandbox = undefined;
      throw error;
    });
    return this.sandbox;
  }

  async createWorkspace(spec: SandboxWorkspaceSpec = {}): Promise<SandboxWorkspace> {
    const id = randomBytes(8).toString("hex");
    const prefix = (ownField(spec, "prefix") ?? "ws").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24) || "ws";
    const sandboxId = await this.sandboxId();
    const base = this.baseDir === undefined ? '"${HOME:-/tmp}/omega-workspaces"' : shq(this.baseDir);
    const dir = `${base}/${prefix}-${id}`;
    const rootDir = await runPlain(
      { backend: this.backend, sandboxId, rootDir: "/" },
      `mkdir -p ${dir} && cd ${dir} && pwd -P`,
      "create workspace"
    );
    const workspace: SandboxWorkspace = {
      id,
      rootDir,
      providerId: this.providerId,
      createdAt: new Date().toISOString(),
      ...(ownField(spec, "label") === undefined ? {} : { label: ownField(spec, "label")! })
    };
    this.owned.set(rootDir, workspace);
    try {
      const files = Object.entries(ownField(spec, "files") ?? {});
      const fileModes = ownField(spec, "fileModes") ?? {};
      const modes = new Map<string, number>();
      for (const [relative] of files) {
        const mode = Object.hasOwn(fileModes, relative) ? fileModes[relative] : undefined;
        if (mode === undefined) continue;
        if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) throw new SandboxError("invalid_workspace", `Invalid permission mode for '${relative}'.`);
        modes.set(relative, mode);
      }
      for (const [relative, content] of files) {
        await writeConfined(this.context(workspace, sandboxId), relative, typeof content === "string" ? new TextEncoder().encode(content) : content);
      }
      await setFilePermissions(this.context(workspace, sandboxId), modes);
    } catch (error) {
      await this.destroyWorkspace(workspace).catch(() => undefined);
      throw error;
    }
    return workspace;
  }

  async exec(
    workspace: SandboxWorkspace,
    input: SandboxExecInput,
    onOutput?: SandboxOutputObserver
  ): Promise<SandboxExecResult> {
    this.assertOwned(workspace); input = ownExecInput(input); // the request as the caller set it
    if (typeof input.command !== "string" || input.command.trim().length === 0) {
      throw new SandboxError("invalid_command", "exec needs a non-empty command.");
    }
    const env = childEnvironment(); // no prototype: exactly the variables put into it
    for (const name of input.envPassthrough ?? []) {
      assertEnvKey(name);
      if (isSensitiveHostCredentialEnvName(name)) {
        throw new SandboxError(
          "invalid_command",
          `Refusing to passthrough sensitive host credential environment variable: ${JSON.stringify(name)}`
        );
      }
      const value = hostVariable(name);
      if (value !== undefined) env[name] = value;
    }
    for (const [name, value] of Object.entries(input.env ?? {})) {
      assertEnvKey(name);
      env[name] = value;
    }
    const cwd = resolveInside(workspace.rootDir, input.cwd ?? ".");
    const timeoutMs = positive(input.timeoutMs, this.defaultTimeoutMs);
    const cap = positive(input.maxOutputBytes, this.maxOutputBytes);
    const argv = [input.command, ...(input.args ?? [])];
    const nonce = randomBytes(12).toString("hex");
    const sandboxId = await this.sandboxId();
    const started = Date.now();
    const aborted = (): boolean => input.signal?.aborted === true;
    if (aborted()) return this.cancelled(argv, cwd, started);

    let stdin: { base64: string } | { path: string } | undefined;
    let stdinTempPath: string | undefined;
    if (input.stdin !== undefined && input.stdin.length > 0) {
      const bytes = new TextEncoder().encode(input.stdin);
      if (bytes.length <= INLINE_STDIN_LIMIT_BYTES) {
        stdin = { base64: Buffer.from(bytes).toString("base64") };
      } else {
        const path = `/tmp/omega-stdin-${nonce}`;
        await this.backend.writeFile(sandboxId, path, bytes);
        stdinTempPath = path;
        stdin = { path };
      }
    }
    const script = buildExecScript({
      nonce,
      rootDir: workspace.rootDir,
      cwd,
      argv,
      timeoutSec: Math.ceil(timeoutMs / 1000),
      outputCapBytes: cap,
      ...(stdin === undefined ? {} : { stdin })
    });
    let run;
    let scriptRan = false;
    try {
      run = await this.backend.run(sandboxId, {
        script,
        env,
        timeoutSec: Math.ceil(timeoutMs / 1000) + SERVICE_DEADLINE_SLACK_SEC,
        ...(input.signal === undefined ? {} : { signal: input.signal })
      });
      scriptRan = true;
    } catch (error) {
      if (aborted()) return this.cancelled(argv, cwd, started);
      throw error;
    } finally {
      if (stdinTempPath !== undefined && !scriptRan && !this.closed) {
        await this.backend.run(sandboxId, { script: `rm -f -- ${shq(stdinTempPath)}`, env: {}, timeoutSec: 5 }).catch(() => undefined);
      }
    }
    const durationMs = Date.now() - started;
    const parsed = parseExecOutput(nonce, run.output);
    if (parsed?.escaped === true) {
      throw new SandboxError("path_escape", `Sandbox cwd resolves outside the workspace root: ${input.cwd ?? "."}`);
    }
    if (parsed === undefined) {
      if (run.serviceTimedOut === true) return this.result(argv, cwd, { exitCode: 124, stdout: "", stderr: "", timedOut: true, truncated: false, signal: "SIGKILL", durationMs, bytes: [0, 0] });
      throw new HostedSandboxError("spawn_failed", "api_error", this.kind, `${this.kind} returned no result for the command (service exit ${run.exitCode}).`);
    }
    const elapsedPastLimit = durationMs >= timeoutMs - 500;
    const timedOut = parsed.exitCode === 124 || (parsed.exitCode === 137 && elapsedPastLimit);
    const signal = timedOut ? (parsed.exitCode === 124 ? "SIGTERM" : "SIGKILL") : signalFromExit(parsed.exitCode);
    const truncated = parsed.stdoutBytes > cap || parsed.stderrBytes > cap;
    const stdout = truncateUtf8Bytes(parsed.stdout, cap);
    const stderr = truncateUtf8Bytes(parsed.stderr, cap);
    for (const [stream, data] of [["stdout", stdout], ["stderr", stderr]] as const) {
      if (onOutput !== undefined && data.length > 0) {
        try {
          onOutput({ stream, data });
        } catch {
          // Observation never changes execution.
        }
      }
    }
    return this.result(argv, cwd, {
      exitCode: parsed.exitCode,
      stdout,
      stderr,
      timedOut,
      truncated,
      ...(signal === undefined ? {} : { signal }),
      durationMs,
      bytes: [parsed.stdoutBytes, parsed.stderrBytes]
    });
  }

  async collectArtifacts(
    workspace: SandboxWorkspace,
    patterns: readonly string[],
    artifactFs: ArtifactFS,
    options: CollectArtifactsOptions = {}
  ): Promise<readonly ArtifactRef[]> {
    this.assertOwned(workspace);
    const maxFiles = positive(ownField(options, "maxFiles"), DEFAULT_MAX_COLLECT_FILES);
    const ctx = this.context(workspace, await this.sandboxId());
    const candidates: string[] = [];
    let tree: string[] | undefined;
    for (const pattern of patterns) {
      if (pattern.trim().length === 0) continue;
      if (pattern.includes("*") || pattern.includes("?")) {
        tree ??= (await runPlain(ctx, `find ${shq(workspace.rootDir)} -type f | head -n ${maxFiles} | LC_ALL=C sort`, "list files")).split("\n").filter(Boolean); // the walk's first maxFiles, in byte order
        const regex = globToRegExp(pattern);
        for (const file of tree) {
          if (regex.test(file.slice(workspace.rootDir.length + 1)) && !candidates.includes(file)) candidates.push(file);
        }
      } else {
        try {
          const resolved = resolveInside(workspace.rootDir, pattern);
          if (!candidates.includes(resolved)) candidates.push(resolved);
        } catch {
          // A pattern that lexically escapes matches nothing, as in the local provider.
        }
      }
    }
    const refs: ArtifactRef[] = [];
    const found = await confinedRealPaths(ctx, candidates.slice(0, maxFiles));
    // One more request, so only for a snapshot, which asks for what the files alone do not say.
    const modes = ownField(options, "onWorkspaceTree") === undefined ? [] : await filePermissions(ctx, found);
    for (const [index, real] of found.entries()) {
      const mode = modes[index];
      const relative = real.slice(workspace.rootDir.length + 1);
      refs.push(
        await artifactFs.put(await this.backend.readFile(ctx.sandboxId, real), {
          kind: "file",
          label: relative,
          metadata: {
            workspaceId: workspace.id,
            relativePath: relative,
            ...(mode === undefined ? {} : { mode }),
            ...(ownField(options, "label") === undefined || ownField(options, "label")!.length === 0 ? {} : { sourceLabel: ownField(options, "label")! })
          }
        })
      );
    }
    return refs;
  }

  async destroyWorkspace(workspace: SandboxWorkspace): Promise<void> {
    if (typeof workspace?.rootDir !== "string" || workspace.rootDir.trim().length === 0) {
      throw new SandboxError("invalid_workspace", "Workspace has no rootDir.");
    }
    const known = this.owned.get(workspace.rootDir);
    if (known === undefined) {
      // Idempotent for one this provider already destroyed; never touches a directory it did not create.
      if (this.destroyed.has(workspace.rootDir) || this.sandbox === undefined) return;
      throw new SandboxError("unsafe_destroy", `Refusing to destroy a workspace this provider did not create: ${workspace.rootDir}`);
    }
    if (known.id !== workspace.id) {
      throw new SandboxError("unsafe_destroy", `Refusing to destroy workspace with a mismatched handle: ${workspace.rootDir}`);
    }
    this.owned.delete(workspace.rootDir);
    this.destroyed.add(workspace.rootDir);
    if (this.closed) return;
    await runPlain({ backend: this.backend, sandboxId: await this.sandboxId(), rootDir: "/" }, `rm -rf -- ${shq(workspace.rootDir)}`, "destroy workspace");
  }

  /** Delete the hosted sandbox. Safe to call twice; the provider cannot be used afterwards. */
  async close(): Promise<void> {
    this.closed = true;
    this.owned.clear();
    // Separate cleanup identity keeps destroyWorkspace idempotent while deletion is pending.
    this.pendingDeletion ??= this.sandbox;
    this.sandbox = undefined;
    if (this.pendingDeletion === undefined) return;
    this.removal ??= this.pendingDeletion.then(
      (id) => this.backend.remove(id),
      () => undefined // Creation failed without returning a sandbox id; deletion errors still reject.
    ).then(() => { this.pendingDeletion = undefined; })
      .finally(() => { this.removal = undefined; });
    return this.removal;
  }

  /** File operations for the agent-tool adapter; same confinement as `exec`. */
  async files(workspace: SandboxWorkspace): Promise<{
    read(path: string): Promise<Uint8Array>;
    write(path: string, bytes: Uint8Array): Promise<void>;
    list(path: string): Promise<string[]>;
    remove(path: string): Promise<void>;
  }> {
    this.assertOwned(workspace);
    const ctx = this.context(workspace, await this.sandboxId());
    return {
      read: (path) => readConfined(ctx, path),
      write: (path, bytes) => writeConfined(ctx, path, bytes),
      list: (path) => listConfined(ctx, path),
      remove: (path) => deleteConfined(ctx, path)
    };
  }

  private context(workspace: SandboxWorkspace, sandboxId: string): WorkspaceFileContext {
    return { backend: this.backend, sandboxId, rootDir: workspace.rootDir };
  }

  private assertOwned(workspace: SandboxWorkspace): void {
    const known = this.owned.get(workspace?.rootDir);
    if (known === undefined || known.id !== workspace.id || workspace.providerId !== this.providerId) {
      throw new SandboxError("invalid_workspace", `Workspace is not owned by the ${this.kind} provider.`);
    }
  }

  private cancelled(argv: readonly string[], cwd: string, started: number): SandboxExecResult {
    return this.result(argv, cwd, { exitCode: 130, stdout: "", stderr: "", timedOut: false, truncated: false, cancelled: true, durationMs: Date.now() - started, bytes: [0, 0] });
  }

  private result(
    argv: readonly string[],
    cwd: string,
    r: { exitCode: number; stdout: string; stderr: string; timedOut: boolean; truncated: boolean; signal?: string; cancelled?: boolean; durationMs: number; bytes: [number, number] }
  ): SandboxExecResult {
    r = ownOptionCopy(r, ["exitCode", "stdout", "stderr", "timedOut", "truncated", "signal", "cancelled", "durationMs", "bytes"]); return {
      exitCode: r.exitCode,
      stdout: r.stdout,
      stderr: r.stderr,
      durationMs: r.durationMs,
      timedOut: r.timedOut,
      truncated: r.truncated,
      ...(r.signal === undefined ? {} : { signal: r.signal }),
      ...(r.cancelled === true ? { cancelled: true } : {}),
      // Command, cwd and counts only: env values never enter evidence.
      evidence: {
        command: [...argv],
        cwd,
        exitCode: r.exitCode,
        durationMs: r.durationMs,
        metadata: {
          timedOut: r.timedOut,
          truncated: r.truncated,
          stdoutBytes: r.bytes[0],
          stderrBytes: r.bytes[1],
          hostedService: this.kind,
          ...(r.signal === undefined ? {} : { signal: r.signal }),
          ...(r.cancelled === true ? { cancelled: true } : {})
        }
      }
    };
  }
}

/** Build a {@link SandboxProvider} over a hosted backend. Call `close()` when done: that deletes the hosted sandbox. */
export function createHostedSandboxProvider(options: HostedSandboxProviderOptions): HostedSandboxProvider {
  return new HostedSandboxProvider(options);
}
// PPOLL-SANDBOX-b: options, workspace specs, exec input and host variables as their owners hold them.
import { ownField } from "./own-fields.js";
import { childEnvironment, hostVariable, ownExecInput, ownOptionCopy, type EveryField } from "./own-request.js";
/**
 * Every field of {@link HostedSandboxProviderOptions} but `backend`, which the Daytona and E2B builders copy from their
 * options as the caller set them (own, class or base object), so a provider option held by a class or base counts there
 * as it does here (PPOLL-SANDBOX-b). Internal: the package index does not export it.
 */
export const HOSTED_PROVIDER_OPTION_FIELDS = ["baseDir", "defaultTimeoutMs", "maxOutputBytes"] as const satisfies readonly (keyof HostedSandboxProviderOptions)[];
const providerOptionFieldsComplete: EveryField<Omit<HostedSandboxProviderOptions, "backend">, typeof HOSTED_PROVIDER_OPTION_FIELDS> = true;
void providerOptionFieldsComplete;
