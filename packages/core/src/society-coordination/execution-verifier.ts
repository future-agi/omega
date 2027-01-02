/**
 * Headless execution-grounded verification for multi-agent societies.
 *
 * Fills the society engine's `verifyNode` slot with a verifier that executes self-contained
 * runnable code blocks (```bash/```python/```node) in a subprocess and uses the real exit code as
 * the verdict — never a model's opinion.
 *
 * Confinement defaults (fail-closed):
 * - **node**: runs in a fresh temporary directory via a confined Node runner (`reads: "sandbox-dir"`,
 *   `network: "off"`) using Node's permission model (and macOS seatbelt with network denial where
 *   available). Falls back to an isolated (`docker`/`remote`) caller sandbox; otherwise left
 *   unverified (`{ ok: true, verified: false }`).
 * - **python and bash**: outside a `docker` or `remote` caller sandbox, run only with
 *   {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV} set to `1`. Under opt-in, python runs in a fresh
 *   temp directory with write confinement (`confineShell: "required"` / Linux Landlock unattended
 *   fallback) and bash runs in the caller's sandbox after static guard inspection.
 * - **docker / remote caller sandbox**: runs after `sandbox.inspectCommand` vetting, with or without
 *   the opt-in.
 */
import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { ownField, regExpExec } from "../own-fields.js";
import { LocalSandbox } from "../sandbox.js";
import type { SandboxCommandResult, SandboxRunCommand } from "../types.js";
import {
  MACOS_SEATBELT_EXECUTABLE,
  resolveSandboxShellConfinement,
  SANDBOX_DEFAULT_HOME_SECRET_PATHS,
} from "../sandbox-shell-confinement.js";
import { redactSecretsInText } from "../secret-redaction.js";

/** Reason returned when an artifact contains no runnable fenced code block. */
export const NOTHING_RUNNABLE_REASON = "no executable artifact — unverified (not penalised)";

/**
 * The environment variable that lets a team's execution check run bash and python answers outside a
 * `docker` or `remote` sandbox: `1` on; `0`, empty or unset off; any other value is refused.
 */
export const OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV = "OMEGA_SOCIETY_VERIFY_UNCONFINED" as const;

/** The environment the opt-in is read from. */
export type VerifierEnv = Readonly<Record<string, string | undefined>>;

function verifyUnconfinedValue(env: VerifierEnv): string | undefined {
  const raw = ownField(env, OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV);
  return typeof raw === "string" ? raw.trim() : undefined;
}

/**
 * Error thrown when {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV} holds a value other than `1`, `0`,
 * empty, or unset.
 */
export class SocietyVerifyUnconfinedValueError extends RangeError {
  override readonly name = "SocietyVerifyUnconfinedValueError";
  /** The value that was refused, trimmed. */
  readonly value: string;

  constructor(value: string) {
    super(
      `${OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV} must be 1, 0, empty or unset, got ${JSON.stringify(value)}`,
    );
    this.value = value;
  }
}

function verifyUnconfinedSetting(env: VerifierEnv): boolean | SocietyVerifyUnconfinedValueError {
  const value = verifyUnconfinedValue(env);
  if (value === undefined || value === "" || value === "0") return false;
  return value === "1" ? true : new SocietyVerifyUnconfinedValueError(value);
}

/**
 * Whether {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV} is on in `env`, after trimming: `1` on; `0`,
 * empty or unset off.
 *
 * @throws SocietyVerifyUnconfinedValueError - For any other value, naming the variable and allowed values.
 */
export function resolveSocietyVerifyUnconfined(env: VerifierEnv = process.env): boolean {
  const setting = verifyUnconfinedSetting(env);
  if (setting instanceof SocietyVerifyUnconfinedValueError) throw setting;
  return setting;
}

/**
 * Startup notice for {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV}, or undefined when nothing needs
 * to be announced (`0`, empty or unset). Never throws.
 */
export function societyVerifyUnconfinedNotice(env: VerifierEnv = process.env): string | undefined {
  const setting = verifyUnconfinedSetting(env);
  if (setting === false) return undefined;
  if (setting instanceof SocietyVerifyUnconfinedValueError) {
    return `⚠ ${setting.message}: a team run that would check its answers fails until you change it.`;
  }
  const homes = [...SANDBOX_DEFAULT_HOME_SECRET_PATHS];
  const kernelDenied = `the home folders ${homes.slice(0, -1).join(", ")} and ${homes[homes.length - 1] ?? ""}`;
  return (
    `⚠ ${OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV}=1: a team's execution check runs the bash and python answers team members write, with no approval. ` +
    "They get only PATH, HOME and the temp variables of your environment, and they have network. " +
    `bash runs in this workspace: it can read any file you can (on macOS the kernel denies ${kernelDenied}, unless OMEGA_SHELL_CONFINEMENT=off) ` +
    "and write the workspace and temp folders " +
    "(anywhere you can where the shell is not kernel-confined: on Linux, or with OMEGA_SHELL_CONFINEMENT=off). " +
    "python runs on macOS only, in a temp folder of its own: it can read any file you can and write only there and in the temp folders. " +
    "node answers still run only confined (where the host can hold that): they read only their own folder and have no network."
  );
}

/** Coarse verdict class for downstream gating (e.g. what a shared brain persists). */
export type VerdictClass = "passed" | "failed" | "unverifiable";

/**
 * Classify a verifyNode verdict for memory-gating: a runnable artifact that ran cleanly is `passed`
 * (worth persisting as execution-verified); one that ran and failed is `failed` (must NOT pollute
 * memory); a non-runnable or unrun artifact is `unverifiable` (persist only as a soft prior).
 */
export function classifyVerdict(verdict: {
  readonly ok: boolean;
  readonly reason?: string;
  readonly verified?: boolean;
}): VerdictClass {
  if (ownField(verdict, "verified") === false) return "unverifiable";
  if (ownField(verdict, "ok") !== true) return "failed";
  const reason = ownField(verdict, "reason");
  return (typeof reason === "string" ? reason : "").toLowerCase().includes("unverified")
    ? "unverifiable"
    : "passed";
}

/** Supported runnable artifact languages for confined society execution verification. */
export type RunnableLang = "bash" | "python" | "node";

/** Extracted runnable code fence with detected language and source body. */
export interface RunnableBlock {
  readonly lang: RunnableLang;
  readonly code: string;
}

const FENCE = /```([A-Za-z0-9_+-]*)\r?\n([\s\S]*?)```/g;

function normalizeLang(tag: string): RunnableLang | undefined {
  const t = tag.trim().toLowerCase();
  if (t === "bash" || t === "sh" || t === "shell" || t === "zsh") return "bash";
  if (t === "python" || t === "py" || t === "python3") return "python";
  if (t === "node" || t === "js" || t === "javascript" || t === "mjs") return "node";
  return undefined;
}

/** The FIRST self-contained runnable fenced block in the artifact, or undefined. Pure. */
export function extractRunnableBlock(artifact: string): RunnableBlock | undefined {
  FENCE.lastIndex = 0;
  let m: RegExpExecArray | null = regExpExec(FENCE, artifact);
  while (m !== null) {
    const lang = normalizeLang(m[1] ?? "");
    const code = (m[2] ?? "").replaceAll("\r\n", "\n").trim();
    if (lang !== undefined && code.length > 0) return { lang, code };
    m = regExpExec(FENCE, artifact);
  }
  return undefined;
}

/** Minimal sandbox surface (matches core Sandbox.run) so the verifier is testable with a fake. */
export interface VerifierSandbox {
  readonly mode?: string;
  run(command: {
    command: string;
    args?: string[];
    timeoutMs?: number;
  }): Promise<{ exitCode: number; stdout?: string; stderr?: string; timedOut?: boolean }>;
  inspectCommand?(command: { command: string; args?: string[] }): Promise<{
    readonly refusal?: string;
    readonly unresolved: readonly { readonly factor: string; readonly detail: string }[];
  }>;
}

/** Structured outcome returned after verifying a society artifact in a confined sandbox. */
export interface ExecutionVerdict {
  readonly ok: boolean;
  readonly reason?: string;
  readonly verified?: boolean;
}

/** Confinement report queried from a confined Node runner before executing model-written code. */
export interface VerifierNodeConfinement {
  readonly reads: "sandbox-dir" | "all-but-protected" | "unconfined";
  readonly network: "off" | "on";
}

/** Minimal confined runner interface used to execute a single node snippet in its scratch directory. */
export interface VerifierNodeSandbox {
  confinement(signal?: AbortSignal): Promise<VerifierNodeConfinement>;
  run(command: SandboxRunCommand): Promise<SandboxCommandResult>;
}

/** Minimal scratch sandbox surface for opt-in confined python execution. */
export interface VerifierPythonSandbox {
  describeConfinement(): { readonly shell: { readonly writeConfinement: string } };
  run(command: SandboxRunCommand): Promise<SandboxCommandResult>;
}

/** How {@link createExecutionVerifier} decides what it runs and how it formats diagnostics. */
export interface ExecutionVerifierOptions {
  readonly env?: VerifierEnv | undefined;
  readonly notice?: ((text: string) => void) | undefined;
  readonly nodeSandbox?: ((root: string) => VerifierNodeSandbox) | undefined;
  readonly createPythonSandbox?: ((root: string) => VerifierPythonSandbox) | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly hasExecutable?: ((candidate: string) => boolean) | undefined;
  readonly maskErrorText?: ((error: unknown, fallback: string) => string) | undefined;
  readonly formatStderr?: ((stderr: string | undefined) => string) | undefined;
  readonly resolveConfinement?: typeof resolveSandboxShellConfinement | undefined;
}

/** How long a snippet may run. */
const SNIPPET_TIMEOUT_MS = 30_000;

/** The file a node block is written to in its folder. */
const NODE_SNIPPET = "snippet.mjs";

const HEADLESS_NODE_PROTECTED_HOME_PATHS: readonly string[] = Object.freeze([
  ...SANDBOX_DEFAULT_HOME_SECRET_PATHS,
  ".netrc",
  ".docker",
  ".kube",
  ".git-credentials",
  ".config/gh",
  ".npmrc",
  ".pypirc",
  ".azure",
]);

const SEATBELT_DENY_NETWORK = "(deny network*)";

const NODE_PERMISSION_PROBE =
  "const p=process.permission;process.stdout.write(JSON.stringify([process.versions.node," +
  'process.allowedNodeEnvironmentFlags.has("--allow-net")&&p!==undefined&&p.has("net")===false]))';

function isSafeRelativeScript(args: readonly string[] | undefined): args is readonly [string] {
  if (args === undefined || args.length !== 1) return false;
  const script = args[0];
  return (
    script !== undefined &&
    script.length > 0 &&
    !script.startsWith("-") &&
    !path.isAbsolute(script) &&
    path.win32.parse(script).root === "" &&
    !script.split(/[\\/]/u).includes("..")
  );
}

/**
 * Default zero-CLI-dependency confined Node runner for standalone `@omega/core` callers.
 * Enforces `inheritEnv: false`, Node's `--permission --allow-fs-read=<root>`, and macOS seatbelt
 * with `(deny network*)` where available. Refuses execution unless `reads === "sandbox-dir"` and
 * `network === "off"`.
 */
export function createHeadlessConfinedNodeSandbox(root: string): VerifierNodeSandbox {
  const realRoot = (() => {
    try {
      return realpathSync(root);
    } catch {
      return path.resolve(root);
    }
  })();

  const inner = new LocalSandbox({
    mode: "local",
    root: realRoot,
    confineShell: "off",
    inheritEnv: false,
  });

  const kernelPlan = () => {
    const home = homedir();
    const protectedPaths =
      home === "" ? [] : HEADLESS_NODE_PROTECTED_HOME_PATHS.map((entry) => path.join(home, entry));
    const plan = resolveSandboxShellConfinement({
      root: realRoot,
      mode: "auto",
      ...(home !== "" ? { homeDirectory: home } : {}),
      protectedPaths,
    });
    const profile =
      plan.active && plan.mechanism === "macos-seatbelt" && plan.profile !== undefined
        ? `${plan.profile}\n${SEATBELT_DENY_NETWORK}`
        : undefined;
    return { kernelApplied: profile !== undefined, profile };
  };

  const permissionArgs = (): readonly string[] => ["--permission", `--allow-fs-read=${realRoot}`];

  const nodeExecutable = "node";
  let cached: Promise<VerifierNodeConfinement> | undefined;

  const spawnNode = (
    command: SandboxRunCommand,
    nodeArgs: readonly string[],
  ): Promise<SandboxCommandResult> => {
    const { profile } = kernelPlan();
    return inner.run(
      profile !== undefined
        ? {
            ...command,
            command: MACOS_SEATBELT_EXECUTABLE,
            args: ["-p", profile, nodeExecutable, ...nodeArgs],
          }
        : { ...command, command: nodeExecutable, args: [...nodeArgs] },
    );
  };

  const ask = async (
    signal: AbortSignal | undefined,
  ): Promise<{ readonly version: string; readonly refusesNetwork: boolean } | undefined> => {
    const result = await spawnNode(
      { command: "node", timeoutMs: 10_000, ...(signal !== undefined ? { signal } : {}) },
      [...permissionArgs(), "-e", NODE_PERMISSION_PROBE],
    );
    if (result.cancelled === true) {
      throw new Error("the headless confined node sandbox probe was stopped");
    }
    try {
      const parsed = result.exitCode === 0 ? (JSON.parse(result.stdout) as unknown) : undefined;
      if (Array.isArray(parsed) && typeof parsed[0] === "string") {
        return { version: parsed[0], refusesNetwork: parsed[1] === true };
      }
    } catch {
      // No permission model or unreadable probe output -> fail closed.
    }
    return undefined;
  };

  const probe = async (signal: AbortSignal | undefined): Promise<VerifierNodeConfinement> => {
    const { kernelApplied } = kernelPlan();
    const nodePermission = await ask(signal);
    const reads: VerifierNodeConfinement["reads"] =
      nodePermission !== undefined
        ? "sandbox-dir"
        : kernelApplied
          ? "all-but-protected"
          : "unconfined";
    const network: VerifierNodeConfinement["network"] =
      kernelApplied || nodePermission?.refusesNetwork === true ? "off" : "on";
    return { reads, network };
  };

  const confinement = (signal?: AbortSignal): Promise<VerifierNodeConfinement> => {
    if (cached === undefined) {
      const attempt = probe(signal);
      cached = attempt;
      void attempt.then(
        (found) => {
          if (found.reads !== "sandbox-dir") cached = undefined;
        },
        () => {
          cached = undefined;
        },
      );
    }
    return cached;
  };

  return {
    confinement,
    async run(command) {
      if (command.command !== "node" || !isSafeRelativeScript(command.args)) {
        throw new Error(
          `The confined node verifier runs only node <script in its folder>, not: ${[command.command, ...(command.args ?? [])].join(" ").slice(0, 200)}`,
        );
      }
      const found = await confinement(command.signal);
      if (found.reads !== "sandbox-dir" || found.network !== "off") {
        throw new Error(
          `Refused to run node verification snippet without full confinement (reads=${found.reads}, network=${found.network})`,
        );
      }
      return spawnNode(command, [...permissionArgs(), ...command.args]);
    },
  };
}

function createDefaultPythonSandbox(dir: string): VerifierPythonSandbox {
  const required = new LocalSandbox({ mode: "local", root: dir, confineShell: "required" });
  const { shell } = required.describeConfinement();
  return shell.mechanism === "linux-landlock" && shell.mountNamespace?.enforced === false
    ? new LocalSandbox({ mode: "local", root: dir, confineShell: "auto", unattended: true })
    : required;
}

function defaultMaskErrorText(_error: unknown, fallback: string): string {
  return redactSecretsInText(fallback);
}

function defaultFormatStderr(stderr: string | undefined): string {
  const line = redactSecretsInText(stderr ?? "")
    .trim()
    .split("\n")
    .filter((l) => l.length > 0)
    .pop();
  if (line === undefined) return "";
  return `: ${line.length <= 160 ? line : line.slice(0, 160)}`;
}

async function runNodeConfined(
  block: RunnableBlock,
  makeRunner: (root: string) => VerifierNodeSandbox,
  maskErrorText: (error: unknown, fallback: string) => string,
  formatStderr: (stderr: string | undefined) => string,
): Promise<ExecutionVerdict | undefined> {
  let dir: string | undefined;
  try {
    dir = await mkdtemp(path.join(tmpdir(), "omega-verify-"));
    await writeFile(path.join(dir, NODE_SNIPPET), block.code, "utf8");
    const confinedRunner = makeRunner(dir);
    const found = await confinedRunner.confinement();
    if (ownField(found, "reads") !== "sandbox-dir" || ownField(found, "network") !== "off") {
      return undefined;
    }
    const res = await confinedRunner.run({
      command: "node",
      args: [NODE_SNIPPET],
      timeoutMs: SNIPPET_TIMEOUT_MS,
    });
    if (ownField(res, "timedOut") === true) {
      return {
        ok: false,
        reason: `execution FAILED (node, timed out after ${SNIPPET_TIMEOUT_MS}ms)`,
      };
    }
    const exitCode = ownField(res, "exitCode");
    return exitCode === 0
      ? {
          ok: true,
          reason: "execution passed (node, exit 0, confined: reads only its folder, no network)",
        }
      : {
          ok: false,
          reason: `execution FAILED (node, exit ${String(exitCode)})${formatStderr(ownField(res, "stderr"))}`,
        };
  } catch (err) {
    return {
      ok: false,
      verified: false,
      reason: maskErrorText(
        err,
        `node block could not be run confined — unverified (not run): ${err instanceof Error ? err.message : String(err)}`,
      ),
    };
  } finally {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
}

async function runSnippetConfined(
  block: RunnableBlock,
  makePythonSandbox: (root: string) => VerifierPythonSandbox,
  maskErrorText: (error: unknown, fallback: string) => string,
  formatStderr: (stderr: string | undefined) => string,
): Promise<ExecutionVerdict> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-verify-"));
  try {
    const file = "snippet.py";
    await writeFile(path.join(dir, file), block.code, "utf8");
    const scratch = makePythonSandbox(dir);
    if (scratch.describeConfinement().shell.writeConfinement !== "enforced") {
      return { ...UNCONFINED_HOST_VERDICT };
    }
    const res = await scratch.run({
      command: "python3",
      args: [file],
      timeoutMs: SNIPPET_TIMEOUT_MS,
    });
    if (ownField(res, "timedOut") === true) {
      return {
        ok: false,
        reason: `execution FAILED (${block.lang}, timed out after ${SNIPPET_TIMEOUT_MS}ms)`,
      };
    }
    const exitCode = ownField(res, "exitCode");
    return exitCode === 0
      ? {
          ok: true,
          reason: `execution passed (${block.lang}, exit 0, opt-in: reads and network not confined)`,
        }
      : {
          ok: false,
          reason: `execution FAILED (${block.lang}, exit ${String(exitCode)})${formatStderr(ownField(res, "stderr"))}`,
        };
  } catch (err) {
    return {
      ok: false,
      verified: false,
      reason: maskErrorText(
        err,
        `${block.lang} block could not be run confined — unverified (not run): ${err instanceof Error ? err.message : String(err)}`,
      ),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The verdict for a python/node block on a host that cannot confine it and a caller sandbox that is not isolated. */
const UNCONFINED_HOST_VERDICT: ExecutionVerdict = {
  ok: true,
  verified: false,
  reason: "not run: this host cannot confine python/node; the answer is unverified",
};

/** The verdict for a bash or python block that only {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV} would run. */
function optInVerdict(lang: "bash" | "python"): ExecutionVerdict {
  return {
    ok: true,
    verified: false,
    reason: `not run: ${lang} answers run only with ${OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV}=1, because their reads and network cannot be confined; the answer is unverified`,
  };
}

function hostConfinesSnippets(
  platform: NodeJS.Platform | undefined,
  hasExecutable: ((candidate: string) => boolean) | undefined,
  resolveConfinement: typeof resolveSandboxShellConfinement,
): boolean {
  try {
    return resolveConfinement({
      root: tmpdir(),
      mode: "required",
      ...(platform !== undefined ? { platform } : {}),
      ...(hasExecutable !== undefined ? { hasExecutable } : {}),
    }).active;
  } catch {
    return true;
  }
}

function sandboxModeOf(sandbox: VerifierSandbox): string | undefined {
  const mode = ownField(sandbox, "mode");
  return typeof mode === "string" ? mode : undefined;
}

function isIsolated(sandbox: VerifierSandbox): boolean {
  const mode = sandboxModeOf(sandbox);
  return mode === "docker" || mode === "remote";
}

async function runSnippetInIsolatedSandbox(
  block: RunnableBlock,
  sandbox: VerifierSandbox,
  maskErrorText: (error: unknown, fallback: string) => string,
  formatStderr: (stderr: string | undefined) => string,
): Promise<ExecutionVerdict> {
  const mode = sandboxModeOf(sandbox);
  if (mode !== "docker" && mode !== "remote") return { ...UNCONFINED_HOST_VERDICT };
  const command = commandFor(block);
  if (typeof ownField(sandbox, "inspectCommand") !== "function") {
    return {
      ok: false,
      verified: false,
      reason: "sandbox cannot be inspected — unverified (not run)",
    };
  }
  let refusal: string | undefined;
  try {
    const inspected = await sandbox.inspectCommand!(command);
    const rawRefusal = ownField(inspected, "refusal");
    refusal = typeof rawRefusal === "string" ? rawRefusal : undefined;
  } catch {
    return {
      ok: false,
      verified: false,
      reason: "guard could not inspect the block — unverified (not run)",
    };
  }
  if (refusal !== undefined) {
    return {
      ok: false,
      verified: false,
      reason: `blocked by sandbox policy — unverified (not run): ${refusal}`,
    };
  }
  try {
    const res = await sandbox.run({ ...command, timeoutMs: SNIPPET_TIMEOUT_MS });
    if (ownField(res, "timedOut") === true) {
      return {
        ok: false,
        reason: `execution FAILED (${block.lang}, timed out after ${SNIPPET_TIMEOUT_MS}ms, in the ${mode} sandbox)`,
      };
    }
    const exitCode = ownField(res, "exitCode");
    return exitCode === 0
      ? { ok: true, reason: `execution passed (${block.lang}, exit 0, in the ${mode} sandbox)` }
      : {
          ok: false,
          reason: `execution FAILED (${block.lang}, exit ${String(exitCode)}, in the ${mode} sandbox)${formatStderr(ownField(res, "stderr"))}`,
        };
  } catch (err) {
    return {
      ok: false,
      verified: false,
      reason: maskErrorText(
        err,
        `${block.lang} block could not be run in the ${mode} sandbox — unverified (not run): ${err instanceof Error ? err.message : String(err)}`,
      ),
    };
  }
}

function commandFor(block: RunnableBlock): { command: string; args: string[] } {
  switch (block.lang) {
    case "bash":
      return { command: "sh", args: ["-c", block.code] };
    case "python":
      return { command: "python3", args: ["-c", block.code] };
    case "node":
      return { command: "node", args: ["-e", block.code] };
  }
}

/**
 * Build a `verifyNode`-shaped verifier that executes a runnable artifact and verdicts on the exit
 * code. Non-runnable artifacts pass through as honestly unverified.
 *
 * @throws SocietyVerifyUnconfinedValueError - When {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV} in
 * `options.env` (default `process.env`) is not `1`, `0`, empty or unset.
 */
export function createExecutionVerifier(
  sandbox: VerifierSandbox,
  options: ExecutionVerifierOptions = {},
): (input: {
  readonly goal: string;
  readonly artifact: string;
  readonly nodeId: string;
  readonly depthRemaining: number;
}) => Promise<ExecutionVerdict> {
  const hasOptions = options !== undefined && options !== null && typeof options === "object";
  const env = (hasOptions ? ownField(options, "env") : undefined) ?? process.env;
  const noticeHook = hasOptions ? ownField(options, "notice") : undefined;
  const makeNodeRunner =
    (hasOptions ? ownField(options, "nodeSandbox") : undefined) ??
    ((root: string) => createHeadlessConfinedNodeSandbox(root));
  const makePythonSandbox =
    (hasOptions ? ownField(options, "createPythonSandbox") : undefined) ??
    createDefaultPythonSandbox;
  const platform = hasOptions ? ownField(options, "platform") : undefined;
  const hasExecutable = hasOptions ? ownField(options, "hasExecutable") : undefined;
  const maskErrorText =
    (hasOptions ? ownField(options, "maskErrorText") : undefined) ?? defaultMaskErrorText;
  const formatStderr =
    (hasOptions ? ownField(options, "formatStderr") : undefined) ?? defaultFormatStderr;
  const resolveConfinement =
    (hasOptions ? ownField(options, "resolveConfinement") : undefined) ??
    resolveSandboxShellConfinement;

  const unconfined = resolveSocietyVerifyUnconfined(env);
  const notice = societyVerifyUnconfinedNotice(env);
  if (notice !== undefined) noticeHook?.(notice);

  let hostConfines: boolean | undefined;
  const hostConfinesPython = (): boolean =>
    (hostConfines ??= hostConfinesSnippets(platform, hasExecutable, resolveConfinement));

  return async (input) => {
    const rawArtifact = ownField(input, "artifact");
    const artifact = typeof rawArtifact === "string" ? rawArtifact : "";
    const block = artifact
      .split("\n---\n")
      .reverse()
      .map(extractRunnableBlock)
      .find((b) => b !== undefined);
    if (block === undefined) {
      return { ok: true, verified: false, reason: NOTHING_RUNNABLE_REASON };
    }
    if (block.lang === "node") {
      return (
        (await runNodeConfined(block, makeNodeRunner, maskErrorText, formatStderr)) ??
        runSnippetInIsolatedSandbox(block, sandbox, maskErrorText, formatStderr)
      );
    }
    if (block.lang === "python") {
      if (isIsolated(sandbox)) {
        return runSnippetInIsolatedSandbox(block, sandbox, maskErrorText, formatStderr);
      }
      if (unconfined && hostConfinesPython()) {
        return runSnippetConfined(block, makePythonSandbox, maskErrorText, formatStderr);
      }
      return hostConfinesPython() ? optInVerdict("python") : { ...UNCONFINED_HOST_VERDICT };
    }
    if (!unconfined && !isIsolated(sandbox)) return optInVerdict("bash");
    const command = commandFor(block);
    if (typeof ownField(sandbox, "inspectCommand") !== "function") {
      return {
        ok: false,
        verified: false,
        reason: "sandbox cannot be inspected — unverified (not run)",
      };
    }
    let inspection: {
      readonly refusal?: string;
      readonly unresolved: readonly { readonly factor: string }[];
    };
    try {
      inspection = await sandbox.inspectCommand!(command);
    } catch {
      return {
        ok: false,
        verified: false,
        reason: "guard could not inspect the block — unverified (not run)",
      };
    }
    const refusal = ownField(inspection, "refusal");
    if (refusal !== undefined) {
      return {
        ok: false,
        verified: false,
        reason: `blocked by sandbox policy — unverified (not run): ${refusal}`,
      };
    }
    const unresolvedList = ownField(inspection, "unresolved");
    const unresolved = Array.isArray(unresolvedList) ? unresolvedList[0] : undefined;
    if (unresolved !== undefined) {
      return {
        ok: false,
        verified: false,
        reason: `not statically checkable (${unresolved.factor}) — unverified (not run)`,
      };
    }
    try {
      const res = await sandbox.run(command);
      const exitCode = ownField(res, "exitCode");
      return exitCode === 0
        ? { ok: true, reason: `execution passed (${block.lang}, exit 0)` }
        : { ok: false, reason: `execution FAILED (${block.lang}, exit ${String(exitCode)})` };
    } catch (err) {
      return {
        ok: false,
        reason: maskErrorText(
          err,
          `execution error: ${err instanceof Error ? err.message : String(err)}`,
        ),
      };
    }
  };
}
