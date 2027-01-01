import os from "node:os";
import path from "node:path"; import { omegaToolCallEnv } from "./tool-call-ancestry.js"; import { chatOwnShellOnHost, type ChatOwnShell } from "./sandbox-start-line.js"; import type { ChatCommandIo } from "./types.js";
import type { ChatShellEnvironmentConfig } from "./config.js";
import {
  classifyProtectedPath,
  describeSandboxNetworkNoneHost,
  resolveSandboxNetworkConfinement,
  SANDBOX_NETWORK_NONE_HOST_PROTOCOL,
  LocalSandbox, SANDBOX_DEFAULT_HOME_SECRET_PATHS,
  type LocalSandboxPolicy,
  type SandboxAntiLeakPolicy,
  type SandboxConfinementReport,
  type SandboxNetworkNoneHostInput,
  type SandboxNetworkNoneHostReport,
  type SandboxShellConfinementMode,
  type SandboxTempDirectoryReport
} from "@omega/core";

export const CHAT_DENIED_COMMANDS: readonly string[] = ["rm", "sudo", "shutdown", "reboot", "mkfs", "dd"];
export const CHAT_FORBIDDEN_PATHS: readonly string[] = [".git", ".env", ".ssh", "secrets", ".omega"]; /** The names protected at any depth. The others count at the root only: a `secrets` folder further down is often ordinary source code, a project loads its other env files (`.env.local`, `packages/api/.env`) in everyday commands, and a package has an `.omega` of its own. */ export const CHAT_FORBIDDEN_NAMES: readonly string[] = [".ssh"]; /** The names that may be read at any depth and never written: a nested repository, a submodule or a worktree has a `.git` of its own. */ export const CHAT_READ_ONLY_NAMES: readonly string[] = [".git"];

/** Credential stores (directories and single files) under the user's home that chat never reads or writes (shell and file tools): the list core's kernel denies. */
export const CHAT_HOME_SECRET_DIRS: readonly string[] = SANDBOX_DEFAULT_HOME_SECRET_PATHS;

function chatHomeSecretPaths(): string[] {
  const home = os.homedir();
  return home === "" ? [] : CHAT_HOME_SECRET_DIRS.map((entry) => path.join(home, entry));
}

/**
 * Omega's own credential/state vault directories (`~/.omega` and `$OMEGA_HOME` when set).
 * Always included in chat's forbidden paths (unless the workspace itself resides inside the vault
 * path) so a shell command cannot exfiltrate `auth.json`, `connect.json`, or stored API keys from
 * Omega's own home directory.
 */
export function chatOmegaVaultPaths(
  workspaceRoot?: string,
  env: Record<string, string | undefined> = process.env
): string[] {
  const paths = new Set<string>();
  const resolvedRoot = workspaceRoot !== undefined ? path.resolve(workspaceRoot) : undefined;
  const addIfOutsideWorkspace = (candidate: string): void => {
    const resolved = path.resolve(candidate);
    if (
      resolvedRoot !== undefined
      && (resolvedRoot === resolved || resolvedRoot.startsWith(`${resolved}${path.sep}`))
    ) {
      return;
    }
    paths.add(resolved);
  };
  const home = os.homedir();
  if (home !== "") {
    addIfOutsideWorkspace(path.join(home, ".omega"));
    addIfOutsideWorkspace(path.join(home, ".config", "omega"));
  }
  const omegaHome = env["OMEGA_HOME"]?.trim();
  if (omegaHome !== undefined && omegaHome.length > 0) {
    addIfOutsideWorkspace(omegaHome);
  }
  const xdgConfigHome = env["XDG_CONFIG_HOME"]?.trim();
  if (xdgConfigHome !== undefined && xdgConfigHome.length > 0) {
    addIfOutsideWorkspace(path.join(xdgConfigHome, "omega"));
  }
  return [...paths];
}

function isChatHomeSecretPath(entry: string): boolean {
  // Both homes count, as in core: `$HOME` and the account's own, so overriding HOME changes neither answer.
  const homes = new Set<string>([os.homedir()]);
  try {
    homes.add(os.userInfo().homedir);
  } catch {
    // No passwd entry (a container's arbitrary uid).
  }
  return [...homes].some((home) => home !== "" && CHAT_HOME_SECRET_DIRS.some((dir) => path.join(home, dir) === entry));
}

// TEXTUAL command-token blocking is DISABLED (2026-07-14). It substring-scanned the whole command line
// for these tokens, so BENIGN commands were falsely blocked: `.git` matches `.gitignore`, `.env` matches
// `.env.example`, and ANY path/word containing `.omega` (e.g. `comparisons/omega/...`) tripped it — the
// user's `for r in omega hermes-agent; do echo ...` got blocked referencing a protected token. Real
// protection stays intact via forbiddenPaths, which the file tools AND the sandbox's path-candidate
// resolver enforce against ACTUAL resolved paths (not free-text) — so `cat .env` is still caught, while
// `cat .env.example` / `.gitignore` / an `.omega`-containing repo path are no longer false-flagged.
// Benchmark isolation adds back only the tokens it truly needs (e.g. `.swebench-env`) on top of this.
export const CHAT_FORBIDDEN_COMMAND_TOKENS: readonly string[] = [];

/**
 * Operator override for OS-level shell confinement. Chat defaults to `auto` because the TUI runs on
 * a real machine and its own `/sandbox` receipt advertises workspace roots; without confinement a
 * shell command could write anywhere while `file_write` refused the same path. `off` is available
 * for a workflow that genuinely needs to write outside the workspace (a global toolchain cache) —
 * and the choice is published in the `/sandbox` receipt either way, never silently assumed.
 */
export const CHAT_SHELL_CONFINEMENT_ENV_VAR = "OMEGA_SHELL_CONFINEMENT";

/**
 * Operator escape hatch for the kernel read-deny on a SECRET protected path (`.ssh`, or a custom
 * entry a policy adds). Naming one here restores its reads while keeping it unwritable, short of
 * turning confinement off entirely. `.env` and `secrets/` need no entry: they are toolchain config,
 * which programs the toolchain starts (vite, vitest, dotenv) can already read, and a secret git
 * already tracks is readable automatically. Comma- or space-separated; only secret protected paths
 * apply, the choice is published in the `/sandbox` receipt, and so is every entry that had no
 * effect ({@link ignoredChatKernelReadablePaths}).
 */
export const CHAT_SHELL_KERNEL_READABLE_ENV_VAR = "OMEGA_SHELL_KERNEL_READABLE";

/** Comma- or space-separated names of credentials the chat shell may receive. Values come from the
 * launch environment or the governed 0600 secret store; no other host variables are forwarded. */
export const CHAT_SHELL_SECRET_ENV_VAR = "OMEGA_CHAT_SECRET_ENV";

const CHAT_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

export function resolveChatSecretEnvNames(
  env: Record<string, string | undefined> = process.env
): readonly string[] {
  return [...new Set((env[CHAT_SHELL_SECRET_ENV_VAR] ?? "")
    .split(/[,\s]+/u)
    .map((entry) => entry.trim())
    .filter((entry) => regExpTest(CHAT_ENV_NAME, entry)))];
}

export function resolveChatShellConfinement(
  env: Record<string, string | undefined> = process.env
): SandboxShellConfinementMode {
  const word = env[CHAT_SHELL_CONFINEMENT_ENV_VAR]?.trim().toLowerCase() ?? "";
  if (word === "") return "auto";
  // Whoever sets a switch for safety and mistypes it must not get less than was asked for: "requried" is closed.
  return word === "off" || word === "auto" ? word : "required";
}

/**
 * What a person is told at the start when a word for the confinement of the shell names no mode: one in the managed settings
 * ({@link managedSettingsNotice}), or `OMEGA_SHELL_CONFINEMENT` where it decides the mode and neither the managed settings nor
 * `chosen` (a flag, a permission profile) do. Undefined when all is understood. One line, whatever the value holds.
 * `saysManaged` is false where the start of a chat has named the managed settings itself (managed-launch-policy.ts).
 */
export function unknownShellConfinementNotice(
  env: Record<string, string | undefined> = process.env,
  chosen?: SandboxShellConfinementMode,
  saysManaged = true
): string | undefined {
  const managed = saysManaged ? managedSettingsNotice(env as NodeJS.ProcessEnv) : undefined;
  const word = env[CHAT_SHELL_CONFINEMENT_ENV_VAR]?.trim() ?? "";
  if (word === "" || ["auto", "required", "off"].includes(word.toLowerCase())) return managed;
  if (chosen !== undefined || loadManagedSettings(env as NodeJS.ProcessEnv).settings.sandbox?.confineShell !== undefined) return managed;
  const shown = maskEchoedSpan(word).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?").slice(0, 60);
  return `${managed === undefined ? "" : `${managed} `}${CHAT_SHELL_CONFINEMENT_ENV_VAR} is set to "${shown}", which Omega does not know. Use auto, required or off. ` +
    "Until then it counts as required: where this computer cannot confine a command, no command runs.";
}

/** Secret protected paths the operator downgraded to write-only, parsed from the environment. */
export function resolveChatKernelReadablePaths(
  env: Record<string, string | undefined> = process.env
): readonly string[] {
  return (env[CHAT_SHELL_KERNEL_READABLE_ENV_VAR] ?? "")
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

/**
 * The `OMEGA_SHELL_KERNEL_READABLE` entries that had no effect, and why — only a secret protected
 * path is downgraded — so `/sandbox` says so instead of letting the operator believe it applied.
 */
export function ignoredChatKernelReadablePaths(
  root: string,
  requested: readonly string[] = resolveChatKernelReadablePaths()
): { readonly entry: string; readonly reason: string }[] {
  return [...new Set(requested)].flatMap((entry) => {
    // A home credential store (absolute path) is a secret protected path the kernel denies: naming it downgrades it to write-only.
    if (isChatHomeSecretPath(entry)) return [];
    if (!CHAT_FORBIDDEN_PATHS.includes(entry)) return [{ entry, reason: "not a protected path" }];
    const kernelClass = classifyProtectedPath(entry, root);
    if (kernelClass === "secret") return [];
    return [{ entry, reason: kernelClass === "toolchain-config" ? "toolchain config, already readable" : "history/state, already readable" }];
  });
}

export interface ChatSandboxPolicyOptions {
  readonly confineShell?: SandboxShellConfinementMode;
  /** Project-selected venv/conda directory or BASH_ENV file for every chat shell command. */
  readonly shellEnvironment?: ChatShellEnvironmentConfig;
  /** Absolute paths a confined command may write to on top of the workspace and scratch dirs. */
  readonly extraWritablePaths?: readonly string[];
  /** Secret protected paths to downgrade to write-only (reads restored). */
  readonly kernelReadableProtectedPaths?: readonly string[];
  /** The project whose folder for build caches the commands use, for a copy of it that Omega made. Default: the root. */
  readonly cachesOf?: string;
  /** Treat Git's current ignored paths as protected from writes. */
  readonly protectIgnoredPaths?: boolean;
  /** Explicit credential names to pass to chat shell commands. */
  readonly secretEnv?: readonly string[];
  /** A person is asked about every command here: the git commands of an ordinary day may change the repository once they said yes. */ readonly gitWork?: boolean; /** Stable per-lane variables inherited by every command in an isolated lane. */
  readonly laneEnvironment?: Readonly<Record<string, string>>;
}

/** Resolve the configured project environment into the minimal variables a shell needs. */
export function resolveChatShellEnvironment(
  root: string,
  config: ChatShellEnvironmentConfig | undefined,
  hostPath: string | undefined = process.env.PATH
): { readonly path: string; readonly env: Readonly<Record<string, string>> } | undefined {
  if (config === undefined) return undefined;
  const configuredPath = config.path ?? (config.kind === "venv" ? ".venv" : undefined);
  if (configuredPath === undefined || configuredPath.trim().length === 0) return undefined;
  const resolvedPath = path.resolve(root, configuredPath);
  if (config.kind === "bash-env") {
    return { path: resolvedPath, env: { BASH_ENV: resolvedPath } };
  }
  const bin = path.join(resolvedPath, process.platform === "win32" ? "Scripts" : "bin");
  const effectivePath = [bin, hostPath].filter((entry): entry is string => entry !== undefined && entry.length > 0).join(path.delimiter);
  return {
    path: resolvedPath,
    env: {
      PATH: effectivePath,
      ...(config.kind === "venv"
        ? { VIRTUAL_ENV: resolvedPath }
        : { CONDA_PREFIX: resolvedPath, CONDA_DEFAULT_ENV: path.basename(resolvedPath) })
    }
  };
}

export function chatSandboxPolicy(root: string, options: ChatSandboxPolicyOptions = {}): LocalSandboxPolicy {
  const containerFullAccess = options.containerFullAccess === true; const antiLeak: SandboxAntiLeakPolicy = {
    forbiddenPaths: containerFullAccess
      ? [".omega", ...chatHomeSecretPaths(), ...chatOmegaVaultPaths(root)]
      : chatForbiddenPaths(root),
    forbiddenNames: containerFullAccess ? [] : CHAT_FORBIDDEN_NAMES, readOnlyNames: containerFullAccess ? [] : CHAT_READ_ONLY_NAMES, forbiddenCommandTokens: [...CHAT_FORBIDDEN_COMMAND_TOKENS], [READABLE_FOLDERS]: chatSkillFolders(root), ...(containerFullAccess ? {} : { [LEFT_OUT_OF_SEARCHES]: searchesLeaveOut(root) }),
    // Reading every Git object and runtime-state artifact before and after each terminal command
    // makes one shell turn proportional to repository history + local session history, and can
    // transiently buffer multi-gigabyte files. Keep both trees forbidden and mutation-checked, but
    // fingerprint them from structure + mode/size/mtime/ctime instead of loading file bodies.
    commandMutationMetadataOnlyPaths: containerFullAccess ? [".omega"] : [".git/objects", ".omega"],
    // Omega's own session persistence writes inside `.omega/chat-sessions.*` concurrently with
    // read-only shell commands; exclude session store files/locks from triggering false `.omega`
    // mutation errors while keeping `.omega/state.json`, `.omega/hooks.json`, and agents protected.
    commandMutationExemptPaths: [
      ".omega/chat-sessions.json",
      ".omega/chat-sessions.json.lock",
      ".omega/chat-sessions.v2",
      ".omega/chat-sessions.v2.lock",
      ".omega/workspace-index.json"
    ]
  };
  return {
    mode: "local",
    root,
    inheritEnv: containerFullAccess,
    secretEnv: [...(options.secretEnv ?? resolveChatSecretEnvNames(options.env))],
    // `git status` refreshes the stat cache in .git/index, which the .git mutation check reports as a
    // write, so `!git status` failed in a fresh checkout. Git's own switch for readers that must not
    // write turns that refresh off; commits, checkouts and other real writes are still refused.
    env: {
      ...(containerFullAccess ? {} : { GIT_OPTIONAL_LOCKS: "0" }),
      ...omegaToolCallEnv("omega chat"),
      ...(resolveChatShellEnvironment(root, options.shellEnvironment)?.env ?? {}),
      ...(options.laneEnvironment ?? {})
    }, // OMEGA_TOOL_CALL: `omega permissions trust-directory` refuses under it
    commandDenylist: containerFullAccess ? [] : [...CHAT_DENIED_COMMANDS],
    // Asked instead of refused ONLY while shell confinement is active; LocalSandbox checks that itself.
    confinedDeletePrograms: containerFullAccess ? [] : [...CHAT_CONFINED_DELETE_PROGRAMS],
    antiLeak: {
      ...antiLeak, [PROTECTED_LOOK_MS]: CHAT_PROTECTED_LOOK_MS, ...(options.gitWork === true ? { [GIT_WORK]: isSecretForGit, [GIT_READS]: readWithoutAsking } : {}),
      ...(options.protectIgnoredPaths === true ? { protectIgnoredPaths: true } : {})
    },
    confineShell: (() => { const eff = resolveEffectiveChatShellConfinement(options); return eff === "required" ? "required" : containerFullAccess ? "off" : eff; })(),
    ...(options.extraWritablePaths !== undefined ? { extraWritablePaths: options.extraWritablePaths } : {}), ...resolveEffectiveChatNetworkFields(options),
    ...(containerFullAccess ? {} : withBuildCaches(options.cachesOf ?? root, options.env)),
    kernelReadableProtectedPaths: [...new Set([...(options.kernelReadableProtectedPaths ?? resolveChatKernelReadablePaths(options.env)), ...chatSkillFolders(root).filter((folder) => existsSync(folder))])]
  };
}

/** What {@link chatSandboxReceipt} returns. */
export interface ChatSandboxReceipt {
  /** `describeConfinement()`: the file tools, the shell plan and the network setting chat's commands run under. */
  readonly enforcement: SandboxConfinementReport;
  /** `describeTempDirectory()`: where the session's sandbox makes its temp directory, and what that directory does not do. */
  readonly tempDirectory: SandboxTempDirectoryReport;
  /**
   * `describeSandboxNetworkNoneHost()`: whether a local sandbox holds network "none" on this host, as the
   * `omega init` project and the personal-agent templates ask, and the fix where it does not. Chat's own
   * commands run with the network chat's policy sets (`enforcement.network`), which is unrestricted.
   */
  readonly networkNone: SandboxNetworkNoneHostReport;
}

/** {@link chatSandboxReceipt}'s options: the policy's, and the host probes' test seams. */
export interface ChatSandboxReceiptOptions extends ChatSandboxPolicyOptions {
  /** Test seam: the network-"none" host probes. Unset, the receipt asks this host (once per process). */
  readonly networkHost?: SandboxNetworkNoneHostInput; /** Where the file tools of the running session reach, as its own sandbox reports it: full access can widen that. Unset, the policy's root and the read dirs. */ readonly fileTools?: Pick<SandboxConfinementReport["fileTools"], "writableRoots" | "readRoots">;
}

/** The `fix` wording chat's receipts use: the spec field and `omega init`, which chat cannot change for a project. */
const CHAT_NETWORK_FIX_WORDING = {
  dockerSwitch: 'use a docker sandbox with "network": "none" (omega init writes one where Docker answers)',
  fullOptIn: 'opt in to full network with "network": "full" in the spec'
} as const;

/** Whether a local sandbox holds network "none" here, in the wording chat's receipts and first-run notice use. */
export function chatNetworkNoneHost(networkHost?: SandboxNetworkNoneHostInput): SandboxNetworkNoneHostReport {
  return describeSandboxNetworkNoneHost({ ...networkHost, ...CHAT_NETWORK_FIX_WORDING });
}

export function chatSandboxNetworkHost(
  project: { readonly mode: "local" | "docker"; readonly network: "none" | "egress" | "full"; readonly egressAllowlist?: readonly string[] } | undefined,
  networkHost?: SandboxNetworkNoneHostInput
): SandboxNetworkNoneHostReport {
  if (project?.mode !== "local" || project.network !== "egress") return chatNetworkNoneHost(networkHost);
  try {
    const plan = resolveSandboxNetworkConfinement({
      network: "egress",
      egressAllowlist: project.egressAllowlist ?? [],
      ...(networkHost?.platform === undefined ? {} : { platform: networkHost.platform }),
      ...(networkHost?.hasExecutable === undefined ? {} : { hasExecutable: networkHost.hasExecutable }),
      ...(networkHost?.probeEgressNamespace === undefined ? {} : { probeEgressNamespace: networkHost.probeEgressNamespace })
    });
    if (plan.enforcement === "enforced") {
      return {
        protocol: SANDBOX_NETWORK_NONE_HOST_PROTOCOL,
        enforceable: true,
        mechanism: plan.mechanism,
        backend: "local",
        summary: `network "egress": a local sandbox enforces it on this host (${plan.mechanism})`
      };
    }
    const reason = plan.reason ?? "no network confinement mechanism available";
    const shortReason = plan.restriction !== undefined
      ? `${plan.restriction.sysctl}=${plan.restriction.value} restricts unprivileged user namespaces`
      : "an egress network namespace could not be created";
    const fix = plan.fix ?? "use a remote sandbox with an egressAllowlist or opt in to full network";
    return {
      protocol: SANDBOX_NETWORK_NONE_HOST_PROTOCOL,
      enforceable: false,
      mechanism: plan.mechanism,
      backend: "refused",
      reason,
      shortReason,
      ...(plan.restriction !== undefined ? { restriction: plan.restriction } : {}),
      fix,
      summary: `network "egress": a local sandbox cannot enforce it on this host (${shortReason}), so its shell commands will be refused. Fix: ${fix}`
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "invalid local egress sandbox policy";
    return {
      protocol: SANDBOX_NETWORK_NONE_HOST_PROTOCOL,
      enforceable: false,
      mechanism: "none",
      backend: "refused",
      reason,
      shortReason: "invalid local egress sandbox policy",
      fix: "fix egressAllowlist in omega.agent.json",
      summary: `network "egress": this project's local sandbox policy is invalid, so its shell commands will be refused. Fix: fix egressAllowlist in omega.agent.json`
    };
  }
}

/**
 * The receipt's `fix` without the host-wide sysctl option: a startup line points to the docker backend (or the opt-in
 * to full network) rather than suggesting a change that lowers a protection for the whole host. `/sandbox` and
 * `/permissions` keep every option, each with its risk.
 */
function noticeFix(report: SandboxNetworkNoneHostReport): string | undefined {
  const parts = report.fixParts;
  if (parts === undefined) return report.fix;
  const options = parts.options.filter((option) => !/\bsysctl\b/u.test(option.text));
  if (options.length === 0) return report.fix;
  const line = options.map((option, index) => (index === 0 ? option.text : `${option.separator ?? ", or "}${option.text}`)).join("");
  return parts.trailer !== undefined ? `${line}; ${parts.trailer}` : line;
}

/**
 * The first-run notice line where a local sandbox cannot hold network "none" on this host, or
 * `undefined` where it can. One line, printed before the first command. Its fix names the receipt's options except
 * the host-wide sysctl (see {@link noticeFix}).
 */
export function chatNetworkNoneNotice(report: SandboxNetworkNoneHostReport): string | undefined {
  if (report.enforceable) return undefined;
  const subject = `code scripts (orchestration scripts) run with the network off, and chat does not run one where it cannot turn the network off. This host cannot turn the network off for a local sandbox (${report.shortReason ?? "no mechanism"})`;
  const chatNetwork = "Chat's shell tool and ! commands, its web tools, MCP connectors and the model connection use this host's network.";
  return report.backend === "docker" && report.docker?.usable === true
    ? `  note: ${subject}, so a local sandbox that asks for network "none" refuses shell commands, and omega init writes a docker sandbox here (Docker ${report.docker.serverVersion}). ${chatNetwork}`
    : `  note: ${subject}, so shell commands of a local sandbox that asks for network "none", such as the omega init project's, are refused. Fix for that project: ${noticeFix(report) ?? "use a docker sandbox"}. ${chatNetwork}`;
}

/**
 * What chat's sandbox ACTUALLY enforces, read from a `LocalSandbox` built from the same policy the runtime
 * builds, so a status surface cannot drift from enforcement. `/sandbox` and `/permissions` render this
 * instead of restating the workspace root as "the sandbox": the file tools and a spawned shell do not
 * honour the same boundary, and this is the only place that says which is which.
 *
 * `enforcement` is that sandbox's `describeConfinement()`, with the operator's read dirs among its
 * file-tool read roots, `tempDirectory` is its `describeTempDirectory()`, and `networkNone` says whether a
 * local sandbox holds network "none" on this host (on Linux the first receipt runs the namespace probe and,
 * where that fails, `docker version`, each once per process; on macOS it checks one file). It has run no command, so
 * `enforcement.shell.writableRoots` list no temp directory yet: the session's sandbox makes one, under
 * `tempDirectory.parent` (its `TMPDIR`, `TMP` and `TEMP`), which the session's commands may also
 * write. Under shell confinement they may not write the OS temp directory, `/tmp` or `/var/tmp`.
 */
export function chatSandboxReceipt(
  workspaceRoot: string,
  extraReadDirs: readonly string[] = [],
  options: ChatSandboxReceiptOptions = {}
): ChatSandboxReceipt {
  const { networkHost, fileTools, ...policyOptions } = options;
  const root = path.resolve(workspaceRoot);
  const readRoots = [root, ...extraReadDirs.map((entry) => path.resolve(root, entry))];
  const sandbox = new ChatReceiptSandbox(chatSandboxPolicy(root, policyOptions), fileTools?.readRoots ?? readRoots, fileTools?.writableRoots);
  // Built, never run: no temp directory, proxy or child process exists to dispose of.
  return {
    enforcement: sandbox.describeConfinement(),
    tempDirectory: sandbox.describeTempDirectory(),
    networkNone: chatNetworkNoneHost(networkHost)
  };
}

/**
 * The denylisted programs that move from REFUSED to ALWAYS ASKED while the shell is kernel-confined
 * (`confinedDeletePrograms` on the policy). Release persona simulation (coder-py-cli): a routine test
 * line that removed a temp database was refused outright, and the user's task could not be verified.
 * Under active confinement (macOS seatbelt, the default there) the kernel keeps every shell write in
 * the workspace and `.git` write-denied, so an `rm` can never reach outside the workspace or into
 * history: committed work can be restored — but untracked or uncommitted files it deletes cannot, which
 * is why it is ASKED and never remembered. A line that runs it —
 * directly, after `&&`, through `xargs`/`env`, or as `find -delete` — reaches the approval card EVERY
 * time (high risk, once/deny only, the card opens on deny, no session or saved rule covers it; even
 * `/mode full-access` asks). Where confinement is inactive (Linux today, `OMEGA_SHELL_CONFINEMENT=off`)
 * `rm` stays refused outright.
 */
export const CHAT_CONFINED_DELETE_PROGRAMS: readonly string[] = ["rm"];

/** What happens to `rm` in this session, in one sentence, for `/sandbox` and the `!` help. */
export function chatConfinedDeletePosture(shellConfinementActive: boolean): string {
  return shellConfinementActive
    ? "asked every time (high risk; never auto-run; the card opens on deny; no session or saved rule covers it) — the shell is kernel-confined to the workspace and .git is write-protected, so committed work can be restored; untracked or uncommitted files rm deletes cannot"
    : "refused outright — the shell is not kernel-confined here, so nothing would keep a delete inside the workspace or away from .git";
}

/** Chat's sandbox as the receipt reads it: its file-tool read roots include the operator's read dirs, as `ReadRootSandbox`'s do. */
class ChatReceiptSandbox extends LocalSandbox {
  private readonly readRoots: readonly string[];

  constructor(policy: LocalSandboxPolicy, readRoots: readonly string[], private readonly writeRoots?: readonly string[]) {
    super(policy);
    this.readRoots = readRoots;
  } protected override fileToolWriteRoots(): readonly string[] { return this.writeRoots ?? super.fileToolWriteRoots(); }

  protected override fileToolReadRoots(): readonly string[] {
    return this.readRoots;
  }
}

/** The paths chat file tools and the sandbox deny: protected names anywhere in the workspace, home credential stores, and Omega's vault (`~/.omega` / `$OMEGA_HOME`). */
export function chatForbiddenPaths(workspaceRoot?: string): string[] {
  return [...CHAT_FORBIDDEN_PATHS, ...chatHomeSecretPaths(), ...chatOmegaVaultPaths(workspaceRoot)];
}

// The launch line (chat/sandbox-start-line.ts) comes after the receipts so the lines the docs cite above stay where they are.
export { chatSandboxStartLine, chatSessionSandboxStartLine } from "./sandbox-start-line.js";

/**
 * Chat's own shell for the launch line: whether the session's tool runtime runs it on this host, and its Linux mount
 * namespace, read from a sandbox built from the policy `chatSandboxReceipt` uses, the report `omega doctor sandbox`
 * prints as its `chat's shell` row. That probe runs only when the line asks for it. `io.sandboxShellMountNamespace` is
 * the test seam for the answer.
 */
export function chatOwnShell(
  workspaceRoot: string,
  runtime: { readonly tools: readonly { readonly name: string }[]; readonly hardIsolationProven: boolean },
  io: Pick<ChatCommandIo, "sandboxShellMountNamespace"> = {}
): ChatOwnShell {
  let cachedReport: ReturnType<ChatReceiptSandbox["describeConfinement"]> | undefined;
  const report = (): ReturnType<ChatReceiptSandbox["describeConfinement"]> => {
    if (cachedReport !== undefined) return cachedReport;
    const root = path.resolve(workspaceRoot);
    cachedReport = new ChatReceiptSandbox(chatSandboxPolicy(root), [root]).describeConfinement();
    return cachedReport;
  };
  return {
    onHost: chatOwnShellOnHost(runtime),
    mountNamespace: () => io.sandboxShellMountNamespace !== undefined
      ? io.sandboxShellMountNamespace()
      : report().shell.mountNamespace,
    confinement: () => {
      const current = report();
      const shell = {
        writeConfinement: current.shell.writeConfinement,
        ...(current.shell.mountNamespace === undefined ? {} : { mountNamespace: current.shell.mountNamespace })
      };
      const mountNamespace = io.sandboxShellMountNamespace?.();
      return mountNamespace === undefined
        ? { shell }
        : { shell: { ...shell, mountNamespace } };
    }
  };
}

// Declared last (interfaces merge, imports are hoisted) so doc-cited line numbers above stay unchanged.
import { existsSync } from "node:fs";

export interface ChatSandboxPolicyOptions {
  /**
   * True only when the operator explicitly chose trusted full-access inside an isolated Linux OCI container
   * (`/.dockerenv` or `/run/.containerenv`): the container itself is the OS isolation boundary, so workspace
   * git/delete commands and container toolchain env vars stay usable while home credential stores, `.omega`,
   * and provider-credential env scrubbing remain enforced.
   */
  readonly containerFullAccess?: boolean;
}

/** True when running inside an isolated Linux OCI/Docker container (`/.dockerenv` or `/run/.containerenv`). */
export function isIsolatedLinuxContainer(
  platform: NodeJS.Platform = process.platform,
  hasMarker: (markerPath: string) => boolean = existsSync
): boolean {
  return platform === "linux" && (hasMarker("/.dockerenv") || hasMarker("/run/.containerenv"));
}

import type { SandboxNetworkPolicy } from "@omega/core";
import { loadManagedSettings, normalizeSandboxNetworkPolicy, managedSettingsNotice } from "./managed-settings.js";

export const CHAT_SANDBOX_NETWORK_ENV_VAR = "OMEGA_SANDBOX_NETWORK";
export const CHAT_SANDBOX_EGRESS_ALLOWLIST_ENV_VAR = "OMEGA_SANDBOX_EGRESS_ALLOWLIST";

export interface ChatSandboxPolicyOptions {
  readonly network?: SandboxNetworkPolicy;
  readonly egressAllowlist?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

export function resolveChatSandboxNetworkPolicy(
  env: Record<string, string | undefined> = process.env,
  requested?: SandboxNetworkPolicy
): SandboxNetworkPolicy | undefined {
  const managedSandbox = loadManagedSettings(env as NodeJS.ProcessEnv).settings.sandbox;
  const managed = managedSandbox !== undefined ? ownField(managedSandbox, "network") : undefined;
  if (managed !== undefined) return managed;
  if (requested !== undefined) return requested;
  return normalizeSandboxNetworkPolicy(env[CHAT_SANDBOX_NETWORK_ENV_VAR]);
}

export function resolveChatSandboxEgressAllowlist(
  env: Record<string, string | undefined> = process.env,
  requested?: readonly string[]
): readonly string[] | undefined {
  const managed = loadManagedSettings(env as NodeJS.ProcessEnv).settings.sandbox?.egressAllowlist;
  if (managed !== undefined) return managed;
  if (requested !== undefined && requested.length > 0) return requested;
  const raw = env[CHAT_SANDBOX_EGRESS_ALLOWLIST_ENV_VAR]?.trim();
  if (!raw) return undefined;
  const parsed = raw.split(/[,\s]+/u).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  return parsed.length > 0 ? parsed : undefined;
}

export function resolveEffectiveChatShellConfinement(options: ChatSandboxPolicyOptions): SandboxShellConfinementMode {
  const env = options.env ?? process.env;
  const managed = loadManagedSettings(env).settings.sandbox?.confineShell;
  if (managed === "required") return "required";
  if (managed !== undefined) return managed;
  return options.confineShell ?? resolveChatShellConfinement(env);
}

function resolveEffectiveChatNetworkFields(
  options: ChatSandboxPolicyOptions
): Partial<Pick<LocalSandboxPolicy, "network" | "egressAllowlist">> {
  const env = options.env ?? process.env;
  const network = resolveChatSandboxNetworkPolicy(env, ownField(options, "network"));
  const noHosts = network === "none" && options.egressAllowlist?.length === 0; // a launch that is off whatever list is set
  const egressAllowlist = noHosts ? undefined : resolveChatSandboxEgressAllowlist(env, options.egressAllowlist);
  return {
    ...(network !== undefined ? { network } : {}),
    ...(egressAllowlist !== undefined ? { egressAllowlist } : {})
  };
}

import { ownField, regExpTest } from "../own-fields.js"; import { isSecretForGit } from "./looking-commands.js"; import { LEFT_OUT_OF_SEARCHES, searchesLeaveOut } from "./searches-leave-out.js"; import { readWithoutAsking } from "./read-without-asking.js";

/** `entry` with the user's home written as `~` (`$HOME/.aws` → `~/.aws`) for display; any other path unchanged. */
export function homeRelativeDisplayPath(entry: string): string {
  const home = os.homedir();
  if (home === "" || (entry !== home && !entry.startsWith(`${home}${path.sep}`))) return entry;
  return `~${entry.slice(home.length)}`;
}

/** A kernel-rules line (`no read or write: a, b; no write: c`) with each home path written as `~/…`. */
export function homeRelativeRuleList(text: string): string {
  return text.split("; ").map((segment) => {
    const colon = segment.indexOf(": ");
    if (colon < 0) return segment;
    return `${segment.slice(0, colon + 2)}${segment.slice(colon + 2).split(", ").map(homeRelativeDisplayPath).join(", ")}`;
  }).join("; ");
}

/** Read by core's `LocalSandbox` alone (`sandbox.ts`, the look at the protected paths before a command). */
const PROTECTED_LOOK_MS: symbol = Symbol.for("omega.sandbox.protected-look-ms"), GIT_WORK: symbol = Symbol.for("omega.sandbox.git-work"), GIT_READS: symbol = Symbol.for("omega.sandbox.git-reads");
/** A command of the chat starts at once in any folder: in the home folder the protected paths can hold a million files. */
const CHAT_PROTECTED_LOOK_MS = 200;
/**
 * The folders of skills in Omega's own home folder: a skill is text and programs for the agent, so a command may read and start
 * what is there. The sandbox knows this by the name of the symbol; it is no option. The kernel hides all other parts of that
 * folder from a confined command, so the rules above name these folders too.
 */
const READABLE_FOLDERS: symbol = Symbol.for("omega.sandbox.readable-folders");
export function chatSkillFolders(root: string): string[] {
  const home = os.homedir();
  return [...new Set([...(home === "" ? [] : [path.join(home, ".omega")]), ...chatOmegaVaultPaths(root)])].map((folder) => path.join(folder, "skills"));
}

/**
 * What a command of the chat could reach although it is held: a group of the person, such as docker, opens the socket of another
 * program, and only root can take the group away from a command. The socket is hidden, but one that the program makes anew while
 * the command runs is not, until core sees it and ends the command. Undefined where that is not so.
 */
export function commandReach(mount: SandboxMountNamespaceReport | undefined): string | undefined {
  if (mount === undefined || !mount.enforced || mount.groupIsolation !== "exposed-groups") return undefined;
  const mine = new Set(process.getgroups?.() ?? []);
  const groups = new Set<string>();
  for (const { path: socket } of mount.socketMechanisms ?? []) {
    try {
      const { gid, mode } = statSync(socket);
      if (mine.has(gid) && (mode & 0o020) !== 0) groups.add(nameOfGroup(gid));
    } catch { /* it is gone */ }
  }
  const names = [...groups].filter((name) => name !== "").sort();
  const behind = names.length === 0 ? "one of your groups" : `your ${names.length === 1 ? "group" : "groups"} ${names.join(", ")}`;
  return `If the program behind ${behind} starts again while a command runs, the command could reach it. Omega ends such a command when it sees that.`;
}

function nameOfGroup(gid: number): string {
  try {
    const line = readFileSync("/etc/group", "utf8").split("\n").find((one) => one.split(":")[2] === String(gid));
    return /^[\w.-]{1,40}$/u.exec(line?.split(":")[0] ?? "")?.[0] ?? "";
  } catch {
    return "";
  }
}
import { readFileSync, statSync } from "node:fs"; import type { SandboxMountNamespaceReport } from "@omega/core";
import { maskEchoedSpan } from "../environment-variable-name.js";

/** A limit for commands that a computer cannot hold: then every command is refused. */
export type RequiredLimit = "shell" | "network";

/** What asks for `limit`, and how a person changes it. The order is the one in which the policy reads them. */
export function whoAsksForLimit(
  limit: RequiredLimit,
  env: Record<string, string | undefined> = process.env
): { readonly asks: string; readonly change: string } {
  const [key, variable, open, then, launch] = limit === "shell"
    ? ["confineShell", CHAT_SHELL_CONFINEMENT_ENV_VAR, "auto", "a command then also runs where it cannot be confined", "--confine-shell"] as const
    : ["network", CHAT_SANDBOX_NETWORK_ENV_VAR, "full", "a command then reaches every host", "--sandbox-network"] as const;
  const { settings, sourcePath } = loadManagedSettings(env as NodeJS.ProcessEnv);
  if (settings.sandbox !== undefined && ownField(settings.sandbox, key) !== undefined) {
    return {
      asks: `the managed settings${sourcePath === undefined ? "" : ` (${sourcePath})`} ask for it with sandbox.${key}`,
      change: `Whoever manages this computer can set that to ${open}: ${then}.`
    };
  }
  const word = env[variable]?.trim() ?? "";
  const asks = limit === "shell" ? resolveChatShellConfinement(env) === "required" : ["none", "egress"].includes(normalizeSandboxNetworkPolicy(word) ?? "");
  if (word !== "" && asks) {
    const shown = maskEchoedSpan(word).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?").slice(0, 60);
    return { asks: `${variable} is set to "${shown}"`, change: `Set it to ${open} and start Omega again: ${then}.` };
  }
  return { asks: `${launch} or a permission profile asks for it`, change: `Start Omega without that: ${then}.` };
}

/** What this computer cannot do, for the person. */
export const LIMIT_NOT_HELD: Readonly<Record<RequiredLimit, string>> = {
  shell: "this computer cannot confine a command",
  network: "this computer cannot limit the network of a command"
};

/** The limit in a refusal of core's sandbox that says the computer cannot hold it (sandbox-shell-confinement.ts, sandbox-network-confinement.ts). */
export function limitNotHeld(refusal: string): RequiredLimit | undefined {
  if (refusal.startsWith("Sandbox shell confinement is required but unavailable")) return "shell";
  return /^Sandbox network '\w+' cannot be enforced for a local command on this host/u.test(refusal) ? "network" : undefined;
}

/** What asks for `limit` and the ways out, a line for each. Only Linux has a setting of its own that lets it confine a command. */
export function wayOutOfLimit(
  limit: RequiredLimit,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform
): readonly string[] {
  const { asks, change } = whoAsksForLimit(limit, env);
  const own = platform === "linux" ? ["Or let this computer do it: omega doctor sandbox says how."] : [];
  return [`${asks.charAt(0).toUpperCase()}${asks.slice(1)}.`, change, ...own];
}

/** For the person, in place of core's `refusal`, when it means that no command runs here. Undefined for any other. */
export function noCommandRunsHere(refusal: string, env: Record<string, string | undefined> = process.env): readonly string[] | undefined {
  const limit = limitNotHeld(refusal);
  return limit === undefined ? undefined : [`No command runs here: ${LIMIT_NOT_HELD[limit]}.`, ...wayOutOfLimit(limit, env)];
}

const toldNoCommand = new WeakSet<object>();
/**
 * Said once in `chat` (any object that lasts as long as it does), at the first command of the model that this computer refuses:
 * the list of steps shows the way out only when the person opens it.
 */
export function noCommandRunsNoticeOnce(chat: object, error: string | undefined): string | undefined {
  const lines = error === undefined || toldNoCommand.has(chat) ? undefined : noCommandRunsHere(error);
  if (lines === undefined) return undefined;
  toldNoCommand.add(chat);
  return `⚠ ${lines.join("\n  ")}`;
}

/** The limit of this environment that a computer has to hold, or every command of the chat is refused: a flag and a permission profile are not looked at. */
export function requiresLimit(limit: RequiredLimit, env: Record<string, string | undefined> = process.env): boolean {
  if (limit === "shell") return resolveEffectiveChatShellConfinement({ env: env as NodeJS.ProcessEnv }) === "required";
  return ["none", "egress"].includes(resolveChatSandboxNetworkPolicy(env) ?? "");
}

// Where the commands of a chat keep the caches of build tools (build-caches.ts says why there).
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";

const BUILD_CACHES: symbol = Symbol.for("omega.sandbox.build-caches");

/** The folder that holds the folders of all projects: `~/.cache/omega/builds`. */
export function buildCachesFolder(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const named = Object.hasOwn(env, "XDG_CACHE_HOME") ? env.XDG_CACHE_HOME : undefined;
  const base =
    named !== undefined && path.isAbsolute(named) ? named : path.join(homedir(), ".cache");
  return path.isAbsolute(base) ? path.join(base, "omega", "builds") : undefined;
}

/** `place` with every link on the way followed, also when its last parts are not there yet. */
const realOf = (place: string): string => {
  for (
    let at = path.resolve(place), rest = "";
    ;
    rest = path.join(path.basename(at), rest), at = path.dirname(at)
  ) {
    try {
      return path.join(realpathSync(at), rest);
    } catch {
      if (at === path.dirname(at)) return path.resolve(place);
    }
  }
};

/** The text of a small plain file. A pipe of that name would let its reader wait for ever. */
const textOf = (file: string): string => {
  try {
    const found = statSync(file);
    return found.isFile() && found.size < 10_000 ? readFileSync(file, "utf8").trim() : "";
  } catch {
    return "";
  }
};

/**
 * The project that `root` is a working copy of, so that the copies Omega makes for its own work do not download everything
 * again. A `.git` file can name any folder, so the repository has to name this copy too.
 */
export function projectOfCopy(root: string): string {
  const real = realOf(root);
  const named = /^gitdir: (.+)$/u.exec(textOf(path.join(real, ".git")))?.[1];
  if (named === undefined) return real;
  const entry = realOf(path.resolve(real, named)),
    worktrees = path.dirname(entry),
    git = path.dirname(worktrees);
  if (path.basename(worktrees) !== "worktrees" || path.basename(git) !== ".git") return real;
  return realOf(textOf(path.join(entry, "gitdir"))) === path.join(real, ".git")
    ? path.dirname(git)
    : real;
}

/** The project's folder for caches, or `undefined` where it would lie in the project itself. */
export function buildCachesOfProject(
  root: string,
  env?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const folder = buildCachesFolder(env);
  if (folder === undefined) return undefined;
  const project = projectOfCopy(root),
    real = realOf(root);
  if (
    [project, real].some((at) =>
      `${realOf(path.dirname(path.dirname(folder)))}${path.sep}`.startsWith(
        at.endsWith(path.sep) ? at : `${at}${path.sep}`,
      ),
    )
  )
    return undefined;
  const name = path
    .basename(project)
    .replace(/[^A-Za-z0-9._-]+/gu, "-")
    .replace(/^[.-]+/u, "")
    .slice(0, 40);
  return path.join(
    folder,
    `${name === "" ? "project" : name}-${createHash("sha256").update(project).digest("hex").slice(0, 16)}`,
  );
}

/** Whether `place` is in a folder for temporary files, which nobody comes back to. */
function isTemporary(place: string): boolean {
  return [tmpdir(), "/tmp", "/var/tmp"].some((folder) =>
    realOf(place).startsWith(`${realOf(folder)}${path.sep}`),
  );
}

/**
 * The folder in which the commands of a chat in `root` keep these caches between runs, or `undefined`: then they go with the
 * chat. So it is for a project in a folder for temporary files, and where that folder would be in one: a held command has its own.
 */
export function buildCachesOfChat(
  root: string,
  env?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const directory = isTemporary(root) ? undefined : buildCachesOfProject(root, env);
  return directory === undefined || isTemporary(directory) ? undefined : directory;
}

/** The field for a sandbox's policy. */
export function withBuildCaches(
  root: string,
  env?: Readonly<Record<string, string | undefined>>,
): object {
  const directory = buildCachesOfChat(root, env);
  return { [BUILD_CACHES]: directory === undefined ? {} : { directory } };
}
import { prepareSandboxProbes } from "@omega/core";

/** What {@link chatOwnShell} asks this computer, asked ahead in turns of the event loop. */
export const prepareChatShell = (workspaceRoot: string): Promise<void> => prepareSandboxProbes(path.resolve(workspaceRoot));
