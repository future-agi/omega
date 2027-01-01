import { askAnewAfterStop } from "./after-stop.js";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { resolveOneKeyGateway, type SandboxNetworkNoneHostInput } from "@omega/core";
import {
  gatewayCompletionsBaseUrl,
  loadGatewayAuth,
  loadGatewayAuthStrict,
  resolveGatewayAuthPath,
  resolveGatewayAuthUrl,
  type StoredGatewayAuth,
} from "./gateway-auth-store.js";
import { logoutGatewaySession } from "./gateway-client.js";
import { createInterface } from "node:readline";
import { defaultOpenBrowser, openBrowserWithResult } from "./open-browser.js";
import { LAST4_DISPLAY_MIN_LENGTH, RedactedSecret } from "./connect/redacted-secret.js";
import {
  OmegaConnectStore,
  canChatOn,
  connectHomeDir,
  isTosAcknowledgedForVendor,
  scrubConnectStoreBackup,
  type ConnectAuthMode,
  type ConnectCredential,
  type ConnectVendor,
} from "./connect/store.js";
import { scrubConnectBackups } from "./user-data-migration.js";
import {
  CONNECT_VENDORS,
  defaultModelForVendor,
  vendorEnvApiKey,
  vendorForBackend,
} from "./connect/backend.js";
import { resolveConnectBackend } from "./connect/spelled-backend.js";
import {
  loadChatConfig,
  persistDefaultUserChatBackend,
  chatConfigHome,
  pickChatConfig,
  projectChatConfigPath,
  repairDefaultUserChatBackendOnLogout,
  repairProjectChatBackendOnLogout,
} from "./chat/config.js";
import { OmegaProviderStore } from "./providers/provider-store.js";
import {
  ALL_AUTH_PROVIDERS,
  getProviderCredential,
  loadAuthKeyringStrict,
  normalizeProviderId,
  removeGatewayCredentialOnly,
  removeProviderCredential,
  scrubAuthKeyringBackup,
  type MultiProviderKeyring,
} from "./auth/keyring.js";
import {
  CONNECT_OAUTH_PROVIDERS,
  CONNECT_OAUTH_VENDORS,
  configuredOAuthProviderIds,
  configuredOAuthProviderLabel,
  normalizeEnterpriseHost,
  oauthProviderVendors,
  resolveOAuthProviderConfig,
  resolveOAuthProviderConfigAsync,
} from "./connect/providers.js";
import {
  localServerLine,
  looksLikePastedCredential,
  resolveVendorArgument,
  twoVendorsRefusal,
  UNKNOWN_VENDOR_EXIT_CODE,
  unknownVendorMessage,
  vendorForEverydayName,
  vendorListText,
  vendorNameFlag,
  withVendorIds,
} from "./connect/vendor-argument.js";
import {
  checkLoadedModelPolicy,
  checkManagedLoginPolicy,
  loadManagedSettings,
  managedLoginRefusal,
  type ManagedLoginMethod,
} from "./chat/managed-settings.js";
import { getTelemetryClient, type LoginFailureReason } from "./telemetry/index.js";
import { ownField } from "./own-fields.js";
import {
  OAuthError,
  resolveOAuthFlowVariant,
  runCodePasteLogin,
  runDeviceCodeLogin,
  runOAuthLogin,
  revokeOAuthToken,
  type DevicePromptInfo,
} from "./connect/oauth-flow.js";
import { readAzureCliCredential } from "./connect/azure-cli.js";
import {
  readClaudeCodeCredential,
  readCodexCredential,
  readCopilotAppsCredential,
  readGeminiCredential,
  readOpenCodeCredential,
  readQwenCredential,
} from "./connect/foreign-readers.js";
import { resolveGoogleAdcCredential } from "./connect/vertex-adc.js";
import type { ClaudeCodeBinaryLookup } from "@omega/code-worker-adapter";
import {
  CLAUDE_CODE_BACKEND,
  CLAUDE_CODE_DEFAULT_MODEL,
  probeClaudeCodeAuthStatus,
  type ClaudeCodeAuthStatus,
  type RunClaudeCodeLoginResult,
} from "./chat/claude-code-backend.js";
import {
  claudeCodeStatusLine,
  claudeCodeSubscriptionRoute,
  confirmRemoveUnusedClaudeToken,
  hasOnlyQuarantinedAnthropicCredential,
  readAnthropicConsoleKey,
  removeUnusedClaudeToken,
  replaceUnusedClaudeTokenWithApiKey,
  type ClaudeRouteContext,
} from "./auth-claude-routes.js";

/** Minimal IO seam so tests drive auth/setup deterministically (no real stdin/TTY/browser/network). */
export interface AuthCommandIo {
  readonly stdout: { write(value: string): boolean };
  /** Where a refusal goes when the command exits non-zero; absent, it goes to `stdout` as before. */
  readonly stderr?: { write(value: string): boolean };
  readonly env?: NodeJS.ProcessEnv;
  readonly store?: OmegaConnectStore;
  /**
   * Reads one line (a pasted key / a y-n answer). Tests inject scripted answers. The subscription terms
   * question passes `opts.notice`, the unwrapped notice the question is about, so a surface that draws
   * its own card (the chat TUI) can show it there; the question text already contains it, wrapped.
   */
  readonly prompt?: (
    question: string,
    opts?: { readonly masked?: boolean; readonly notice?: string },
  ) => Promise<string>;
  readonly isTty?: boolean;
  /** How often a wrong or empty key is asked for before the command ends: 3 at a real terminal, once for an injected `prompt`. */
  readonly keyAttempts?: number;
  /**
   * Terminal width the subscription terms notice is wrapped to. Absent: the width of `stdout` when it is
   * a terminal; otherwise the notice is one unwrapped line, so a log or pipe never gets a fixed hard wrap.
   */
  readonly columns?: number;
  /** OAuth seams (injected by tests): browser opener, fetch, clock, and a direct callback driver. */
  readonly openBrowser?: (url: string) => void | Promise<void>;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly pollIntervalMs?: number;
  readonly onDevicePrompt?: (info: DevicePromptInfo) => void | Promise<void>;
  /** Ends a sign-in that waits for the browser or a device: nothing is stored, and the command returns 1. */
  readonly signal?: AbortSignal;
  /** Test seam for the read-only gcloud ADC fallback. */
  readonly execGcloud?: (args: readonly string[]) => Promise<string>;
  /** Project/workspace root for setup flows that need chat config parity. */
  readonly workspaceRoot?: string;
  /** Test seam: the host probe behind setup's project sandbox readiness gate. */
  readonly sandboxNetworkHost?: SandboxNetworkNoneHostInput;
  readonly autoCallback?: (
    authorizeUrl: string,
    redirectUri: string,
  ) => { code?: string; state?: string; clientId?: string };
  /** Codex credential reader override (tests inject fixtures instead of the real file). */
  readonly readCodex?: typeof readCodexCredential;
  /** Claude Code credential reader override (tests inject fixtures instead of the real file). */
  readonly readClaudeCode?: typeof readClaudeCodeCredential;
  /** OpenCode credential reader override (tests inject fixtures instead of the real file). */
  readonly readOpenCode?: typeof readOpenCodeCredential;
  /** Gemini CLI credential reader override (tests inject fixtures instead of the real file). */
  readonly readGemini?: typeof readGeminiCredential;
  /** GitHub Copilot editor credential reader override (tests inject fixtures instead of the real file). */
  readonly readCopilot?: typeof readCopilotAppsCredential;
  /** Azure CLI credential reader override (tests inject a fixture instead of invoking `az`). */
  readonly readAzureCli?: typeof readAzureCliCredential;
  /** Qwen Code credential reader override (tests inject fixtures instead of the real file). */
  readonly readQwen?: typeof readQwenCredential;
  /** False when `prompt` only handles terms cards (TUI) and cannot read a pasted OAuth code. */
  readonly supportsCodePastePrompt?: boolean;
  /** Takes the address and the code of a sign-in in the place of the lines that say them, and why a paste was no use. */
  readonly signInCard?: SignInCard | undefined;
  /**
   * Finds the user's Claude Code binary for the Claude subscription route (tests inject a fixed answer).
   * Omega never reads Claude Code's credentials.
   */
  readonly locateClaudeCode?: () => ClaudeCodeBinaryLookup;
  /** Probes `claude auth status --json` (tests inject a fixed answer). */
  readonly probeClaudeCodeAuth?: () => Promise<ClaudeCodeAuthStatus>;
  /** Launches `claude auth login --claudeai` (tests inject a fixed answer). */
  readonly runClaudeCodeLogin?: () => Promise<RunClaudeCodeLoginResult>;
  /** Optional stdin reader for `--key-stdin` in tests; defaults to reading piped stdin to EOF. */
  readonly readStdin?: () => Promise<string>;
  /** Called with what a person can chat with now, when the command asked for it itself (after-sign-in.ts). */
  readonly onConnected?: ((backend: string | undefined) => void) | undefined; /** Starts the CLI of another company for its own sign-in: `aws`, `agy` or `gcloud` (tests inject a fixed answer). */ readonly runOwnCli?: RunOwnCli; readonly checkAwsProfile?: AwsSignInOptions["check"];
}

const VENDORS: readonly ConnectVendor[] = [...CONNECT_VENDORS, "vertex"];

function writeOut(io: AuthCommandIo, text: string): void {
  io.stdout.write(text);
}

/** A refusal: standard error when the caller gave one (the `omega` binary does), so stdout stays the command's output. */
function writeErr(io: AuthCommandIo, text: string): void {
  (io.stderr ?? io.stdout).write(text);
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === flag && i + 1 < args.length) {
      return args[i + 1];
    }
    if (arg !== undefined && arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1);
    }
  }
  return undefined;
}

/**
 * Resolve the vendor for a command that WRITES the credential store.
 *
 * Returns the vendor, or `undefined` when the operator named one that does not exist — the caller
 * must then refuse before touching the store. An absent vendor is still the documented default.
 */
function vendorFromArgs(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ConnectVendor | undefined {
  const resolved = resolveVendorArgument(args, undefined, env);
  return resolved.kind === "unknown"
    ? undefined
    : resolved.kind === "vendor"
      ? resolved.vendor
      : "anthropic";
}

/** The token the operator typed in vendor position when it names no known vendor. */
function unknownVendorToken(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const resolved = resolveVendorArgument(args, undefined, env);
  return resolved.kind === "unknown" ? resolved.token : undefined;
}

// ONE shared readline interface for an entire interactive command. Creating + closing a fresh
// interface per prompt leaves stdin paused after the first close, so the next prompt's callback
// never fires (the `omega setup` hang). We reuse a single interface and close it once, in a finally.
let sharedRl: ReturnType<typeof createInterface> | undefined;
let sharedMuted = false; /** Writes the open question where its prompt is hidden, for after a stop. */ let openQuestion: (() => void) | undefined;

function sharedInterface(): ReturnType<typeof createInterface> {
  if (sharedRl === undefined) {
    const rl = askAnewAfterStop(
      createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: true,
        historySize: 0,
      }),
      () => openQuestion,
    ); // Up must not show what was typed hidden
    // Mask typed characters when sharedMuted is set; the callback writes the final newline on Enter.
    (rl as unknown as { _writeToOutput(value: string): void })._writeToOutput = (value: string) => {
      if (sharedMuted) {
        return;
      }
      process.stdout.write(value);
    };
    sharedRl = rl;
  }
  return sharedRl;
}

/** Thrown by {@link readLine} when the user interrupts (Ctrl-C / SIGINT) or closes stdin (Ctrl-D / EOF). */
export class PromptInterruptedError extends Error {
  readonly signal: "SIGINT" | "EOF";
  constructor(signal: "SIGINT" | "EOF") {
    super(signal === "SIGINT" ? "Prompt interrupted (SIGINT)." : "Prompt closed (EOF).");
    this.name = "PromptInterruptedError";
    this.signal = signal;
  }
}

/** How long the terminal must be quiet after Enter at a hidden prompt: the rest of a paste arrives right behind its first line. */
const PASTE_REST_MS = 150;

/** A key was given at an open question that stands behind the hidden one it was meant for. It was not shown, and the hidden one is asked again. */
export class KeyTypedError extends Error {
  constructor() {
    super("A key was typed at a question that shows its answer.");
    this.name = "KeyTypedError";
  }
}

/**
 * Asks for a key at `question`, and once more after an Enter with nothing: it often comes a moment before the paste, which would then land
 * in the next question, or in the shell.
 */
export async function askForKey(
  prompt: NonNullable<AuthCommandIo["prompt"]>,
  question: string,
): Promise<string> {
  const key = await prompt(question, { masked: true });
  if (key !== "" || prompt !== readLine || process.stdin.isTTY !== true) return key;
  process.stdout.write("There is no key yet. Paste it here, it stays hidden. Enter alone stops.\n");
  return await prompt(question, { masked: true });
}

/** What is said before the hidden question comes back. */
export const KEY_TYPED_NOTE = "That looked like a key. Paste it here, it stays hidden.\n";

let hiddenFieldBefore = 0;
/** While `questions` asks, a key at an open question ends it with {@link KeyTypedError}, for a caller that asked for the key just before. */
export async function behindHiddenField<T>(questions: () => Promise<T>): Promise<T> {
  hiddenFieldBefore += 1;
  try {
    return await questions();
  } finally {
    hiddenFieldBefore -= 1;
  }
}

/**
 * Real interactive line reader (masked input hides a pasted key). Reuses one shared interface. An open question at a terminal shows no key:
 * what looks like one is not written, is no answer, and the question, or the hidden one before it, is asked again.
 */
export async function readLine(
  question: string,
  opts?: { readonly masked?: boolean; readonly typedOnly?: boolean },
): Promise<string> {
  let afterKey = false;
  for (;;) {
    const { answer, more, isKey } = await readOneLine(question, opts?.masked === true, afterKey, opts?.typedOnly === true);
    if (isKey) {
      afterKey = true;
      if (hiddenFieldBefore > 0) throw new KeyTypedError();
      process.stdout.write("That looked like a key, so it was not shown and not used.\n");
      continue;
    }
    if (!more) return answer;
    // The first line of a longer paste is not the value: nothing of it is kept.
    process.stdout.write(
      "That was more than one line, so none of it was used. Paste or type a single line.\n",
    );
  }
}

/**
 * `more`: other text came with the answer, as from a paste of several lines. It stays hidden and is dropped. `afterKey`: a key was given
 * at this open question a moment ago, so what may be its last piece is none of the answers either.
 */
async function readOneLine(
  question: string,
  masked: boolean,
  afterKey: boolean,
  typedOnly: boolean,
): Promise<{ readonly answer: string; readonly more: boolean; readonly isKey?: boolean }> {
  const rl = sharedInterface();
  // Pass `question` directly to `rl.question` so readline's initial `\x1b[1G\x1b[0J` refresh redraws
  // the prompt rather than wiping a manually written prompt off the line. `rl.question` renders the
  // prompt synchronously, so enabling `sharedMuted` immediately afterwards keeps the prompt visible
  // while hiding every typed or pasted secret character until Enter.
  sharedMuted = false;
  return await new Promise((resolve, reject) => {
    let settled = false;
    let answered: string | undefined;
    let more = false;
    const extraLines: string[] = [];
    let unseen = false; // the answer came in one piece with its Enter, and nothing of it was written
    let quiet: NodeJS.Timeout | undefined;
    const open =
      masked || process.stdin.isTTY !== true
        ? undefined
        : watchOpenQuestion(rl, () => {
            if (settled) return;
            settle();
            forgetLine(rl);
            rl.write(null, { name: "return" }); // unseen: readline asks nothing new while a question has no answer
            sharedMuted = false;
            process.stdout.write("\n");
            resolve({ answer: "", more: false, isKey: true });
          });
    const settle = (): void => {
      settled = true;
      open?.end();
      clearTimeout(quiet);
      rl.off("SIGINT", onSigint);
      rl.off("close", onClose);
      rl.off("line", onExtraLine);
      process.stdin.off("data", onData);
    };
    const finish = (closed = false): void => {
      if (settled || answered === undefined) return;
      if (masked && answered.trim() === "") {
        // A key copied with the line end before it arrives as an empty line and then the key.
        answered = extraLines.shift() ?? "";
        more = extraLines.length > 0;
        if (answered === "" && !closed && process.stdin.isTTY === true && rl.line.trim() !== "") {
          answered = undefined; openQuestion = again;
          rl.off("line", onExtraLine);
          process.stdin.off("data", onData);
          return ask("");
        }
      }
      // An unfinished last line waits in the editor, where the next question would show it.
      if (rl.line.trim() !== "") more = true;
      const rest = rl.line;
      forgetLine(rl);
      settle();
      sharedMuted = false;
      const isKey =
        !masked &&
        process.stdin.isTTY === true &&
        [answered, ...extraLines, rest].some(
          (line) => looksLikeTypedKey(line) || ((afterKey || more) && mayBePieceOfKey(line)),
        );
      if (masked || unseen) process.stdout.write(`${unseen && !isKey ? answered : ""}\n`);
      resolve({
        answer: isKey ? "" : answered.trim(),
        more: isKey ? false : more,
        ...(isKey ? { isKey } : {}),
      });
    };
    const waitForQuiet = (): void => {
      clearTimeout(quiet);
      quiet = setTimeout(() => finish(), PASTE_REST_MS);
    };
    const onData = (): void => {
      if (answered !== undefined) waitForQuiet();
    };
    const onExtraLine = (line: string): void => {
      if (line.trim() === "") return;
      more = true;
      extraLines.push(line);
    };
    const onSigint = (): void => {
      if (settled) return;
      settle();
      sharedMuted = false;
      process.stdout.write("\n");
      closeInteractivePrompt();
      reject(new PromptInterruptedError("SIGINT"));
    };
    const onClose = (): void => {
      if (settled) return;
      sharedRl = undefined;
      if (answered !== undefined) return finish(true);
      settle();
      sharedMuted = false;
      process.stdout.write("\n");
      reject(new PromptInterruptedError("EOF"));
    };
    rl.once("SIGINT", onSigint);
    rl.once("close", onClose);
    const again = (): void => {
      if (sharedMuted) process.stdout.write(question);
    };
    const ask = (text: string): void =>
      rl.question(text, (answer) => {
        if (settled) return;
        answered = answer;
        openQuestion = undefined;
        // Piped input has no paste to wait for: its next line answers the next question.
        if (process.stdin.isTTY !== true) return finish();
        unseen = open?.held() === true;
        open?.end();
        // A person who types an open answer sends nothing behind it. Behind a paste, and behind a key, the rest of it can come.
        if (!masked && !unseen && !looksLikeTypedKey(answer) && !afterKey && !typedOnly) return finish();
        sharedMuted = true;
        rl.on("line", onExtraLine);
        process.stdin.on("data", onData);
        waitForQuiet();
      });
    ask(question);
    openQuestion = again;
    if (masked) {
      sharedMuted = true;
    }
  });
}

/** Empties the line, and what readline keeps of it for Ctrl+Y: a key must not come back at a question that shows its answer. */
function forgetLine(rl: ReturnType<typeof createInterface>): void {
  Object.assign(rl, { line: "", cursor: 0 });
  for (const name of Object.getOwnPropertySymbols(rl)) {
    const kept: unknown = Reflect.get(rl, name);
    if (/^_(?:killRing|undoStack|redoStack)$/u.test(name.description ?? "") && Array.isArray(kept))
      kept.length = 0;
  }
}

/** Faster than fingers: these signs came from a paste, also where the line hands them over one by one. */
const BURST_MS = 15;

/**
 * Keeps an open question from writing a key. What comes faster than a person types waits unseen until the terminal is quiet, so the first
 * piece of a key does not show before the rest of it says what it is. `onKey`: it is one; the line is empty again.
 */
function watchOpenQuestion(
  rl: ReturnType<typeof createInterface>,
  onKey: () => void,
): { readonly end: () => void; readonly held: () => boolean } {
  let last = 0;
  let isHeld = false;
  let quiet: NodeJS.Timeout | undefined;
  const wipe = (): void => {
    const { rows } = rl.getCursorPos();
    process.stdout.write(`${rows > 0 ? `\u001b[${rows}A` : ""}\r\u001b[J`);
    Object.assign(rl, { prevRows: 0 }); // else readline goes up over what is written next, for a question that is gone
  };
  const look = (): void => {
    quiet = undefined;
    if (!isHeld) return;
    if (looksLikeTypedKey(rl.line)) {
      wipe();
      onKey();
      return;
    }
    if (mayBePieceOfKey(rl.line)) return; // the rest may be slow: it stays unseen until Enter, and then it is judged
    isHeld = false;
    sharedMuted = false;
    rl.prompt(true); // writes the line that waited
  };
  const onRead = (chunk: Buffer | string): void => {
    const text = chunk.toString().replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "");
    const signs = text.replace(/[\u0000-\u001f\u007f]/gu, "").length;
    const now = Date.now();
    const isBurst = signs > 1 || (signs === 1 && now - last < BURST_MS);
    last = now;
    if (!isHeld && !isBurst && !looksLikeTypedKey(`${rl.line}${text}`)) return;
    isHeld = true;
    sharedMuted = true;
    clearTimeout(quiet);
    quiet = setTimeout(look, PASTE_REST_MS);
  };
  process.stdin.prependListener("data", onRead); // before readline, which writes what it reads
  return {
    held: () => isHeld,
    end: () => {
      clearTimeout(quiet);
      process.stdin.off("data", onRead);
    },
  };
}

/** Close the shared interactive interface (call in a finally so the process can exit). */
export function closeInteractivePrompt(): void {
  if (sharedRl !== undefined) {
    sharedRl.close();
    sharedRl = undefined;
    sharedMuted = false;
  }
}

/** Open the system browser to a URL (macOS `open`, Linux `xdg-open`, Windows `start`). Best-effort. */
export { defaultOpenBrowser };

/**
 * Map a sign-in failure to the closed telemetry `reason` enum (never free-form text).
 */
export function classifyLoginFailureReason(error: unknown): LoginFailureReason | undefined {
  if (error instanceof PromptInterruptedError) return "cancelled";
  if (error instanceof Error && error.name === "OAuthLoginCancelledError") return "cancelled";
  if (error instanceof OAuthError) {
    const oauthCode = (error as { readonly code?: unknown }).code;
    if (
      oauthCode === "port_in_use" ||
      oauthCode === "browser_not_opened" ||
      oauthCode === "code_expired" ||
      oauthCode === "refused_by_vendor" ||
      oauthCode === "network"
    ) {
      return oauthCode;
    }
    const status = ownField(error, "status");
    if (status === 408) return "code_expired";
    if (status === 400 || status === 401 || status === 403) return "refused_by_vendor";
    if (status !== undefined && status >= 500) return "network";
    const msg = error.message.toLowerCase();
    if (msg.includes("eaddrinuse") || msg.includes("already in use")) return "port_in_use";
    if (msg.includes("timed out") || msg.includes("expired")) return "code_expired";
    if (msg.includes("denied") || msg.includes("cancel") || msg.includes("refused"))
      return "refused_by_vendor";
  }
  const code =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined;
  if (code === "EADDRINUSE") return "port_in_use";
  if (
    code === "EACCES" ||
    code === "EPERM" ||
    code === "EROFS" ||
    code === "ENOSPC" ||
    code === "ENOTDIR" ||
    code === "EISDIR"
  ) {
    return "store_not_writable";
  }
  if (
    error instanceof TypeError ||
    code === "ENOTFOUND" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "EAI_AGAIN" ||
    code === "UND_ERR_CONNECT_TIMEOUT"
  ) {
    return "network";
  }
  return undefined;
}

/** `omega auth <login|status|logout>`. */
export async function authCommand(args: readonly string[], io: AuthCommandIo): Promise<number> {
  if (hasFlag(args, "--help") || hasFlag(args, "-h") || args.length === 0) {
    writeOut(io, authHelp());
    return 0;
  }
  const sub = args[0];
  const env = io.env ?? process.env;
  const rest = sub === "login" ? withVendorIds(args.slice(1), env) : args.slice(1);
  const own = await ownCliCommand(sub, rest, io);
  if (own !== undefined) return own;
  const store =
    io.store ??
    (sub === "logout"
      ? await signOutStore(rest, env, io.isTty ?? Boolean(process.stdin.isTTY))
      : savedKeyStore(env));
  const noteHome = (used?: readonly string[]): void => {
    if (io.store === undefined) noteSavedProfileHome(env, io.stderr ?? process.stderr, used);
  };
  let failureReason: LoginFailureReason | undefined;

  const captureLoginCompleted = (success: boolean, reason?: LoginFailureReason): void => {
    const vendor = vendorFromArgs(rest, env);
    const method =
      hasFlag(rest, "--device") || hasFlag(rest, "--headless")
        ? "oauth-device"
        : hasFlag(rest, "--oauth") || hasFlag(rest, "--browser") || hasFlag(rest, "--reuse")
          ? "oauth-browser"
          : "api-key";
    getTelemetryClient({ env }).capture("tui_login_completed", {
      ...(vendor !== undefined ? { provider: vendor } : {}),
      auth_method: method,
      success,
      surface: "cli",
      ...(!success && reason !== undefined ? { reason } : {}),
    });
  };

  try {
    if (sub === "status") {
      noteHome();
      return await authStatus(io, store, env, rest);
    }
    if (sub === "logout") {
      const code = await authLogout(io, store, env, rest);
      if (code === 0 && hasFlag(rest, "--all") && (await forgetAwsProfile(env)) && !hasFlag(rest, "--json"))
        writeErr(io, "Omega also forgot the AWS profile for Amazon Bedrock.\n");
      if (
        code === 0 &&
        (hasFlag(rest, "--all") || resolveVendorArgument(rest, undefined, env).kind !== "unknown")
      )
        noteHome(
          hasFlag(rest, "--all") ? [...new Set([store.dir, connectHomeDir(env)])] : [store.dir],
        );
      if (code === 0)
        await noteKeyFilesLeft(
          rest,
          io.store === undefined && hasFlag(rest, "--all")
            ? [...new Set([store.dir, connectHomeDir(env)])]
            : [store.dir],
          env,
          io.stderr ?? process.stderr,
        );
      return code;
    }
    if (sub === "login") {
      const code = await authLogin(io, store, env, rest, (reason) => {
        failureReason ??= reason;
      });
      captureLoginCompleted(code === 0, failureReason);
      if (code === 0) noteHome();
      return code;
    }
    writeErr(io, `Unknown auth subcommand: ${maskEchoedSpan(sub)}\n\n${authHelp()}`);
    return 1;
  } catch (error) {
    if (sub === "login") {
      captureLoginCompleted(
        false,
        error instanceof PromptInterruptedError
          ? "cancelled"
          : (failureReason ?? classifyLoginFailureReason(error)),
      );
    }
    return promptInterruptedExit(io, error);
  } finally {
    // Close the shared interactive interface if any prompt opened it (no-op when tests inject prompts).
    if (io.prompt === undefined) {
      closeInteractivePrompt();
    }
  }
}

const LOGIN_VALUE_FLAGS = new Set([
  "--label",
  "--config-dir",
  "--key",
  "--vendor",
  "--provider",
  "--enterprise-url",
  "--client-id",
  "--account",
  "--org",
  "--resource",
]);
/** Ctrl-C (130) or a closed input (1) at a prompt ends the command with one line; any other error goes on. */
export function promptInterruptedExit(io: Pick<AuthCommandIo, "stdout">, error: unknown): number {
  if (!(error instanceof PromptInterruptedError)) throw error;
  io.stdout.write("Cancelled; nothing stored.\n");
  return error.signal === "SIGINT" ? 130 : 1;
}

const LOGIN_BOOL_FLAGS = new Set([
  "--api-key",
  "--key-stdin",
  "--reuse", "--from-claude", "--from-codex",
  "--oauth",
  "--yes",
  "--pair",
  "--accept-subscription-terms",
  "--device",
  "--headless",
  "--browser",
  "--adc",
  "--default",
  "--set-default",
  "--add",
  "--help",
  "-h",
]);

const LOGOUT_VALUE_FLAGS = new Set(["--vendor", "--provider"]);
const LOGOUT_BOOL_FLAGS = new Set([
  "--all",
  "--yes",
  "-y",
  "--claude-token",
  "--json",
  "--help",
  "-h",
]);

function formatUnknownFlagForError(flag: string): string {
  const bare = flag.replace(/^-+/, "");
  if (
    flag.length <= 32 &&
    /^--?[A-Za-z0-9][A-Za-z0-9-]*$/.test(flag) &&
    !looksLikePastedCredential(bare)
  ) {
    return flag;
  }
  return "(not shown)";
}

async function readAllStdinBytes(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function formatStoredKeyHint(rawKey: string): string {
  return rawKey.length >= 20 ? `ending in …${rawKey.slice(-4)}` : "masked";
}

function isClaudeCodeLoginAlias(token: string): boolean {
  const lower = token.trim().toLowerCase();
  return lower === "claude-code" || lower === "claude-sub" || lower === "claude-subscription";
}

function targetsClaudeCodeBackend(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined || arg === "--") break;
    if (arg.startsWith("-")) {
      const eq = arg.indexOf("=");
      const flag = eq > 0 ? arg.slice(0, eq) : arg;
      if (LOGIN_VALUE_FLAGS.has(flag)) {
        const val = eq > 0 ? arg.slice(eq + 1) : args[i + 1];
        if (eq < 0 && args[i + 1] !== undefined) i += 1;
        if (
          (flag === "--vendor" || flag === "--provider") &&
          val !== undefined &&
          isClaudeCodeLoginAlias(val)
        ) {
          return true;
        }
        continue;
      }
      if (flag.startsWith("--") && eq < 0 && isClaudeCodeLoginAlias(flag.slice(2))) {
        return true;
      }
      continue;
    }
    if (isClaudeCodeLoginAlias(arg)) {
      return true;
    }
  }
  return false;
}

function unknownLoginFlag(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const configured = new Set<string>(configuredOAuthProviderIds(env));
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined || arg === "--") break;
    if (!arg.startsWith("-")) continue;
    const eq = arg.indexOf("=");
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (LOGIN_VALUE_FLAGS.has(flag)) {
      if (eq < 0 && args[i + 1] !== undefined) i += 1;
      continue;
    }
    if (LOGIN_BOOL_FLAGS.has(flag) && eq < 0) continue;
    const bare = flag.startsWith("--") ? flag.slice(2) : "";
    if (
      bare.length > 0 &&
      eq < 0 &&
      (vendorForBackend(bare) !== undefined || isClaudeCodeLoginAlias(bare) || configured.has(bare))
    )
      continue;
    return arg;
  }
  return undefined;
}

function unknownLogoutFlags(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const configured = new Set<string>(configuredOAuthProviderIds(env));
  const unknown: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined || arg === "--") break;
    if (!arg.startsWith("-")) continue;
    const eq = arg.indexOf("=");
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (LOGOUT_VALUE_FLAGS.has(flag)) {
      if (eq < 0 && args[i + 1] !== undefined) i += 1;
      continue;
    }
    if (flag === "--claude-token") continue;
    if (LOGOUT_BOOL_FLAGS.has(flag) && eq < 0) continue;
    const bare = flag.startsWith("--") ? flag.slice(2) : "";
    if (bare.length > 0 && eq < 0 && (vendorForBackend(bare) !== undefined || configured.has(bare)))
      continue;
    unknown.push(arg);
  }
  return unknown;
}

/**
 * `omega login` — the smooth, Hermes-style entry point. With no args it offers a one-screen choice
 * (Claude subscription through Claude Code / Anthropic API key from the Console / OpenAI API key) and
 * runs it; with a vendor or method flag it goes straight there. It is a thin front-end over `auth login`
 * so all the gating, redaction, and storage stay in one place.
 *
 *   omega login                         interactive picker
 *   omega login claude | anthropic      → Anthropic Console sign-in in the browser, then paste a key
 *   omega login --reuse                 → the Claude subscription route: check Claude Code is installed
 *   omega login anthropic --api-key     → store an Anthropic API key
 *   omega login openai --api-key        → store an OpenAI API key
 *
 * Omega never signs in to a Claude plan and never presents itself as Claude Code (F-L04-03, decision
 * D1); see `auth-claude-routes.ts`.
 */
export async function loginCommand(typed: readonly string[], io: AuthCommandIo): Promise<number> {
  const args = withVendorIds(typed, io.env ?? process.env);
  // W3-06: SSH-safe pairing login. Delegates the whole `--pair` surface to the pairing primitive
  // (no loopback browser, no local port). Kept as a dynamic import so `omega login` stays lean.
  if (hasFlag(args, "--pair")) {
    const { runPairLogin } = await import("./chat/pair-login.js");
    return await runPairLogin(args, {
      stdout: io.stdout,
      ...(io.env !== undefined ? { env: io.env } : {}),
      ...(io.now !== undefined ? { now: io.now } : {}),
      ...(io.isTty !== undefined ? { isTty: io.isTty } : {}),
    });
  }
  if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
    writeOut(io, loginHelp());
    return 0;
  }

  if (args[0] !== undefined && isServiceAddress(args[0])) return await loginAtAddress(args[0], args.slice(1), io); if (hasFlag(args, "--from-claude") || hasFlag(args, "--from-codex")) return await loginFromTool(args, io); // both have flags of their own
  const own = await ownCliCommand("login", args, io);
  if (own !== undefined) return own;
  const badLoginFlag = unknownLoginFlag(args, io.env ?? process.env);
  if (badLoginFlag !== undefined) {
    writeErr(
      io,
      `Unknown login option: ${formatUnknownFlagForError(badLoginFlag)}. Run \`omega login --help\` for supported flags.\n`,
    );
    return 2;
  }

  // Handle `omega login claude-code` (or `--claude-code` / `claude-sub` / `claude-subscription`) directly as the Claude Code subscription route.
  if (targetsClaudeCodeBackend(args)) {
    const another = twoVendorsRefusal(args, io.env ?? process.env);
    if (another !== undefined) {
      writeErr(io, another);
      return UNKNOWN_VENDOR_EXIT_CODE;
    }
    if (hasFlag(args, "--api-key") || valueAfter(args, "--key") !== undefined) {
      writeErr(
        io,
        "claude-code uses your local Claude Code sign-in and takes no API key. Run `omega login claude-code` for your Claude subscription, or `omega login claude --api-key` for an Anthropic Console API key.\n",
      );
      return 2;
    }
    const env = io.env ?? process.env;
    const store = io.store ?? savedKeyStore(env);
    return await runClaudeCodeLoginAndPersist(
      io,
      store,
      env,
      hasFlag(args, "--default") || hasFlag(args, "--set-default"),
      args,
    );
  }

  // Keep the legacy no-vendor shorthand as the local Claude Code route. The explicit
  // `omega auth login --anthropic --reuse` form is the read-only credential import.
  const initialVendorArgument = resolveVendorArgument(args);
  if (hasFlag(args, "--reuse") && initialVendorArgument.kind === "none") {
    const env = io.env ?? process.env;
    const store = io.store ?? savedKeyStore(env);
    return await runClaudeCodeLoginAndPersist(
      io,
      store,
      env,
      hasFlag(args, "--default") || hasFlag(args, "--set-default"),
      args,
    );
  }

  // A token in vendor position that names no vendor is refused HERE, before the method flag can
  // carry it into `auth login` as the default vendor. `omega login invalid-vendor --api-key --key X`
  // used to arrive at `auth login --anthropic --api-key --key X` and overwrite the real credential.
  const vendorArgument = resolveVendorArgument(args, undefined, io.env ?? process.env);
  if (vendorArgument.kind === "unknown" && isServiceAddress(vendorArgument.token))
    return await loginAtAddress(vendorArgument.token, args, io);
  if (vendorArgument.kind === "unknown") {
    const gatewayKey = valueAfter(args, "--api-key");
    if (vendorArgument.token === gatewayKey) {
      writeErr(
        io,
        "A provider's API key goes behind --key: `omega login <provider> --key <key>`. Nothing was sent or stored.\n",
      );
      return UNKNOWN_VENDOR_EXIT_CODE;
    }
    writeErr(io, unknownVendorMessage(vendorArgument.token, "login", vendorNameFlag(args)));
    if (gatewayKey !== undefined || hasFlag(args, "--device"))
      writeErr(io, "To sign in to the Future AGI AI Gateway, leave the name out.\n");
    return UNKNOWN_VENDOR_EXIT_CODE; // 2, a usage error naming the closest vendors
  }

  const twoVendors = twoVendorsRefusal(args, io.env ?? process.env);
  if (twoVendors !== undefined) {
    writeErr(io, twoVendors);
    return UNKNOWN_VENDOR_EXIT_CODE;
  }

  // Explicit forms delegate straight to `auth login` (which auto-opens the browser or device flow for --oauth).
  const explicitVendor = vendorArgument.kind === "vendor" ? vendorArgument.vendor : undefined;
  const implicitOAuth =
    hasFlag(args, "--adc") ||
    hasFlag(args, "--device") ||
    hasFlag(args, "--headless") ||
    hasFlag(args, "--browser") ||
    hasFlag(args, "--accept-subscription-terms") ||
    valueAfter(args, "--enterprise-url") !== undefined ||
    valueAfter(args, "--account") !== undefined;
  const explicitMethod =
    hasFlag(args, "--api-key") || hasFlag(args, "--key-stdin")
      ? "--api-key"
      : hasFlag(args, "--reuse")
        ? "--reuse"
        : hasFlag(args, "--oauth") || implicitOAuth
          ? "--oauth"
          : undefined;
  if (explicitVendor === "anthropic" && explicitMethod === undefined) {
    // `omega login claude`: the Anthropic Console, for a metered API key.
    const env = io.env ?? process.env;
    const store = io.store ?? savedKeyStore(env);
    try {
      const code = await anthropicConsoleLogin(
        io,
        store,
        env,
        valueAfter(args, "--key") ?? (await misplacedLoginKey(args, store)),
        hasFlag(args, "--yes"),
        valueAfter(args, "--org"),
        hasFlag(args, "--add"),
        valueAfter(args, "--label"),
      );
      if (code === 0 && io.store === undefined)
        noteSavedProfileHome(env, io.stderr ?? process.stderr);
      return code;
    } catch (error) {
      return promptInterruptedExit(io, error);
    } finally {
      // The key prompt may have opened the shared readline on a terminal; close it so the CLI exits.
      if (io.prompt === undefined) closeInteractivePrompt();
    }
  }
  if (explicitVendor !== undefined || explicitMethod !== undefined) {
    const vendorFlag = `--${explicitVendor ?? "anthropic"}`;
    const keyValue =
      valueAfter(args, "--key") ??
      (await misplacedLoginKey(args, io.store ?? savedKeyStore(io.env ?? process.env)));
    const method =
      explicitMethod ??
      (keyValue !== undefined
        ? "--api-key"
        : explicitVendor === "azure"
          ? "--reuse"
          : explicitVendor === "github-copilot" ||
              explicitVendor === "opencode" ||
              explicitVendor === "openai-chatgpt" ||
              explicitVendor === "gitlab"
            ? "--oauth"
            : "--api-key");
    const enterpriseUrl = valueAfter(args, "--enterprise-url");
    const clientId = valueAfter(args, "--client-id");
    const account = valueAfter(args, "--account");
    return await authCommand(
      [
        "login",
        vendorFlag,
        method,
        ...(keyValue !== undefined ? ["--key", keyValue] : []),
        ...(hasFlag(args, "--key-stdin") ? ["--key-stdin"] : []),
        ...(enterpriseUrl !== undefined ? ["--enterprise-url", enterpriseUrl] : []),
        ...(clientId !== undefined ? ["--client-id", clientId] : []),
        ...(valueAfter(args, "--resource") !== undefined
          ? ["--resource", valueAfter(args, "--resource")!]
          : []),
        ...(account !== undefined ? ["--account", account] : []),
        ...(valueAfter(args, "--org") !== undefined ? ["--org", valueAfter(args, "--org")!] : []),
        ...(hasFlag(args, "--yes") ? ["--yes"] : []),
        ...(hasFlag(args, "--accept-subscription-terms") ? ["--accept-subscription-terms"] : []),
        ...(hasFlag(args, "--device") ? ["--device"] : []),
        ...(hasFlag(args, "--headless") ? ["--headless"] : []),
        ...(hasFlag(args, "--browser") ? ["--browser"] : []),
        ...(hasFlag(args, "--adc") ? ["--adc"] : []),
        ...(hasFlag(args, "--default") ? ["--default"] : []),
        ...(hasFlag(args, "--set-default") ? ["--set-default"] : []),
        ...(hasFlag(args, "--add") ? ["--add"] : []),
        ...(valueAfter(args, "--label") !== undefined
          ? ["--label", valueAfter(args, "--label")!]
          : []),
        ...(valueAfter(args, "--config-dir") !== undefined
          ? ["--config-dir", valueAfter(args, "--config-dir")!]
          : []),
      ],
      io,
    );
  }

  // Interactive picker (the default `omega login`).
  const effectiveIsTty = io.isTty ?? Boolean(process.stdin.isTTY);
  if (io.prompt === undefined && !effectiveIsTty) {
    writeOut(io, loginHelp());
    return 0;
  }
  const prompt = io.prompt ?? readLine;
  try {
    return await runInteractiveLoginPicker(io, prompt);
  } catch (error) {
    return promptInterruptedExit(io, error);
  } finally {
    if (io.prompt === undefined) {
      closeInteractivePrompt();
    }
  }
}

/** The seams the Claude routes need, from an auth io. A prompt is passed only when someone can answer. */
function claudeRouteContext(
  io: AuthCommandIo,
  env: NodeJS.ProcessEnv,
  extras: Partial<ClaudeRouteContext> = {},
): ClaudeRouteContext {
  const effectiveIsTty =
    io.isTty ?? (io.prompt === undefined ? Boolean(process.stdin.isTTY) : false);
  const prompt = io.prompt ?? (effectiveIsTty ? readLine : undefined);
  return {
    out: (text) => writeOut(io, text),
    err: (text) => writeErr(io, text),
    env,
    isTty: effectiveIsTty,
    ...(prompt !== undefined ? { prompt } : {}),
    openBrowser: io.openBrowser ?? defaultOpenBrowser,
    ...(io.locateClaudeCode !== undefined ? { locateClaudeCode: io.locateClaudeCode } : {}),
    ...(io.probeClaudeCodeAuth !== undefined
      ? { probeClaudeCodeAuth: io.probeClaudeCodeAuth }
      : {}),
    ...(io.runClaudeCodeLogin !== undefined ? { runClaudeCodeLogin: io.runClaudeCodeLogin } : {}),
    ...extras,
  };
}

/** Run the Claude Code subscription route and save `claude-code` as default chat backend when unset (or `--default`). */
async function runClaudeCodeLoginAndPersist(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  setDefault: boolean,
  args: readonly string[] = [],
): Promise<number> {
  const loadedManaged = loadManagedSettings(env);
  if (loadedManaged.failClosed === true) {
    writeErr(
      io,
      `Login blocked by managed settings: managed settings failed closed (${loadedManaged.errors.join("; ") || "malformed admin file"}).\n`,
    );
    return 2;
  }
  const attemptOrg = valueAfter(args, "--org") ?? env["OMEGA_ORG_ID"]?.trim();
  const managedLoginCheck = checkManagedLoginPolicy(loadedManaged.settings, {
    method: "oauth-browser",
    provider: "anthropic",
    ...(attemptOrg !== undefined && attemptOrg.length > 0 ? { orgId: attemptOrg } : {}),
  });
  if (!managedLoginCheck.allowed) {
    writeErr(io, `Login blocked by managed settings: ${managedLoginCheck.reason}\n`);
    return 2;
  }
  if (io.prompt === undefined || io.prompt === readLine) {
    closeInteractivePrompt();
  }
  const addProfile = hasFlag(args, "--add");
  const profileLabel = valueAfter(args, "--label")?.trim() || "Claude Code";
  const configDir = valueAfter(args, "--config-dir")?.trim();
  const profileStore = addProfile ? new OmegaProviderStore({ env, dir: store.dir }) : undefined;
  const code = await claudeCodeSubscriptionRoute(
    claudeRouteContext(io, env, {
      ...(addProfile ? { addProfile: true, profileLabel } : {}),
      ...(configDir !== undefined ? { configDir } : {}),
      ...(profileStore !== undefined
        ? {
            onSignedIn: async (status, resolvedDir) => {
              if (resolvedDir === undefined) return;
              const existing = (await profileStore.list()).accounts.find(
                (account) =>
                  account.providerId === CLAUDE_CODE_BACKEND &&
                  account.meta?.claudeConfigDir === resolvedDir,
              );
              if (existing !== undefined) {
                await profileStore.updateAccount(existing.id, { label: profileLabel });
                return;
              }
              await profileStore.addAccount({
                providerId: CLAUDE_CODE_BACKEND,
                label: profileLabel,
                authMethod: "none",
                material: { kind: "none" },
                idSeed: resolvedDir,
                meta: {
                  claudeConfigDir: resolvedDir,
                  ...(status.email !== undefined ? { email: status.email } : {}),
                  ...(status.subscriptionType !== undefined
                    ? { subscriptionType: status.subscriptionType }
                    : {}),
                },
              });
            },
          }
        : {}),
    }),
  );
  if (code === 0) {
    const replaceQuarantinedAnthropic = await hasOnlyQuarantinedAnthropicCredential(store, env);
    persistDefaultUserChatBackend(
      chatConfigHome(store.dir, env),
      CLAUDE_CODE_BACKEND,
      CLAUDE_CODE_DEFAULT_MODEL,
      {
        onlyIfUnset: !setDefault,
        ...(replaceQuarantinedAnthropic ? { replaceIfBackend: "anthropic" } : {}),
      },
    );
    const projectFile = projectChatConfigPath(io.workspaceRoot ?? process.cwd());
    try {
      const stat = lstatSync(projectFile);
      if (stat.isFile() && stat.size <= 65_536) {
        const parsed: unknown = JSON.parse(readFileSync(projectFile, "utf8"));
        const projectBackend =
          parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
            ? pickChatConfig(parsed as Record<string, unknown>).backend?.trim()
            : undefined;
        if (
          projectBackend !== undefined &&
          projectBackend.length > 0 &&
          projectBackend.toLowerCase() !== CLAUDE_CODE_BACKEND
        ) {
          const safeFile = projectFile.replace(/[\p{Cc}\p{Cf}]/gu, "");
          const safeBackend = maskEchoedSpan(projectBackend.replace(/[\p{Cc}\p{Cf}]/gu, "")).slice(
            0,
            64,
          );
          writeOut(
            io,
            `Note: ${safeFile} overrides backend to "${safeBackend}" in this directory; pass \`omega chat --backend ${CLAUDE_CODE_BACKEND}\` or update that file to use ${CLAUDE_CODE_BACKEND} here.\n`,
          );
        }
      }
    } catch {
      // Best-effort project-override hint; never fail login on a missing/unreadable/non-file project config.
    }
    io.onConnected?.(CLAUDE_CODE_BACKEND);
  }
  return code;
}

/**
 * `omega login claude`: sign in to the Anthropic Console in the browser and store the pasted key as an
 * Anthropic API key. With `--key` the key is stored straight away and no browser opens. `yes` (`--yes`)
 * answers the question asked before the key replaces a Claude subscription token an earlier version stored.
 */
async function anthropicConsoleLogin(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  key: string | undefined,
  yes: boolean,
  org?: string,
  addToPool = false,
  accountLabel?: string,
): Promise<number> {
  const refusal = managedLoginRefusal(env, "api-key", ["anthropic"], org);
  if (refusal !== undefined) {
    writeErr(io, `${refusal}\n`);
    return 2;
  }
  const pasted = key ?? (await readAnthropicConsoleKey(claudeRouteContext(io, env)));
  if (pasted === undefined) {
    return 1;
  }
  const again =
    key === undefined
      ? async () => await askForKey(io.prompt ?? readLine, "Paste the API key (input hidden): ")
      : undefined;
  return await storeApiKey(
    io,
    store,
    env,
    "anthropic",
    pasted,
    yes,
    false,
    undefined,
    again,
    addToPool,
    accountLabel,
  );
}

/**
 * Vendor if explicitly named as a positional or flag, else undefined (so the picker runs).
 * Delegates to the shared resolver, which skips the VALUES of value-taking flags — a pasted key
 * that happens to spell a vendor alias must never select that vendor.
 */
function vendorMaybe(args: readonly string[]): ConnectVendor | undefined {
  const resolved = resolveVendorArgument(args);
  return resolved.kind === "vendor" ? resolved.vendor : undefined;
}

function loginHelp(): string {
  return [
    "omega login [<vendor>] [--api-key | --oauth | --reuse] [--key <value>] [--resource <name>] [--device | --headless | --browser] [--enterprise-url <url>] [--client-id <id>] [--account <account>] [--add] [--label <name>] [--config-dir <path>] [--accept-subscription-terms] [--yes]",
    "",
    "The quick way to connect a model. With no arguments it offers a choice:",
    "  1) Claude subscription — sign in via your local Claude Code (`claude`) for `omega chat --backend claude-code` and code-worker",
    "  2) Anthropic API key — sign in to the Anthropic Console in your browser and paste a key (metered)",
    "  3) OpenAI API key",
    "  4) Sign in with OAuth / subscription — Claude Pro/Max, ChatGPT, GitHub Copilot, xAI, OpenCode, Hugging Face, Qwen Code, Kimi, OpenRouter, Google, Vertex AI, GitLab Duo, Snowflake Cortex, Poe",
    "  5) Other vendor API key — any supported model provider",
    "",
    "  omega login [--device | --api-key <key>] [--gateway-url <url>]  sign in to Future AGI AI Gateway (stores in ~/.omega/auth.json; default: device-code)\n  omega login --provider <id> [--api-key <k> | --oauth | --device] [--base-url <url>]  multi-provider keyring login",
    "  omega login claude        open the Anthropic Console's API-keys page, then paste the key (hidden prompt)",
    "  omega login claude --oauth\n  omega login chatgpt       your ChatGPT account (the same as omega login openai --oauth); omega login openai --api-key stores an API key",
    "  omega login --reuse", "  omega login --from-claude | --from-codex",
    "                            Claude subscription via your own local Claude Code (`claude auth status` / `claude auth login`);",
    "                            reads and stores no Claude token; ready for `omega chat --backend claude-code`",
    "  omega login <vendor> --oauth [--device|--headless|--browser] [--accept-subscription-terms]",
    `                            OAuth / subscription sign-in for: ${CONNECT_OAUTH_VENDORS.join(", ")} (vertex uses --adc)`,
    "                            (auto-defaults to device-code / code-paste over SSH, CI, and containers;",
    "                            GitHub Copilot supports --enterprise-url <url> or GH_HOST; Snowflake Cortex accepts --account <account> or SNOWFLAKE_ACCOUNT)",
    "  omega login bedrock [--profile <name>] [--region <region>] [--model <id>] [--default]\n                            Amazon Bedrock with a profile of your AWS files; signs in to its SSO when needed; no key is stored\n  omega login antigravity   Google Antigravity through its own CLI (`agy`); no token is read or stored\n  omega login <vendor> --api-key [--key <value>]   store an API key (else a hidden paste prompt)",
    "  omega login <address>     a proxy or model server of your own, such as http://127.0.0.1:8317 (asks for its key)",
    "  omega login --pair        pair a headless box (SSH/CI): approve from another Omega install that shares this $OMEGA_HOME",
    "",
    "More model vendors (API key — `omega login <vendor> --api-key`, then `omega chat --backend <vendor>`):",
    `  ${vendorListText()}\n${localServerLine()}`,
    "",
    "Secrets are stored 0600 in ~/.omega/connect.json and never printed. `omega auth status` shows state.",
    "",
  ].join("\n");
}

async function authStatus(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  rest: readonly string[] = [],
): Promise<number> {
  const json = rest.includes("--json");
  const badFlag = rest.find((arg) => arg !== "--json" && arg !== "--help" && arg !== "-h");
  if (badFlag !== undefined) {
    const msg = `Unknown auth status option: ${maskEchoedSpan(badFlag)}. Supported flags: --json, --help.`;
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 2;
  }
  if (json) {
    const { inspectFastAuthStatus } = await import("./startup-fast-path.js");
    const report = inspectFastAuthStatus(env, undefined, [], keysForbidden(env));
    writeOut(io, `${JSON.stringify(report, null, 2)}\n`);
    return (report.credentialStoreErrors?.length ?? 0) > 0 ? 1 : 0;
  }
  let config: Awaited<ReturnType<OmegaConnectStore["load"]>>;
  try {
    config = await store.load();
  } catch (error) {
    const detail = maskCaughtErrorText(
      error,
      error instanceof Error ? error.message : String(error),
    );
    writeErr(
      io,
      `omega auth · store: ${store.file}\n  ⚠ WARNING: unreadable credential store (${detail}) — stored credentials could not be loaded.\n  Fix: repair or remove ${store.file}, then re-run \`omega login\`.\n`,
    );
    return 1;
  }
  writeOut(io, `omega auth · store: ${store.file}\n`);
  writeOut(
    io,
    `ToS acknowledged for subscription/OAuth paths: ${config.tosAcknowledged ? "yes" : "no"}\n\n`,
  );
  const oneKeyEnv =
    !env["AGENTCC_BASE_URL"]?.trim() && env["OMEGA_GATEWAY_URL"]?.trim()
      ? { ...env, AGENTCC_BASE_URL: gatewayCompletionsBaseUrl(env["OMEGA_GATEWAY_URL"]) }
      : env;
  const oneKey = resolveOneKeyGateway(oneKeyEnv);
  if (oneKey.configured && oneKey.baseUrl !== undefined) {
    writeOut(
      io,
      `  future-agi gateway: apiKey (env AGENTCC_API_KEY -> ${oneKey.baseUrl}) — one-key routing active\n`,
    );
  }
  // Use the same resolver that requests use for the effective source. The fast report supplies
  // display-safe previews and shadowing notes; the resolver is authoritative for precedence.
  const { inspectFastAuthStatus } = await import("./startup-fast-path.js");
  const fastReport = inspectFastAuthStatus(
    io.store === undefined && savedProfileHomes(env) !== undefined
      ? env
      : { ...env, OMEGA_HOME: store.dir },
    undefined,
    [],
    keysForbidden(env),
  );
  for (const storeError of fastReport.credentialStoreErrors ?? []) {
    if (storeError.path === store.file) continue; // connect.json failures already returned above
    writeErr(
      io,
      `omega auth · store: ${storeError.path}\n  ⚠ WARNING: unreadable credential store (${storeError.error}) — stored credentials could not be loaded.\n  Fix: repair or remove ${storeError.path}, then re-run \`omega login\`.\n`,
    );
  }
  for (const vendor of VENDORS) {
    const cred = config.credentials[vendor];
    const fastEntry = fastReport.vendors.find((entry) => entry.vendor === vendor);
    const resolved = fastEntry?.configured
      ? await resolveConnectBackend({ vendor, store, env }).catch(() => undefined)
      : undefined;
    if (fastEntry?.configured === true && resolved?.ok === true) {
      const source =
        resolved.source === "env"
          ? `env ${fastEntry.envVar ?? vendorEnvApiKey(vendor, env)?.envVar ?? "API key"}`
          : resolved.source === "key-file"
            ? `key file ${fastEntry.keyFile ?? `${store.dir}/${vendor}.key`}`
            : (cred?.source ?? fastEntry.credentialSource ?? "stored");
      // What is said about a saved sign-in is not said of the key that is used in its place.
      const used = cred?.authMode === "oauth" && resolved.authMode === "apiKey" ? undefined : cred;
      const preview = used?.secret.preview() ?? fastEntry.preview ?? "****";
      let expiry = "";
      if (used?.expiresAt !== undefined && Number.isFinite(used.expiresAt)) {
        const date = new Date(used.expiresAt);
        if (!Number.isNaN(date.getTime())) expiry = ` · expires ${date.toISOString()}`;
      }
      const hostNote = used?.meta?.enterpriseHost ? ` · host ${used.meta.enterpriseHost}` : "";
      const flowNote = used?.meta?.oauthFlow ? ` · ${used.meta.oauthFlow}` : "";
      const overridden = resolved.source === "env" || resolved.source === "key-file";
      const overrideNote =
        overridden && fastEntry.overrideNote !== undefined ? ` — ${fastEntry.overrideNote}` : "";
      writeOut(
        io,
        `  ${vendor}: ${resolved.authMode} (${source}) ${preview}${expiry}${hostNote}${flowNote}${overrideNote}\n`,
      );
    } else if (cred !== undefined) {
      let expiry = "";
      if (typeof cred.expiresAt === "number" && Number.isFinite(cred.expiresAt)) {
        const d = new Date(cred.expiresAt);
        if (!Number.isNaN(d.getTime())) expiry = ` · expires ${d.toISOString()}`;
      }
      const hostNote = cred.meta?.enterpriseHost ? ` · host ${cred.meta.enterpriseHost}` : "";
      const flowNote = cred.meta?.oauthFlow ? ` · ${cred.meta.oauthFlow}` : "";
      writeOut(
        io,
        `  ${vendor}: ${cred.authMode} (${cred.source ?? "manual"}) ${cred.secret.preview()}${expiry}${hostNote}${flowNote}\n`,
      );
    } else if (fastEntry?.source === "env") {
      writeOut(
        io,
        `  ${vendor}: apiKey (env ${fastEntry.envVar}) — not stored; available as a fallback${fastEntry.overrideNote !== undefined ? ` — ${fastEntry.overrideNote}` : ""}\n`,
      );
    } else if (fastEntry?.source === "key-file") {
      writeOut(
        io,
        `  ${vendor}: apiKey (key file ${fastEntry.keyFile}) — not stored${fastEntry.overrideNote !== undefined ? ` — ${fastEntry.overrideNote}` : ""}\n`,
      );
    } else if (vendor === "vertex") {
      writeOut(io, "  vertex: not configured (run `omega auth login --vertex --adc`)\n");
    } else {
      const envFallback = vendorEnvApiKey(vendor, env);
      writeOut(
        io,
        envFallback !== undefined
          ? `  ${vendor}: apiKey (env ${envFallback.envVar}) — not stored; available as a fallback\n`
          : `  ${vendor}: not configured\n`,
      );
    }
  }
  const awsProfile = savedAwsProfile(env), awsRegion = awsProfile && ownField(awsProfile, "region"); if (awsProfile !== undefined) writeOut(io, `  bedrock: AWS profile "${maskEchoedSpan(awsProfile.profile)}"${awsRegion !== undefined ? ` · ${awsRegion}` : ""} (its keys stay with AWS)\n`); const claudeStatus =
    io.probeClaudeCodeAuth !== undefined
      ? await io.probeClaudeCodeAuth()
      : await probeClaudeCodeAuthStatus({
          env,
          ...(io.locateClaudeCode !== undefined ? { locateClaudeCode: io.locateClaudeCode } : {}),
        });
  writeOut(
    io,
    claudeCodeStatusLine({
      env,
      ...(io.locateClaudeCode !== undefined ? { locateClaudeCode: io.locateClaudeCode } : {}),
      status: claudeStatus,
    }),
  );
  const home = env.HOME?.trim() || env.USERPROFILE?.trim();
  const detectedUnused = detectReusableLoginEntries({
    ...(home ? { home } : {}),
    ...(env.CODEX_HOME?.trim() ? { codexHome: env.CODEX_HOME.trim() } : {}),
    ...(env.CLAUDE_CONFIG_DIR?.trim() ? { claudeConfigDir: env.CLAUDE_CONFIG_DIR.trim() } : {}),
    env,
  }).filter((entry) => {
    if (entry.source !== "file") return false;
    const mapped =
      entry.vendor === "codex"
        ? "openai"
        : entry.vendor === "claude-code"
          ? "anthropic"
          : "github-copilot";
    return config.credentials[mapped] === undefined;
  });
  if (detectedUnused.length > 0) {
    writeOut(
      io,
      `  found, not used yet: ${detectedUnused.map((entry) => reusableLoginLabel(entry.vendor)).join(", ")}\n`,
    );
  }
  return (fastReport.credentialStoreErrors?.length ?? 0) > 0 ? 1 : 0;
}

async function authLogout(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  rest: readonly string[],
): Promise<number> {
  const json = hasFlag(rest, "--json");
  const writeJson = (payload: Record<string, unknown>): void => {
    writeOut(io, `${JSON.stringify(payload)}\n`);
  };
  const unknownFlags = unknownLogoutFlags(rest, env);
  if (hasFlag(rest, "--all")) {
    const allowedWithAll = new Set(["--all", "--json", "--yes", "-y", "--help", "-h"]);
    for (const arg of rest) {
      if (arg === "--") break;
      if (arg.startsWith("-") && !allowedWithAll.has(arg)) {
        const msg = `Unknown logout option: ${formatUnknownFlagForError(arg)}. Run \`omega auth --help\` for supported flags.`;
        if (json) writeJson({ ok: false, loggedOut: false, error: msg });
        else writeErr(io, `${msg}\n`);
        return 2;
      }
    }
  } else if (unknownFlags.length > 0) {
    const preResolved = resolveVendorArgument(rest, undefined, env);
    const hasExplicitTarget =
      rest.some((arg) => arg === "--claude-token" || arg.startsWith("--claude-token=")) ||
      preResolved.kind === "vendor" ||
      (preResolved.kind === "unknown" &&
        (normalizeProviderId(preResolved.token) === "future-agi" ||
          preResolved.token.trim().toLowerCase() === "custom"));
    if (!hasExplicitTarget) {
      const msg = `Unknown logout option: ${formatUnknownFlagForError(unknownFlags[0]!)}. Run \`omega auth --help\` for supported flags.`;
      if (json) writeJson({ ok: false, loggedOut: false, error: msg });
      else writeErr(io, `${msg}\n`);
      return 2;
    }
    for (const ignoredFlag of unknownFlags) {
      writeErr(
        io,
        `Warning: ignoring unrecognized logout option ${formatUnknownFlagForError(ignoredFlag)}. Run \`omega auth --help\` for supported flags.\n`,
      );
    }
  }
  if (rest.some((arg) => arg === "--claude-token" || arg.startsWith("--claude-token="))) {
    // Only the quarantined Claude subscription token, after a typed y or --yes.
    const repairStaleDefault =
      (await store.load().catch(() => undefined))?.credentials.anthropic?.authMode === "oauth";
    let capturedOut = "";
    let capturedErr = "";
    const claudeIo: AuthCommandIo = json
      ? {
          ...io,
          stdout: {
            write: (v: string) => {
              capturedOut += v;
              return true;
            },
          },
          stderr: {
            write: (v: string) => {
              capturedErr += v;
              return true;
            },
          },
        }
      : io;
    let code: number;
    try {
      code = await removeUnusedClaudeToken(claudeTokenContext(claudeIo), store, rest);
    } catch (error) {
      const detail =
        error instanceof SyntaxError
          ? "not valid JSON"
          : error instanceof Error
            ? error.message
            : String(error);
      const msg = `Could not read connect store (${store.file}): ${detail}`;
      if (json) writeJson({ ok: false, loggedOut: false, error: msg });
      else writeErr(io, `${msg}\n`);
      return 1;
    }
    if (code === 0) {
      try {
        await scrubConnectStoreBackup(store.file, "anthropic-claude-token");
      } catch (error) {
        const detail =
          error instanceof SyntaxError
            ? "not valid JSON"
            : error instanceof Error
              ? error.message
              : String(error);
        const msg = `Could not update connect store backup (${store.file}.bak): ${detail}`;
        if (json) writeJson({ ok: false, loggedOut: false, error: msg });
        else writeErr(io, `${msg}\n`);
        return 1;
      }
      scrubConnectBackups(backupsHome(store, env), "anthropic-claude-token");
    }
    if (code === 0 && repairStaleDefault) {
      const remaining = await store.load().catch(() => undefined);
      if (
        remaining !== undefined &&
        remaining.credentials.anthropic === undefined &&
        !(await anthropicStillResolves(store, env))
      ) {
        const fallback = await findFallbackLogoutVendor(
          "anthropic",
          remaining,
          logoutProviderStore(store, env),
          env,
        );
        const repaired =
          !defaultStillWorks(store, "anthropic", env) &&
          repairDefaultUserChatBackendOnLogout(
            chatConfigHome(store.dir, env),
            "anthropic",
            fallback.vendor !== undefined &&
              (io.store !== undefined || savedProfileHomes(env) === undefined)
              ? {
                  backend: fallback.vendor,
                  model: defaultModelForVendor(
                    fallback.vendor,
                    remaining.credentials[fallback.vendor]?.authMode ?? "apiKey",
                  ),
                }
              : undefined,
          );
        if (!defaultStillWorks(store, "anthropic", env))
          repairProjectChatBackendOnLogout(io.workspaceRoot ?? process.cwd(), "anthropic");
        if (
          !json &&
          repaired &&
          fallback.vendor === undefined &&
          fallback.skippedByPolicy.length > 0
        ) {
          writeOut(
            io,
            `Cleared default backend (remaining stored ${fallback.skippedByPolicy.length === 1 ? "provider" : "providers"} ${fallback.skippedByPolicy.join(", ")} blocked by managed policy).\n`,
          );
        }
      }
    }
    if (json) {
      if (code === 0) {
        const removed =
          /\bremoved\b/i.test(capturedOut) && !/\bnothing removed\b/i.test(capturedOut);
        if (removed) {
          writeJson({
            ok: true,
            loggedOut: true,
            revokedRemote: false,
            removedLocal: true,
            removed: ["claude-token"],
          });
        } else {
          writeJson({
            ok: true,
            loggedOut: false,
            revokedRemote: false,
            removedLocal: false,
            removed: [],
            message: capturedOut.trim() || "Nothing removed.",
          });
        }
      } else {
        writeJson({
          ok: false,
          loggedOut: false,
          error: (capturedErr || capturedOut).trim() || "Could not remove Claude token.",
        });
      }
    }
    return code;
  }
  const providerStore = env["OMEGA_PROVIDERS_FILE"]?.trim()
    ? new OmegaProviderStore({ env })
    : new OmegaProviderStore({ env, dir: store.dir });
  const formatStoreError = (
    action: string,
    label: string,
    filePath: string,
    error: unknown,
  ): string => {
    const detail =
      error instanceof SyntaxError
        ? "not valid JSON"
        : error instanceof Error
          ? error.message
          : String(error);
    return `Could not ${action} ${label} (${filePath}): ${detail}`;
  };
  if (hasFlag(rest, "--all")) {
    const storeErrors: string[] = [];
    // With a profile saved by `omega profiles use`, the keys of both homes go: a chat can use either.
    const homes: {
      readonly store: OmegaConnectStore;
      readonly providerStore: OmegaProviderStore;
      credentials: Partial<Record<string, ConnectCredential>>;
      accounts: Awaited<ReturnType<OmegaProviderStore["list"]>>["accounts"];
    }[] = [{ store, providerStore, credentials: {}, accounts: [] }];
    if (io.store === undefined && savedProfileHomes(env) !== undefined) {
      const [other] = keyStores([connectHomeDir(env)], env);
      homes.push({
        store: other!.connectStore,
        providerStore: other!.providerStore,
        credentials: {},
        accounts: [],
      });
    }
    for (const home of homes) {
      try {
        home.credentials = (await home.store.load()).credentials as Partial<
          Record<string, ConnectCredential>
        >;
      } catch (error) {
        storeErrors.push(formatStoreError("read", "connect store", home.store.file, error));
      }
      try {
        home.accounts = (await home.providerStore.list()).accounts.filter(
          (a) => (Object.hasOwn(a, "provenance") ? a.provenance : undefined) !== "connect-v1",
        );
      } catch (error) {
        storeErrors.push(
          formatStoreError("read", "providers store", home.providerStore.file, error),
        );
      }
    }
    const removedVendors: string[] = [];
    let authKeyring: MultiProviderKeyring | undefined;
    let storedGateway: StoredGatewayAuth | undefined;
    try {
      authKeyring = loadAuthKeyringStrict(env);
      storedGateway = loadGatewayAuthStrict(env);
    } catch (error) {
      storeErrors.push(formatStoreError("read", "auth store", resolveGatewayAuthPath(env), error));
    }
    const logoutCandidates = Array.from(
      new Set<string>([
        ...VENDORS,
        ...configuredOAuthProviderIds(env),
        ...homes.flatMap((home) => Object.keys(home.credentials)),
        ...ALL_AUTH_PROVIDERS.filter((id) => id !== "future-agi"),
        ...homes.flatMap((home) => home.accounts.map((a) => a.providerId)),
      ]),
    );
    let oauthRevokedAny = false;
    for (const candidate of logoutCandidates) {
      const authProviderId = normalizeProviderId(candidate);
      let removedAny = false;
      for (const home of homes) {
        const stored = home.credentials[candidate];
        if (stored === undefined) continue;
        let oauthProvider: ReturnType<typeof resolveOAuthProviderConfig>;
        if (stored.authMode === "oauth") {
          try {
            oauthProvider = resolveOAuthProviderConfig(candidate as ConnectVendor, {
              env,
              ...(stored.meta?.snowflakeAccount !== undefined
                ? { account: stored.meta.snowflakeAccount }
                : {}),
              ...(stored.meta?.enterpriseHost !== undefined
                ? { enterpriseUrl: stored.meta.enterpriseHost }
                : {}),
            });
          } catch {
            oauthProvider = undefined;
          }
        }
        if (oauthProvider?.revokeUrl !== undefined) {
          const revoked = await revokeOAuthToken({
            provider: oauthProvider,
            accessToken: stored.secret.reveal(),
            fetch: io.fetch ?? fetch,
          })
            .then(() => true)
            .catch(() => false);
          if (revoked) oauthRevokedAny = true;
        }
        try {
          await home.store.clearCredential(candidate as ConnectVendor);
          removedAny = true;
        } catch (error) {
          storeErrors.push(formatStoreError("update", "connect store", home.store.file, error));
        }
      }
      for (const home of homes)
        for (const acct of home.accounts.filter((a) => a.providerId === candidate)) {
          try {
            if (await home.providerStore.removeAccount(acct.id)) {
              removedAny = true;
            }
          } catch (error) {
            storeErrors.push(
              formatStoreError("update", "providers store", home.providerStore.file, error),
            );
          }
        }
      if (
        authProviderId !== undefined &&
        authKeyring !== undefined &&
        authKeyring.providers[authProviderId] !== undefined
      ) {
        try {
          if (removeProviderCredential(authProviderId, env).removed) {
            removedAny = true;
          }
        } catch (error) {
          storeErrors.push(
            formatStoreError("update", "auth store", resolveGatewayAuthPath(env), error),
          );
        }
      }
      if (removedAny) {
        removedVendors.push(candidate);
        repairDefaultUserChatBackendOnLogout(chatConfigHome(store.dir, env), candidate, undefined);
        repairProjectChatBackendOnLogout(io.workspaceRoot ?? process.cwd(), candidate);
      }
    }
    let gatewayRemoteRevoked = true;
    let removedGateway = false;
    if (authKeyring !== undefined && storedGateway !== undefined) {
      gatewayRemoteRevoked = await logoutGatewaySession({
        gatewayUrl: storedGateway.gatewayUrl,
        authUrl: resolveGatewayAuthUrl(storedGateway),
        accessToken: storedGateway.accessToken,
        ...(storedGateway.refreshToken !== undefined ? { refreshToken: storedGateway.refreshToken } : {}),
        ...(storedGateway.deviceId !== undefined ? { deviceId: storedGateway.deviceId } : {}),
        ...(storedGateway.expiresAt !== undefined ? { expiresAt: storedGateway.expiresAt } : {}),
        ...(io.fetch !== undefined ? { fetchImpl: io.fetch } : {}),
      });
      try {
        removedGateway = removeGatewayCredentialOnly(env);
      } catch (error) {
        storeErrors.push(
          formatStoreError("update", "auth store", resolveGatewayAuthPath(env), error),
        );
      }
    }
    if (removedGateway) {
      removedVendors.push("gateway");
      repairDefaultUserChatBackendOnLogout(chatConfigHome(store.dir, env), "gateway", undefined);
      repairProjectChatBackendOnLogout(io.workspaceRoot ?? process.cwd(), "gateway");
    }
    for (const home of homes) {
      try {
        await scrubConnectStoreBackup(home.store.file, "all");
      } catch (error) {
        storeErrors.push(
          formatStoreError("update", "connect store backup", `${home.store.file}.bak`, error),
        );
      }
      try {
        await home.providerStore.scrubBackupForProvider("all");
      } catch (error) {
        storeErrors.push(
          formatStoreError(
            "update",
            "providers store backup",
            `${home.providerStore.file}.bak`,
            error,
          ),
        );
      }
    }
    try {
      scrubAuthKeyringBackup("all", env);
    } catch (error) {
      storeErrors.push(
        formatStoreError(
          "update",
          "auth store backup",
          `${resolveGatewayAuthPath(env)}.bak`,
          error,
        ),
      );
    }
    const yes = takeBackEnvKeys(env);
    if (yes.error !== undefined) storeErrors.push(yes.error);
    const scrubbedUpgradeBackups = [
      ...new Set([backupsHome(store, env), connectHomeDir(env)]),
    ].reduce((sum, home) => sum + scrubConnectBackups(home), 0);
    const revokedRemote = removedGateway ? gatewayRemoteRevoked : oauthRevokedAny;
    const removedLocal =
      removedVendors.length > 0 || scrubbedUpgradeBackups > 0 || yes.line !== undefined;
    if (json) {
      if (storeErrors.length > 0) {
        writeJson({
          ok: false,
          loggedOut: false,
          revokedRemote,
          removedLocal,
          removed: removedVendors,
          error: storeErrors.join("; "),
        });
        return 1;
      }
      if (removedLocal) {
        writeJson({
          ok: true,
          loggedOut: true,
          revokedRemote,
          removedLocal: true,
          removed: [...new Set([...removedVendors, ...vendorsOfEnvKeys(yes.names ?? [])])],
          ...(yes.names !== undefined ? { envKeysNoLongerUsed: yes.names } : {}),
        });
      } else {
        writeJson({
          ok: true,
          loggedOut: false,
          revokedRemote: false,
          removedLocal: false,
          removed: [],
          message: "No stored credentials; nothing removed.",
        });
      }
      return 0;
    }
    if (removedVendors.length > 0) {
      writeOut(io, `Removed stored credentials for: ${removedVendors.join(", ")}.\n`);
    } else if (scrubbedUpgradeBackups > 0 && storeErrors.length === 0) {
      writeOut(io, "Removed stored credentials from upgrade backups.\n");
    }
    if (yes.line !== undefined) writeOut(io, `${yes.line}\n`);
    if (removedGateway && !gatewayRemoteRevoked) {
      writeErr(
        io,
        "Warning: local gateway credential removed, but remote session revocation failed; the session may still be active on the server.\n",
      );
    }
    if (storeErrors.length > 0) {
      for (const errLine of storeErrors) {
        writeErr(io, `${errLine}\n`);
      }
      return 1;
    }
    if (!removedLocal) {
      writeOut(io, "No stored credentials; nothing removed.\n");
    }
    return 0;
  }
  const resolvedVendor = resolveVendorArgument(rest, undefined, env);
  let vendor: ConnectVendor | undefined;
  if (resolvedVendor.kind === "none") {
    const isInteractive = io.isTty ?? Boolean(process.stdin.isTTY);
    if (!isInteractive) {
      if (!json) {
        writeErr(
          io,
          "Warning: `omega auth logout` without a vendor defaults to anthropic for compatibility; pass a vendor name (e.g. `omega auth logout anthropic`) or `--all`.\n",
        );
      }
      vendor = "anthropic";
    } else {
      const storeErrors: string[] = [];
      let credentialsById: Partial<Record<string, ConnectCredential>> = {};
      try {
        const loaded = await store.load();
        credentialsById = loaded.credentials as Partial<Record<string, ConnectCredential>>;
      } catch (error) {
        storeErrors.push(formatStoreError("read", "connect store", store.file, error));
      }
      const storedNames: string[] = [];
      let allProviderAccounts: Awaited<ReturnType<OmegaProviderStore["list"]>>["accounts"] = [];
      try {
        allProviderAccounts = (await providerStore.list()).accounts.filter(
          (a) => (Object.hasOwn(a, "provenance") ? a.provenance : undefined) !== "connect-v1",
        );
      } catch (error) {
        storeErrors.push(formatStoreError("read", "providers store", providerStore.file, error));
      }
      let authKeyring: MultiProviderKeyring | undefined;
      let storedGateway: StoredGatewayAuth | undefined;
      try {
        authKeyring = loadAuthKeyringStrict(env);
        storedGateway = loadGatewayAuthStrict(env);
      } catch (error) {
        storeErrors.push(
          formatStoreError("read", "auth store", resolveGatewayAuthPath(env), error),
        );
      }
      const logoutCandidates = Array.from(
        new Set<string>([
          ...VENDORS,
          ...configuredOAuthProviderIds(env),
          ...Object.keys(credentialsById),
          ...ALL_AUTH_PROVIDERS.filter((id) => id !== "future-agi"),
          ...allProviderAccounts.map((a) => a.providerId),
        ]),
      );
      for (const candidate of logoutCandidates) {
        const hasConnect = credentialsById[candidate] !== undefined;
        const accounts = allProviderAccounts.filter((a) => a.providerId === candidate);
        const authProviderId = normalizeProviderId(candidate);
        const hasKeyring =
          authProviderId !== undefined && authKeyring?.providers[authProviderId] !== undefined;
        if (hasConnect || accounts.length > 0 || hasKeyring) {
          storedNames.push(candidate);
        }
      }
      if (storedGateway !== undefined) {
        storedNames.push("gateway");
      }
      if (storeErrors.length > 0) {
        if (json) {
          writeJson({ ok: false, loggedOut: false, error: storeErrors.join("; ") });
        } else {
          if (storedNames.length > 0) {
            writeErr(io, `Stored credentials: ${storedNames.join(", ")}.\n`);
          }
          for (const errLine of storeErrors) {
            writeErr(io, `${errLine}\n`);
          }
        }
        return 1;
      }
      const promptMsg =
        "Specify a vendor to log out: omega auth logout <vendor>  (or omega auth logout --all; for custom providers, run omega providers remove <id>).";
      if (json) {
        writeJson({
          ok: false,
          loggedOut: false,
          error: promptMsg,
          ...(storedNames.length > 0 ? { stored: storedNames } : {}),
        });
      } else {
        if (storedNames.length > 0) {
          writeErr(io, `Stored credentials: ${storedNames.join(", ")}.\n`);
        } else {
          writeErr(io, "No stored vendor credentials found.\n");
        }
        writeErr(io, `${promptMsg}\n`);
      }
      return UNKNOWN_VENDOR_EXIT_CODE;
    }
  } else if (resolvedVendor.kind === "vendor") {
    vendor = resolvedVendor.vendor;
  }
  if (resolvedVendor.kind === "unknown") {
    const tokenLower = resolvedVendor.token.trim().toLowerCase();
    if (normalizeProviderId(tokenLower) === "future-agi") {
      let storedGateway: StoredGatewayAuth | undefined;
      try {
        storedGateway = loadGatewayAuthStrict(env);
      } catch (error) {
        const msg = formatStoreError("read", "auth store", resolveGatewayAuthPath(env), error);
        if (json) writeJson({ ok: false, loggedOut: false, error: msg });
        else writeErr(io, `${msg}\n`);
        return 1;
      }
      if (storedGateway === undefined) {
        try {
          scrubAuthKeyringBackup("future-agi", env);
        } catch (error) {
          const msg = formatStoreError(
            "update",
            "auth store backup",
            `${resolveGatewayAuthPath(env)}.bak`,
            error,
          );
          if (json) writeJson({ ok: false, loggedOut: false, error: msg });
          else writeErr(io, `${msg}\n`);
          return 1;
        }
        if (json) {
          writeJson({
            ok: true,
            loggedOut: false,
            revokedRemote: false,
            removedLocal: false,
            removed: [],
            message: "Not logged in.",
          });
        } else {
          writeOut(io, "No gateway credential stored; nothing removed.\n");
        }
        return 0;
      }
      const revokedRemote = await logoutGatewaySession({
        gatewayUrl: storedGateway.gatewayUrl,
        authUrl: resolveGatewayAuthUrl(storedGateway),
        accessToken: storedGateway.accessToken,
        ...(storedGateway.refreshToken !== undefined ? { refreshToken: storedGateway.refreshToken } : {}),
        ...(storedGateway.deviceId !== undefined ? { deviceId: storedGateway.deviceId } : {}),
        ...(storedGateway.expiresAt !== undefined ? { expiresAt: storedGateway.expiresAt } : {}),
        ...(io.fetch !== undefined ? { fetchImpl: io.fetch } : {}),
      });
      let removedGateway = false;
      try {
        removedGateway = removeGatewayCredentialOnly(env);
      } catch (error) {
        const msg = formatStoreError("update", "auth store", resolveGatewayAuthPath(env), error);
        if (json)
          writeJson({
            ok: false,
            loggedOut: false,
            revokedRemote,
            removedLocal: false,
            error: msg,
          });
        else writeErr(io, `${msg}\n`);
        return 1;
      }
      try {
        scrubAuthKeyringBackup("future-agi", env);
      } catch (error) {
        const msg = formatStoreError(
          "update",
          "auth store backup",
          `${resolveGatewayAuthPath(env)}.bak`,
          error,
        );
        if (json)
          writeJson({
            ok: false,
            loggedOut: false,
            revokedRemote,
            removedLocal: removedGateway,
            error: msg,
          });
        else writeErr(io, `${msg}\n`);
        return 1;
      }
      if (removedGateway) {
        repairDefaultUserChatBackendOnLogout(chatConfigHome(store.dir, env), "gateway", undefined);
        repairProjectChatBackendOnLogout(io.workspaceRoot ?? process.cwd(), "gateway");
        if (json) {
          writeJson({
            ok: true,
            loggedOut: true,
            revokedRemote,
            removedLocal: true,
            removed: ["gateway"],
          });
        } else {
          writeOut(io, "Removed stored credentials for: gateway.\n");
          if (!revokedRemote) {
            writeErr(
              io,
              "Warning: local gateway credential removed, but remote session revocation failed; the session may still be active on the server.\n",
            );
          }
        }
      } else {
        if (json) {
          writeJson({
            ok: true,
            loggedOut: false,
            revokedRemote,
            removedLocal: false,
            removed: [],
            message: "Not logged in.",
          });
        } else {
          writeOut(io, "No gateway credential stored; nothing removed.\n");
        }
      }
      return 0;
    }
    if (tokenLower === "custom") {
      let authKeyring: MultiProviderKeyring;
      try {
        authKeyring = loadAuthKeyringStrict(env);
      } catch (error) {
        const msg = formatStoreError("read", "auth store", resolveGatewayAuthPath(env), error);
        if (json) writeJson({ ok: false, loggedOut: false, error: msg });
        else writeErr(io, `${msg}\n`);
        return 1;
      }
      if (authKeyring.providers["custom"] === undefined) {
        try {
          scrubAuthKeyringBackup("custom", env);
        } catch (error) {
          const msg = formatStoreError(
            "update",
            "auth store backup",
            `${resolveGatewayAuthPath(env)}.bak`,
            error,
          );
          if (json) writeJson({ ok: false, loggedOut: false, error: msg });
          else writeErr(io, `${msg}\n`);
          return 1;
        }
        if (json) {
          writeJson({
            ok: true,
            loggedOut: false,
            revokedRemote: false,
            removedLocal: false,
            vendor: "custom",
            removed: [],
            message: "No custom credential stored; nothing removed.",
          });
        } else {
          writeOut(io, "No custom credential stored; nothing removed.\n");
        }
        return 0;
      }
      let removedCustom = false;
      try {
        removedCustom = removeProviderCredential("custom", env).removed;
      } catch (error) {
        const msg = formatStoreError("update", "auth store", resolveGatewayAuthPath(env), error);
        if (json) writeJson({ ok: false, loggedOut: false, error: msg });
        else writeErr(io, `${msg}\n`);
        return 1;
      }
      try {
        scrubAuthKeyringBackup("custom", env);
      } catch (error) {
        const msg = formatStoreError(
          "update",
          "auth store backup",
          `${resolveGatewayAuthPath(env)}.bak`,
          error,
        );
        if (json)
          writeJson({ ok: false, loggedOut: false, removedLocal: removedCustom, error: msg });
        else writeErr(io, `${msg}\n`);
        return 1;
      }
      if (removedCustom) {
        repairDefaultUserChatBackendOnLogout(chatConfigHome(store.dir, env), "custom", undefined);
        repairProjectChatBackendOnLogout(io.workspaceRoot ?? process.cwd(), "custom");
        if (json) {
          writeJson({
            ok: true,
            loggedOut: true,
            revokedRemote: false,
            removedLocal: true,
            vendor: "custom",
            removed: ["custom"],
          });
        } else {
          writeOut(io, "Removed stored credentials for: custom.\n");
        }
      } else {
        if (json) {
          writeJson({
            ok: true,
            loggedOut: false,
            revokedRemote: false,
            removedLocal: false,
            vendor: "custom",
            removed: [],
            message: "No custom credential stored; nothing removed.",
          });
        } else {
          writeOut(io, "No custom credential stored; nothing removed.\n");
        }
      }
      return 0;
    }
    const [{ loadModelRegistry }, { loadCustomProviders }] = await Promise.all([
      import("./connect/model-registry-overlay.js"),
      import("./chat/custom-providers/load.js"),
    ]);
    const customIds = new Set<string>([
      ...loadModelRegistry({ env }).providers.map((p) => p.id.toLowerCase()),
      ...loadCustomProviders(env).map((p) => p.id.toLowerCase()),
    ]);
    if (customIds.has(tokenLower)) {
      const msg = `Custom provider '${tokenLower}' is managed separately from built-in vendors. Remove it with \`omega providers remove ${tokenLower}\`.`;
      if (json) writeJson({ ok: false, loggedOut: false, error: msg });
      else writeErr(io, `${msg}\n`);
      return UNKNOWN_VENDOR_EXIT_CODE;
    }
    const msg = unknownVendorMessage(resolvedVendor.token, "auth logout", vendorNameFlag(rest));
    if (json) writeJson({ ok: false, loggedOut: false, error: msg.trim() });
    else writeErr(io, msg);
    return UNKNOWN_VENDOR_EXIT_CODE;
  }
  if (vendor === undefined) {
    if (json) writeJson({ ok: false, loggedOut: false, error: "Unsupported vendor." });
    return UNKNOWN_VENDOR_EXIT_CODE;
  }
  const storeErrors: string[] = [];
  let stored: ConnectCredential | undefined;
  try {
    const loaded = await store.load();
    stored = loaded.credentials[vendor];
  } catch (error) {
    storeErrors.push(formatStoreError("read", "connect store", store.file, error));
  }
  let providerAccounts: Awaited<ReturnType<OmegaProviderStore["accountsFor"]>> = [];
  try {
    providerAccounts = (await providerStore.accountsFor(vendor)).filter(
      (a) => (Object.hasOwn(a, "provenance") ? a.provenance : undefined) !== "connect-v1",
    );
  } catch (error) {
    storeErrors.push(formatStoreError("read", "providers store", providerStore.file, error));
  }
  const authProviderId = normalizeProviderId(vendor);
  let authKeyring: MultiProviderKeyring | undefined;
  if (authProviderId !== undefined) {
    try {
      authKeyring = loadAuthKeyringStrict(env);
    } catch (error) {
      storeErrors.push(formatStoreError("read", "auth store", resolveGatewayAuthPath(env), error));
    }
  }
  let removedFromConnect = false;
  let removedProviderAccounts = 0;
  let removedFromKeyring = false;
  let revokedRemote = false;
  if (stored !== undefined) {
    let oauthProvider: ReturnType<typeof resolveOAuthProviderConfig>;
    if (stored.authMode === "oauth") {
      try {
        oauthProvider = resolveOAuthProviderConfig(vendor, {
          env,
          ...(stored.meta?.snowflakeAccount !== undefined
            ? { account: stored.meta.snowflakeAccount }
            : {}),
          ...(stored.meta?.enterpriseHost !== undefined
            ? { enterpriseUrl: stored.meta.enterpriseHost }
            : {}),
        });
      } catch {
        // Logout must always clear stored credentials even if provider env or config is missing/invalid.
        oauthProvider = undefined;
      }
    }
    if (oauthProvider?.revokeUrl !== undefined) {
      revokedRemote = await revokeOAuthToken({
        provider: oauthProvider,
        accessToken: stored.secret.reveal(),
        fetch: io.fetch ?? fetch,
      })
        .then(() => true)
        .catch(() => false);
    }
    try {
      await store.clearCredential(vendor);
      removedFromConnect = true;
    } catch (error) {
      storeErrors.push(formatStoreError("update", "connect store", store.file, error));
    }
  }
  for (const acct of providerAccounts) {
    try {
      if (await providerStore.removeAccount(acct.id)) {
        removedProviderAccounts += 1;
      }
    } catch (error) {
      storeErrors.push(formatStoreError("update", "providers store", providerStore.file, error));
    }
  }
  if (authProviderId !== undefined && authKeyring?.providers[authProviderId] !== undefined) {
    try {
      removedFromKeyring = removeProviderCredential(authProviderId, env).removed;
    } catch (error) {
      storeErrors.push(
        formatStoreError("update", "auth store", resolveGatewayAuthPath(env), error),
      );
    }
  }
  try {
    await scrubConnectStoreBackup(store.file, vendor);
  } catch (error) {
    storeErrors.push(
      formatStoreError("update", "connect store backup", `${store.file}.bak`, error),
    );
  }
  try {
    await providerStore.scrubBackupForProvider(vendor);
  } catch (error) {
    storeErrors.push(
      formatStoreError("update", "providers store backup", `${providerStore.file}.bak`, error),
    );
  }
  if (authProviderId !== undefined) {
    try {
      scrubAuthKeyringBackup(authProviderId, env);
    } catch (error) {
      storeErrors.push(
        formatStoreError(
          "update",
          "auth store backup",
          `${resolveGatewayAuthPath(env)}.bak`,
          error,
        ),
      );
    }
  }
  const yes = takeBackEnvKeys(env, vendor, store.dir);
  if (yes.error !== undefined) storeErrors.push(yes.error);
  const removedAny = removedFromConnect || removedProviderAccounts > 0 || removedFromKeyring;
  if (removedAny) {
    // Repair global default backend in config.json if it pointed at the removed vendor so other projects stay usable.
    const next = io.store ?? savedKeyStore(env);
    const remaining = await next.load().catch(() => undefined);
    const fallback = await findFallbackLogoutVendor(
      vendor,
      remaining,
      next.dir === store.dir ? providerStore : logoutProviderStore(next, env),
      env,
    );
    const repaired =
      !defaultStillWorks(store, vendor, env) &&
      repairDefaultUserChatBackendOnLogout(
        chatConfigHome(store.dir, env),
        vendor,
        fallback.vendor !== undefined &&
          (io.store !== undefined || savedProfileHomes(env) === undefined) // a key of only one profile is no default for all
          ? {
              backend: fallback.vendor,
              model: defaultModelForVendor(
                fallback.vendor,
                remaining?.credentials[fallback.vendor]?.authMode ?? "apiKey",
              ),
            }
          : undefined,
      );
    if (!defaultStillWorks(store, vendor, env))
      repairProjectChatBackendOnLogout(io.workspaceRoot ?? process.cwd(), vendor);
    if (!json) {
      const removedLocations: string[] = [];
      if (removedFromConnect) removedLocations.push(store.file);
      if (removedProviderAccounts > 0)
        removedLocations.push(
          `${providerStore.file} (${removedProviderAccounts} account${removedProviderAccounts === 1 ? "" : "s"})`,
        );
      if (removedFromKeyring) removedLocations.push("auth.json");
      writeOut(io, `Removed ${vendor} credential from ${removedLocations.join(", ")}.\n`);
      if (repaired && fallback.vendor === undefined && fallback.skippedByPolicy.length > 0) {
        writeOut(
          io,
          `Cleared default backend (remaining stored ${fallback.skippedByPolicy.length === 1 ? "provider" : "providers"} ${fallback.skippedByPolicy.join(", ")} blocked by managed policy).\n`,
        );
      }
    }
  }
  if (!json && yes.line !== undefined) writeOut(io, `${yes.line}\n`);
  if (storeErrors.length > 0) {
    if (json) {
      writeJson({
        ok: false,
        loggedOut: false,
        revokedRemote,
        removedLocal: removedAny,
        vendor,
        removed: removedAny ? [vendor] : [],
        error: storeErrors.join("; "),
      });
    } else {
      for (const errLine of storeErrors) {
        writeErr(io, `${errLine}\n`);
      }
    }
    return 1;
  }
  const scrubbedBackups = scrubConnectBackups(backupsHome(store, env), vendor);
  const removedLocal = removedAny || scrubbedBackups > 0 || yes.line !== undefined;
  if (json) {
    if (removedLocal) {
      writeJson({
        ok: true,
        loggedOut: true,
        revokedRemote,
        removedLocal: true,
        vendor,
        removed: [vendor],
        ...(yes.names !== undefined ? { envKeysNoLongerUsed: yes.names } : {}),
      });
    } else {
      writeJson({
        ok: true,
        loggedOut: false,
        revokedRemote: false,
        removedLocal: false,
        vendor,
        removed: [],
        message: `No ${vendor} credential stored; nothing removed.`,
      });
    }
  } else if (!removedLocal) {
    // Nothing to remove: say so rather than report a removal that did not happen. (An env-var key
    // such as OPENAI_API_KEY is not stored here, so logout never affects it.)
    writeOut(io, `No ${vendor} credential stored; nothing removed.\n`);
  }
  return 0;
}

/** Whether managed policy permits switching the saved default to `candidate` after logout. */
function isLogoutFallbackPermitted(
  loadedManaged: ReturnType<typeof loadManagedSettings>,
  candidate: ConnectVendor,
  authMode: ConnectAuthMode,
): boolean {
  if (loadedManaged.failClosed === true) return false;
  const allowedProviders = loadedManaged.settings.auth?.allowedProviders;
  if (
    allowedProviders !== undefined &&
    !checkManagedLoginPolicy({ auth: { allowedProviders } }, { provider: candidate }).allowed
  ) {
    return false;
  }
  const model = defaultModelForVendor(candidate, authMode);
  return checkLoadedModelPolicy(loadedManaged, model, candidate).allowed;
}

/** Pick a remaining permitted vendor across connect, providers, and auth stores for logout default repair. */
async function findFallbackLogoutVendor(
  removedVendor: ConnectVendor,
  remaining: Awaited<ReturnType<OmegaConnectStore["load"]>> | undefined,
  providerStore: OmegaProviderStore,
  env: NodeJS.ProcessEnv,
): Promise<{
  readonly vendor: ConnectVendor | undefined;
  readonly skippedByPolicy: readonly ConnectVendor[];
}> {
  const loadedManaged = loadManagedSettings(env);
  const skippedByPolicy: ConnectVendor[] = [];
  const consider = (candidate: ConnectVendor, authMode: ConnectAuthMode): boolean => {
    if (isLogoutFallbackPermitted(loadedManaged, candidate, authMode)) {
      return true;
    }
    if (!skippedByPolicy.includes(candidate)) {
      skippedByPolicy.push(candidate);
    }
    return false;
  };
  if (remaining !== undefined) {
    for (const candidate of VENDORS) {
      if (candidate === removedVendor) continue;
      const cred = remaining.credentials[candidate];
      if (
        cred !== undefined &&
        canChatOn(candidate, cred, env) &&
        consider(candidate, cred.authMode)
      ) {
        return { vendor: candidate, skippedByPolicy };
      }
    }
  }
  for (const candidate of VENDORS) {
    if (candidate === removedVendor) continue;
    const hasProviderAccount = (await providerStore.accountsFor(candidate).catch(() => [])).some(
      (a) =>
        (Object.hasOwn(a, "provenance") ? a.provenance : undefined) !== "connect-v1" &&
        canChatOn(candidate, { authMode: a.authMethod }, env),
    );
    const candidateAuthId = normalizeProviderId(candidate);
    const authKey =
      candidateAuthId !== undefined ? getProviderCredential(candidateAuthId, env) : undefined;
    const hasAuthKey =
      authKey !== undefined && canChatOn(candidate, { authMode: authKey.authMethod }, env);
    if ((hasProviderAccount || hasAuthKey) && consider(candidate, "apiKey")) {
      return { vendor: candidate, skippedByPolicy };
    }
  }
  return { vendor: undefined, skippedByPolicy };
}

async function authLogin(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  rest: readonly string[],
  onFailureReason?: (reason: LoginFailureReason) => void,
): Promise<number> {
  // Reject unknown flags BEFORE vendor resolution so a typo like `--anthropc` or `--opneai`
  // never falls back to the default vendor and never sends another vendor's key to Anthropic.
  const badLoginFlag = unknownLoginFlag(rest, env);
  if (badLoginFlag !== undefined) {
    writeErr(
      io,
      `Unknown login option: ${formatUnknownFlagForError(badLoginFlag)}. Run \`omega auth --help\` for supported flags.\n`,
    );
    return 2;
  }
  // Vendor validation is the next thing this function does: an unknown vendor must not reach the
  // key prompt, the ToS gate, or `store.setCredential`. Falling back to the default here is how a
  // mistyped provider silently overwrote a real credential (OMEGA-QA-033).
  const vendor = vendorFromArgs(rest, env);
  if (vendor === undefined) {
    writeErr(
      io,
      unknownVendorMessage(unknownVendorToken(rest, env) ?? "", "login", vendorNameFlag(rest)),
    );
    return UNKNOWN_VENDOR_EXIT_CODE;
  }
  const loadedManaged = loadManagedSettings(env);
  if (loadedManaged.failClosed === true) {
    writeErr(
      io,
      `Login blocked by managed settings: managed settings failed closed (${loadedManaged.errors.join("; ") || "malformed admin file"}).\n`,
    );
    return 2;
  }
  const attemptMethod: ManagedLoginMethod =
    hasFlag(rest, "--device") || hasFlag(rest, "--headless")
      ? "oauth-device"
      : hasFlag(rest, "--adc") ||
          hasFlag(rest, "--oauth") ||
          hasFlag(rest, "--browser") ||
          hasFlag(rest, "--reuse") ||
          valueAfter(rest, "--enterprise-url") !== undefined ||
          valueAfter(rest, "--account") !== undefined
        ? "oauth-browser"
        : "api-key";
  const attemptOrg = valueAfter(rest, "--org") ?? env["OMEGA_ORG_ID"]?.trim();
  const managedLoginCheck = checkManagedLoginPolicy(loadedManaged.settings, {
    method: attemptMethod,
    provider: vendor,
    ...(attemptOrg !== undefined && attemptOrg.length > 0 ? { orgId: attemptOrg } : {}),
  });
  if (!managedLoginCheck.allowed) {
    writeErr(io, `Login blocked by managed settings: ${managedLoginCheck.reason}\n`);
    return 2;
  }
  const prompt = io.prompt ?? readLine;

  // --- OAuth paths: vendor support is validated BEFORE any terms gate. ---
  const wantsOAuth =
    hasFlag(rest, "--adc") ||
    hasFlag(rest, "--oauth") ||
    hasFlag(rest, "--device") ||
    hasFlag(rest, "--headless") ||
    hasFlag(rest, "--browser") ||
    valueAfter(rest, "--enterprise-url") !== undefined ||
    valueAfter(rest, "--account") !== undefined;
  // `--reuse` imports the selected vendor's existing CLI login read-only. Keep the historical
  // no-vendor form as the local Claude Code route; explicit `--anthropic --reuse` is the import.
  if (hasFlag(rest, "--reuse") && resolveVendorArgument(rest).kind === "none") {
    return await runClaudeCodeLoginAndPersist(
      io,
      store,
      env,
      hasFlag(rest, "--default") || hasFlag(rest, "--set-default"),
      rest,
    );
  }
  // Azure CLI is an official Entra sign-in, not a browser OAuth flow. Both `--oauth` and `--reuse`
  // select the read-only Azure CLI token importer so the shell and TUI use the same path.
  if (vendor === "azure" && (wantsOAuth || hasFlag(rest, "--reuse"))) {
    return await afterAccountSignIn(io, store, env, vendor, rest, await reuseForeignCredential(io, store, env, vendor, {
      ...(valueAfter(rest, "--resource") !== undefined ? { resourceName: valueAfter(rest, "--resource") } : {})
    }));
  } const proxied = hasFlag(rest, "--reuse") ? await reusedProxyLogin(vendor, rest, io) : undefined; if (proxied !== undefined) return proxied;

  if (hasFlag(rest, "--reuse")) {
    return await afterAccountSignIn(
      io,
      store,
      env,
      vendor,
      rest,
      await reuseForeignCredential(io, store, env, vendor, {
        acceptSubscriptionTerms: hasFlag(rest, "--accept-subscription-terms"),
        yesPassed: hasFlag(rest, "--yes"),
        ...(hasFlag(rest, "--add")
          ? {
              addToPool: true,
              ...(valueAfter(rest, "--label") !== undefined
                ? { accountLabel: valueAfter(rest, "--label")! }
                : {}),
            }
          : {}),
      }),
    );
  }

  // --- Subscription / OAuth paths: vendor support is validated BEFORE any terms gate! ---
  if (wantsOAuth) {
    const enterpriseUrl = valueAfter(rest, "--enterprise-url");
    const clientId = valueAfter(rest, "--client-id");
    // An editor login is the least-friction Copilot sign-in. Prefer importing it before starting
    // device OAuth, but fall through silently when the editor has no saved GitHub token.
    if (
      vendor === "github-copilot" &&
      !hasFlag(rest, "--device") &&
      !hasFlag(rest, "--headless") &&
      !hasFlag(rest, "--browser")
    ) {
      const reused = await reuseForeignCredential(io, store, env, vendor, {
        acceptSubscriptionTerms: hasFlag(rest, "--accept-subscription-terms"),
        yesPassed: hasFlag(rest, "--yes"),
        silentIfMissing: true,
        ...(enterpriseUrl !== undefined ? { enterpriseHost: enterpriseUrl } : {}),
      });
      if (reused !== -1) return await afterAccountSignIn(io, store, env, vendor, rest, reused);
    }
    const account = valueAfter(rest, "--account");
    return await afterAccountSignIn(
      io,
      store,
      env,
      vendor,
      rest,
      await oauthLogin(io, store, vendor, {
        env,
        acceptSubscriptionTerms: hasFlag(rest, "--accept-subscription-terms"),
        yesPassed: hasFlag(rest, "--yes"),
        forceDevice: hasFlag(rest, "--device") || hasFlag(rest, "--headless"),
        forceBrowser: hasFlag(rest, "--browser"),
        forceAdc: hasFlag(rest, "--adc") || vendor === "vertex", // its only account sign-in: gcloud's
        ...(enterpriseUrl !== undefined ? { enterpriseUrl } : {}),
        ...(clientId !== undefined ? { clientId } : {}),
        ...(account !== undefined ? { account } : {}),
        ...(attemptOrg !== undefined && attemptOrg.length > 0 ? { orgId: attemptOrg } : {}),
        ...(hasFlag(rest, "--add")
          ? {
              addToPool: true,
              ...(valueAfter(rest, "--label") !== undefined
                ? { accountLabel: valueAfter(rest, "--label")! }
                : {}),
            }
          : {}),
        ...(onFailureReason !== undefined ? { onFailureReason } : {}),
      }),
    );
  }

  // Accept a key via --key-stdin (piped or hidden TTY prompt), inline (--key <v>), or interactive hidden prompt.
  const inlineKey = valueAfter(rest, "--key");
  const keyStdin = hasFlag(rest, "--key-stdin");
  if (inlineKey !== undefined && keyStdin) {
    writeErr(io, "Pass either --key-stdin or --key, not both.\n");
    return 2;
  }
  let key = inlineKey ?? (keyStdin ? undefined : await misplacedLoginKey(rest, store));
  let again: (() => Promise<string>) | undefined;
  if (keyStdin) {
    if (io.readStdin !== undefined) {
      key = (await io.readStdin()).trim();
    } else if (io.prompt !== undefined || (io.isTty ?? Boolean(process.stdin.isTTY))) {
      key = await prompt(`Paste your ${vendor} API key (input hidden): `, { masked: true });
    } else {
      key = (await readAllStdinBytes()).trim();
    }
    if (key.length === 0) {
      writeErr(io, "No API key on stdin; nothing stored.\n");
      return 1;
    }
  } else if (key === undefined) {
    if (vendor === "vertex")
      writeErr(
        io,
        "Note: `omega chat --backend vertex` uses your Google Cloud sign-in, not an API key: run `gcloud auth application-default login`, then `omega login vertex --oauth`.\n",
      );
    if (io.prompt === undefined && io.isTty === false) {
      writeErr(
        io,
        `No API key provided. Pass --key-stdin or --key <value>, or run interactively.\n`,
      );
      return 1;
    }
    const local = LOCAL_SERVER_VENDORS.includes(vendor);
    again = async () =>
      local
        ? await prompt(
            `${vendor} is a local model server and needs no key. Paste one only if your server asks for it, else press Enter: `,
            { masked: true },
          )
        : await askForKey(prompt, `Paste your ${vendor} API key (input hidden): `);
    key = await again();
    if (local && pastedApiKey(key).length === 0) {
      writeOut(io, `Nothing to store. Start with: omega chat --backend ${vendor}\n`);
      return 0;
    }
  }
  return await storeApiKey(
    io,
    store,
    env,
    vendor,
    key,
    hasFlag(rest, "--yes"),
    hasFlag(rest, "--default") || hasFlag(rest, "--set-default"),
    onFailureReason,
    again,
    hasFlag(rest, "--add"),
    valueAfter(rest, "--label"),
  );
}

/** The key of `rawKey` once it can be stored: whole, and not refused by the vendor. Else `undefined`, after saying why. */
async function checkedApiKey(
  io: AuthCommandIo,
  env: NodeJS.ProcessEnv,
  vendor: ConnectVendor,
  rawKey: string,
  onFailureReason?: (reason: LoginFailureReason) => void,
): Promise<{ readonly key: string; readonly verification: VendorApiKeyVerification } | undefined> {
  const key = pastedApiKey(rawKey);
  if (key.length === 0) {
    writeErr(io, "No key entered; nothing stored.\n");
    return undefined;
  }
  const incomplete = incompleteApiKeyReason(vendor, key);
  if (incomplete !== undefined) {
    writeErr(io, `${incomplete} Nothing stored.\n`);
    return undefined;
  }
  const waits = io.isTty ?? Boolean(process.stdin.isTTY); // a script gets its answer at once
  const verification = await verifyVendorApiKey(vendor, key, {
    env,
    ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
    ...(waits
      ? {
          whileNew: {
            say: (line: string) => {
              closeInteractivePrompt();
              writeErr(io, `${line}\n`);
            },
          },
        }
      : {}),
  });
  if (verification.status === "rejected") {
    onFailureReason?.("refused_by_vendor");
    const detail =
      verification.reason !== undefined ? `: ${maskEchoedSpan(verification.reason)}` : "";
    writeErr(
      io,
      `Rejected ${vendor} API key (HTTP ${verification.httpStatus}${detail}); nothing stored.\n${verification.sentence === undefined ? "" : `${verification.sentence}\n`}`,
    );
    return undefined;
  }
  return { key, verification };
}

/**
 * Store a pasted or given API key for a vendor and confirm the backend builds (no network call). An anthropic
 * key that would replace a Claude subscription token an earlier version stored says so and asks first; `yes`
 * (`--yes`) answers for the caller ({@link replaceUnusedClaudeTokenWithApiKey}). `again` asks for the key once more: at a
 * terminal a wrong or empty paste is asked again (`io.keyAttempts`) instead of ending the command.
 */
async function storeApiKey(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  vendor: ConnectVendor,
  rawKey: string,
  yes: boolean,
  setDefault = false,
  onFailureReason?: (reason: LoginFailureReason) => void,
  again?: () => Promise<string>,
  addToPool = false,
  accountLabel?: string,
): Promise<number> {
  let typed = rawKey;
  let checked = await checkedApiKey(io, env, vendor, typed, onFailureReason);
  const atTerminal = io.prompt === undefined || io.prompt === readLine;
  for (
    let left = (io.keyAttempts ?? (atTerminal ? 3 : 1)) - 1;
    checked === undefined && again !== undefined && left > 0;
    left -= 1
  ) {
    writeErr(
      io,
      `${typed.trim().length === 0 ? `${pasteHint()} ` : ""}Paste the key again, or press Enter to stop.\n`,
    );
    typed = await again();
    if (typed.trim().length === 0) return 1; // it was said already that nothing is stored
    checked = await checkedApiKey(io, env, vendor, typed, onFailureReason);
  }
  if (checked === undefined) {
    return 1;
  }
  const { key, verification } = checked;

  const credential: ConnectCredential = {
    vendor,
    authMode: "apiKey",
    secret: new RedactedSecret(key, `${vendor}-apiKey`),
    source: "manual",
  };
  const overToken = addToPool
    ? ("none" as const)
    : await replaceUnusedClaudeTokenWithApiKey(claudeTokenContext(io), store, credential, yes);
  if (overToken === 1) {
    return 1;
  }
  if (overToken === "none") {
    if (addToPool) await persistPooledCredential(store, vendor, credential, accountLabel);
    else {
      await noteReplacedCredential(io, store, vendor, "API key");
      await store.setCredential(credential);
    }
  }
  writeOut(
    io,
    `Stored ${vendor} API key (${((io.stdout ?? process.stdout) as { readonly isTTY?: boolean }).isTTY === true ? formatStoredKeyHint(key) : credential.secret.preview() /* 1.x scripts read this form */}) in ${store.file}` +
      `${overToken === "replaced" ? "; it replaced the Claude subscription token" : ""}.\n`,
  );

  // A vendor that also needs its resource or account (Azure, Snowflake Cortex) cannot build a backend
  // yet; the key is stored all the same, and the note below names the missing setting.
  const resolved = await resolveConnectBackend({ vendor, store, env }).catch((error: unknown) => ({
    ok: false as const,
    reason: error instanceof Error ? error.message : String(error),
  }));
  const replaceQuarantinedAnthropic =
    vendor !== "anthropic" && (await hasOnlyQuarantinedAnthropicCredential(store, env));
  // For a person who pasted the key at the terminal. A script gets the one request that checks the key, as before. The newest model is
  // remembered in place of Omega's default and not saved as a choice of the person, so that a later default can take its place.
  let price: string | undefined;
  if (resolved.ok && atTerminal && again !== undefined && process.stdin.isTTY === true) {
    const { beginWithNewest, priceOfNewest } = await import("./chat/newest-model-of-key.js");
    price = priceOfNewest(
      vendor,
      await beginWithNewest({ vendor, key, env, fetch: io.fetch }),
      env,
    );
  }
  const defaultUpdated = persistDefaultUserChatBackend(
    chatConfigHome(store.dir, env),
    vendor,
    resolved.ok ? resolved.model : defaultModelForVendor(vendor, "apiKey"),
    {
      onlyIfUnset: !setDefault,
      ...(replaceQuarantinedAnthropic ? { replaceIfBackend: "anthropic" } : {}),
    },
  );
  if (verification.status === "offline") {
    writeOut(
      io,
      `Note: could not verify ${vendor} API key (offline: ${verification.reason}); key saved unverified. Run \`omega doctor --online\` once online.\n`,
    );
  } else if (
    verification.status === "unsupported" &&
    verification.note === undefined &&
    vendor !== "ollama" &&
    vendor !== "lmstudio"
  ) {
    writeOut(
      io,
      `Note: ${vendor} API key saved unverified (${verification.reason}). Run \`omega doctor --online\` to test.\n`,
    );
  } else {
    writeOut(
      io,
      resolved.ok
        ? `Backend ready: ${vendor} (${defaultAtStart(vendor, resolved.model, env)}).\n`
        : `Note: ${resolved.reason}\n`,
    );
    if (price !== undefined) writeOut(io, `${price}\n`);
    if (verification.status === "verified") {
      writeOut(io, `API key verified with ${vendor}.\n`);
    } else if (verification.status === "unsupported" && verification.note !== undefined)
      writeOut(io, `${verification.note}\n`);
  }
  if (!defaultUpdated && !setDefault) {
    writeOut(
      io,
      `Global default backend unchanged (pass --default to make ${vendor} the default).\n`,
    );
  }
  if (vendor !== "vertex") noteChatElsewhere(io, env, vendor, false); // the chat never uses a Vertex key
  if (vendor !== "vertex" && again !== undefined) io.onConnected?.(vendor);
  return 0;
}

/**
 * The default (OpenAI ChatGPT) subscription terms notice, as one unwrapped paragraph. Each OAuth
 * provider defines its own `termsNotice` in `CONNECT_OAUTH_PROVIDERS` so no vendor ever shows
 * another vendor's terms.
 */
export const SUBSCRIPTION_TERMS_NOTICE = CONNECT_OAUTH_PROVIDERS.openai!.termsNotice!;

/**
 * Format a subscription/OAuth terms notice for the CLI: a blank line, `  ⚠ ` and the notice,
 * continuation lines indented four spaces. Given `columns`, every line fits in `columns - 1` cells
 * (words are never split; a word longer than a line stands alone), so no terminal wraps it again
 * and the indent holds. Without `columns` it is one line. Widths below 20 are treated as 20.
 */
export function formatSubscriptionTermsNotice(
  columns?: number,
  noticeText: string = SUBSCRIPTION_TERMS_NOTICE,
): string {
  const first = "  ⚠ ";
  const rest = "    ";
  if (columns === undefined || !Number.isFinite(columns)) {
    return `\n${first}${noticeText}\n`;
  }
  const limit = Math.max(20, Math.floor(columns)) - 1;
  const lines: string[] = [];
  let line = first;
  let empty = true;
  for (const word of noticeText.split(" ")) {
    if (!empty && line.length + 1 + word.length > limit) {
      lines.push(line);
      line = rest + word;
    } else {
      line = empty ? line + word : `${line} ${word}`;
    }
    empty = false;
  }
  lines.push(line);
  return `\n${lines.join("\n")}\n`;
}

/** The width the terms notice is wrapped to: `io.columns`, else `stdout`'s width when it is a terminal. */
function termsNoticeColumns(io: AuthCommandIo): number | undefined {
  if (io.columns !== undefined) {
    return io.columns;
  }
  const out = io.stdout as { readonly isTTY?: boolean; readonly columns?: number };
  return out.isTTY === true && typeof out.columns === "number" && out.columns > 0
    ? out.columns
    : undefined;
}

interface TosGateOptions {
  readonly vendor: ConnectVendor;
  readonly noticeText: string;
  readonly acceptSubscriptionTerms?: boolean;
  readonly yesPassed?: boolean;
}

/**
 * The ToS gate for every subscription/OAuth path. Returns true only when the user has acknowledged
 * THIS vendor's notice — already stored for this vendor, accepted explicitly with
 * `--accept-subscription-terms`, or accepted interactively now. Passing `--yes` alone never bypasses
 * vendor subscription terms. Absent an acknowledgment and a way to ask, it refuses (fail-closed) and
 * points at `--accept-subscription-terms`, interactive mode, and `--api-key`.
 */
async function ensureTosAcknowledged(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  prompt: (
    q: string,
    opts?: { readonly masked?: boolean; readonly notice?: string; readonly typedOnly?: boolean },
  ) => Promise<string>,
  opts: TosGateOptions,
): Promise<boolean> {
  const config = await store.load();
  if (
    isTosAcknowledgedForVendor(config, opts.vendor) ||
    (await acceptedInMainHome(store, opts.vendor, io.env ?? process.env))
  ) {
    return true;
  }
  if (opts.acceptSubscriptionTerms === true) {
    await store.acknowledgeTos(new Date().toISOString(), opts.vendor);
    return true;
  }
  const notice = formatSubscriptionTermsNotice(termsNoticeColumns(io), opts.noticeText);
  if (io.prompt === undefined && io.isTty !== true) {
    writeOut(io, notice);
    if (opts.yesPassed === true) {
      writeErr(
        io,
        "    Refusing without acknowledgment. `--yes` alone does not accept vendor subscription terms; pass `--accept-subscription-terms`, re-run interactively, or use `--api-key`.\n",
      );
    } else {
      writeErr(
        io,
        "    Refusing without acknowledgment. Re-run interactively, pass `--accept-subscription-terms`, or use `--api-key`.\n",
      );
    }
    return false;
  }
  const answer = (
    await prompt(`${notice}    Type 'yes' to acknowledge and continue: `, {
      notice: opts.noticeText,
      typedOnly: true,
    })
  )
    .trim()
    .toLowerCase();
  if (answer !== "yes" && answer !== "y") {
    writeOut(io, "    Not acknowledged; nothing changed.\n");
    return false;
  }
  await store.acknowledgeTos(new Date().toISOString(), opts.vendor);
  return true;
}

export interface OAuthLoginInvocationOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly acceptSubscriptionTerms?: boolean;
  readonly yesPassed?: boolean;
  readonly forceDevice?: boolean;
  readonly forceBrowser?: boolean;
  readonly forceAdc?: boolean;
  readonly enterpriseUrl?: string;
  readonly clientId?: string;
  /** Account identifier used to build account-scoped OAuth endpoints (Snowflake Cortex). */
  readonly account?: string;
  /** Optional org ID (`--org`) for managed login policy checks. */
  readonly orgId?: string;
  /**
   * Stops a waiting browser or device login: the loopback callback listener closes (or polling stops), nothing is
   * stored, and the login returns 1 after reporting `{ kind: "cancelled" }` to {@link onFailure}.
   */
  readonly signal?: AbortSignal;
  /** How long to wait for the browser callback or the device approval (default: 5 minutes / the device code's expiry). */
  readonly timeoutMs?: number;
  /**
   * Told why a login ended without a credential, before the failure line is written, so a caller that shows its
   * own line (the chat TUI) can drop the generic one. Carries plain words at most, never the error text.
   */
  readonly onFailure?: (failure: OAuthLoginFailure) => void;
  readonly defaultModelOverride?: string;
  /** Add the completed credential to the provider pool without replacing the singleton credential. */
  readonly addToPool?: boolean;
  readonly accountLabel?: string;
  /** Closed-enum login failure reason for telemetry (never carries free-form text). */
  readonly onFailureReason?: (reason: LoginFailureReason) => void;
}

/** Why an OAuth login ended without storing a credential (see {@link OAuthLoginInvocationOptions.onFailure}). */
export type OAuthLoginFailure =
  | { readonly kind: "cancelled" }
  /** The browser callback or the device approval did not arrive in time (or the device code expired). */
  | { readonly kind: "timeout" }
  /** The provider or the user declined (an `error` callback, `access_denied`, or a 403). */
  | { readonly kind: "denied"; readonly words?: SignInFailureWords }
  | { readonly kind: "error"; readonly words?: SignInFailureWords };

/**
 * Run OAuth / subscription login for a vendor and persist the credential — the in-TUI / programmatic
 * entry point. Validates that the vendor supports OAuth BEFORE showing any terms notice; returns 2
 * for unsupported vendors, 1 on refusal/error, 0 on success.
 */
async function persistPooledCredential(
  store: OmegaConnectStore,
  vendor: ConnectVendor,
  credential: ConnectCredential,
  label?: string,
): Promise<void> {
  const providerStore = new OmegaProviderStore({ dir: store.dir });
  const material =
    credential.authMode === "apiKey"
      ? { kind: "api-key" as const, secret: credential.secret }
      : {
          kind: "oauth" as const,
          access: credential.secret,
          ...(credential.refreshToken !== undefined ? { refresh: credential.refreshToken } : {}),
          ...(credential.expiresAt !== undefined ? { expiresAt: credential.expiresAt } : {}),
        };
  const bindingId = credential.meta?.chatgptAccountId;
  const input = {
    providerId: vendor,
    label: label?.trim() || `${vendor} account`,
    authMethod: credential.authMode === "apiKey" ? ("api-key" as const) : ("oauth" as const),
    material,
    ...(bindingId !== undefined
      ? { binding: { kind: "chatgpt-account" as const, id: bindingId } }
      : {}),
    ...(credential.meta !== undefined ? { meta: credential.meta } : {}),
    makeDefault: false,
  };
  const dynamicStore = providerStore as unknown as {
    addOrUpdateAccount?: (value: typeof input) => Promise<unknown>;
  };
  if (dynamicStore.addOrUpdateAccount !== undefined) {
    await dynamicStore.addOrUpdateAccount(input);
  } else {
    await providerStore.addAccount(input);
  }
}

export async function loginViaOAuth(
  store: OmegaConnectStore,
  vendor: ConnectVendor,
  io: AuthCommandIo,
  options: OAuthLoginInvocationOptions = {},
): Promise<number> {
  return oauthLogin(io, store, vendor, options);
}

/** Format the exact refusal line when a vendor does not support direct Connect OAuth sign-in. */
export function unsupportedOAuthVendorMessage(vendor: string): string {
  const safe = maskEchoedSpan(vendor);
  return `OAuth sign-in isn't available for ${safe}; use \`omega login ${safe} --api-key\`.\n`;
}

/** Run the browser PKCE S256 or headless device-code/code-paste OAuth login for a vendor and store the credential. */
async function oauthLogin(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  vendor: ConnectVendor,
  options: OAuthLoginInvocationOptions = {},
): Promise<number> {
  const env = options.env ?? io.env ?? process.env;

  // STEP 1 (MANDATORY): Validate vendor support BEFORE showing ANY terms notice!
  // Never display another vendor's terms notice (e.g. ChatGPT's) for a vendor without OAuth.
  let provider;
  try {
    provider = await resolveOAuthProviderConfigAsync(vendor, {
      env,
      ...(options.enterpriseUrl !== undefined ? { enterpriseUrl: options.enterpriseUrl } : {}),
      ...(options.clientId !== undefined ? { clientId: options.clientId } : {}),
      ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
      ...(options.account !== undefined ? { account: options.account } : {}),
    });
  } catch (error) {
    writeErr(
      io,
      `${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`,
    );
    return 2;
  }
  if (provider === undefined) {
    writeErr(io, unsupportedOAuthVendorMessage(vendor));
    return 2;
  }
  if (vendor === "vertex" && options.forceAdc === true) {
    const adc = await resolveGoogleAdcCredential({
      env,
      ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
      ...(io.now !== undefined ? { now: io.now } : {}),
      ...(io.execGcloud !== undefined ? { execGcloud: io.execGcloud } : {}),
    });
    if (!adc.ok) {
      writeErr(
        io,
        `Google Vertex AI sign-in failed: ${adc.reason}\n` +
          "Omega uses the sign-in of the Google Cloud CLI: run `gcloud auth application-default login`, then `omega login vertex --oauth` again. " +
          "With a service-account key file no sign-in is needed: set GOOGLE_APPLICATION_CREDENTIALS to its path.\n",
      );
      return 1;
    }
    const projectId =
      env.GOOGLE_CLOUD_PROJECT?.trim() || adc.projectId || adc.authorizedUser?.quotaProjectId;
    const credential: ConnectCredential = {
      vendor,
      authMode: "oauth",
      secret: new RedactedSecret(adc.token.accessToken, "vertex-oauth"),
      ...(adc.token.refreshToken !== undefined || adc.authorizedUser !== undefined
        ? {
            refreshToken: new RedactedSecret(
              adc.token.refreshToken ?? adc.authorizedUser!.refreshToken,
              "vertex-refresh",
            ),
          }
        : {}),
      expiresAt: adc.token.expiresAt,
      source: "login",
      meta: {
        adcPath: adc.path,
        ...(projectId !== undefined ? { projectId } : {}),
      },
    };
    if (options.addToPool === true)
      await persistPooledCredential(store, vendor, credential, options.accountLabel);
    else {
      await noteReplacedCredential(io, store, vendor, "account sign-in");
      await store.setCredential(credential);
    }
    if (canChatOn(vendor, credential, env))
      persistDefaultUserChatBackend(
        chatConfigHome(store.dir, env),
        vendor,
        defaultModelForVendor(vendor, "oauth"),
        { onlyIfUnset: true },
      );
    writeOut(
      io,
      `Stored ${vendor} ADC OAuth credential (${credential.secret.preview()}) in ${store.file}.\n`,
    );
    return 0;
  }
  if (options.forceBrowser === true && provider.supportsBrowserPkce === false) {
    writeErr(
      io,
      `Browser PKCE OAuth is not supported for ${vendor}; run \`omega login ${vendor} --oauth\` (device-code flow) instead.\n`,
    );
    return 2;
  }
  if (vendor === "gitlab") {
    const host =
      options.enterpriseUrl?.trim() ||
      env["GITLAB_HOST"]?.trim() ||
      env["GITLAB_INSTANCE_URL"]?.trim();
    const enterprise = normalizeEnterpriseHost(host, "gitlab.com");
    const bundled = CONNECT_OAUTH_PROVIDERS.gitlab?.clientId;
    if (enterprise !== undefined && provider.clientId === bundled) {
      writeErr(
        io,
        "GitLab self-managed OAuth needs a public GitLab OAuth application. Register the exact callback " +
          "http://127.0.0.1:8080/callback with the `api` scope, then pass `--client-id <id>` or set `GITLAB_OAUTH_CLIENT_ID`.\n",
      );
      return 2;
    }
  }

  // STEP 2: When Google OAuth has no configured client ID in an interactive session, route straight
  // into the working API-key flow instead of aborting with exit 2 (preserving OAuth when
  // OMEGA_OAUTH_GOOGLE_CLIENT_ID or --client-id is set, and preserving the existing non-TTY
  // terms-gate / placeholder refusal behavior).
  const prompt = io.prompt ?? readLine;
  if (vendor === "google" && isPlaceholderOAuthClientId(provider)) {
    const canPrompt =
      io.supportsCodePastePrompt !== false &&
      (io.prompt !== undefined || (io.isTty ?? Boolean(process.stdin.isTTY)));
    const loadedManaged = loadManagedSettings(env);
    const attemptOrg =
      (Object.hasOwn(options, "orgId") ? options.orgId : undefined)?.trim() ||
      env["OMEGA_ORG_ID"]?.trim();
    const apiKeyPolicyAllowed =
      loadedManaged.failClosed !== true &&
      checkManagedLoginPolicy(loadedManaged.settings, {
        method: "api-key",
        provider: vendor,
        ...(attemptOrg !== undefined && attemptOrg.length > 0 ? { orgId: attemptOrg } : {}),
      }).allowed;
    const hasGcloud = canPrompt && (await isOnPath("gcloud", env)); if (hasGcloud && isGoogleAccountAnswer(await askGoogleWay(io, prompt))) return await googleAccountLogin(io, store, env, options); if (canPrompt && apiKeyPolicyAllowed) {
      writeOut(
        io,
        hasGcloud ? "Continuing with Google API key setup (https://aistudio.google.com/apikey).\n" : "Gemini with a Google account needs the Google Cloud CLI (https://cloud.google.com/sdk), which is not here; continuing with Google API key setup instead (https://aistudio.google.com/apikey).\n",
      );
      const key = await askForKey(prompt, "Paste your google API key (input hidden): ");
      return await storeApiKey(io, store, env, vendor, key, options.yesPassed === true, false);
    }
  }

  // STEP 3: Vendor-specific terms gate (uses ONLY this vendor's `provider.termsNotice`).
  if (
    !(await ensureTosAcknowledged(io, store, prompt, {
      vendor,
      noticeText: provider.termsNotice ?? SUBSCRIPTION_TERMS_NOTICE,
      ...(options.acceptSubscriptionTerms !== undefined
        ? { acceptSubscriptionTerms: options.acceptSubscriptionTerms }
        : {}),
      ...(options.yesPassed !== undefined ? { yesPassed: options.yesPassed } : {}),
    }))
  ) {
    return 1;
  }
  if (isPlaceholderOAuthClientId(provider)) {
    writeErr(io, placeholderOAuthClientIdRefusal(provider, vendor));
    return 2;
  } // STEP 4: never send a placeholder client ID upstream.
  if (provider.caveat) {
    writeOut(io, `Note: ${provider.caveat}\n`);
  }
  await noteReplacedCredential(io, store, vendor, "account sign-in");

  const flowVariant = resolveOAuthFlowVariant(provider, {
    env,
    ...(options.forceBrowser !== undefined ? { forceBrowser: options.forceBrowser } : {}),
    ...(options.forceDevice !== undefined ? { forceDevice: options.forceDevice } : {}),
    hasAutoCallback: io.autoCallback !== undefined,
  });

  if (flowVariant === "device-code") {
    const loadedManaged = loadManagedSettings(env);
    if (loadedManaged.failClosed === true) {
      writeErr(
        io,
        `Login blocked by managed settings: managed settings failed closed (${loadedManaged.errors.join("; ") || "malformed admin file"}).\n`,
      );
      return 2;
    }
    const attemptOrg = ownField(options, "orgId")?.trim() || env["OMEGA_ORG_ID"]?.trim();
    const devicePolicyCheck = checkManagedLoginPolicy(loadedManaged.settings, {
      method: "oauth-device",
      provider: vendor,
      ...(attemptOrg !== undefined && attemptOrg.length > 0 ? { orgId: attemptOrg } : {}),
    });
    if (!devicePolicyCheck.allowed) {
      writeErr(io, `Login blocked by managed settings: ${devicePolicyCheck.reason}\n`);
      return 2;
    }
  }

  const signal = options.signal ?? io.signal;
  const reportFailure = (failure: OAuthLoginFailure): void => {
    try {
      options.onFailure?.(failure);
    } catch {
      // Reporting why must never change what the login returns.
    }
  };
  try {
    let result;
    if (flowVariant === "device-code") {
      if (io.prompt === undefined || io.prompt === readLine) {
        closeInteractivePrompt();
      }
      result = await runDeviceCodeLogin({
        provider,
        ...(signal !== undefined ? { signal } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        log: (line) => writeOut(io, line),
        ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
        ...(io.now !== undefined ? { now: io.now } : {}),
        ...(io.sleep !== undefined ? { sleep: io.sleep } : {}),
        ...(io.pollIntervalMs !== undefined ? { pollIntervalMs: io.pollIntervalMs } : {}),
        ...(io.onDevicePrompt !== undefined ? { onDevicePrompt: io.onDevicePrompt } : {}),
        card: io.signInCard,
      });
    } else if (flowVariant === "code-paste") {
      if (io.supportsCodePastePrompt === false || (io.prompt === undefined && io.isTty !== true)) {
        writeErr(
          io,
          `Headless code-paste OAuth for ${vendor} needs an interactive terminal to paste the authorization code. ` +
            `Run \`omega login ${vendor} --oauth\` in a terminal, use --browser on a machine with a browser, or use \`omega login ${vendor} --api-key\`.\n${otherSignInLine(vendor)}`,
        );
        return 1;
      }
      result = await runCodePasteLogin({
        provider,
        prompt: (q, opts) => prompt(q, opts),
        ...(prompt === readLine ? { closePrompt: closeInteractivePrompt } : {}),
        log: (line) => writeOut(io, line),
        ...(signal !== undefined ? { signal } : {}),
        card: io.signInCard,
        ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
        ...(io.now !== undefined ? { now: io.now } : {}),
      });
    } else {
      if (io.prompt === undefined || io.prompt === readLine) {
        closeInteractivePrompt();
      }
      const openBrowser =
        io.openBrowser ?? ((url: string) => openBrowserWithResult(url, process.platform, env));
      result = await runOAuthLogin({
        provider,
        ...(signal !== undefined ? { signal } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        log: (line) => writeOut(io, line),
        card: io.signInCard,
        openBrowser,
        ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
        ...(io.now !== undefined ? { now: io.now } : {}),
        ...(io.autoCallback !== undefined ? { autoCallback: io.autoCallback } : {}),
      });
    }

    if (signal?.aborted === true) {
      // Cancelled after the provider answered: the answer is dropped, never stored.
      reportFailure({ kind: "cancelled" });
      options.onFailureReason?.("cancelled");
      writeOut(io, "Login cancelled; nothing was stored.\n");
      return 1;
    }
    const storedAuthMode = result.authMode ?? provider.resultAuthMode ?? "oauth";
    const meta: Record<string, string> = {};
    if (result.accountId !== undefined) {
      meta.chatgptAccountId = result.accountId;
    }
    if (result.clientId !== undefined) {
      meta.oauthClientId = result.clientId;
    }
    if (provider.supportsEnterpriseHost) {
      const enterpriseRaw =
        vendor === "gitlab"
          ? (options.enterpriseUrl ?? env["GITLAB_HOST"] ?? env["GITLAB_INSTANCE_URL"])
          : (options.enterpriseUrl ?? env["GH_HOST"]);
      const enterprise = normalizeEnterpriseHost(
        enterpriseRaw,
        vendor === "gitlab" ? "gitlab.com" : "github.com",
      );
      if (enterprise !== undefined) {
        if (vendor === "gitlab") meta.gitlabInstanceUrl = enterprise.origin;
        else meta.enterpriseHost = enterprise.host;
      }
    }
    if (vendor === "openrouter") {
      meta.oauthFlow = "openrouter-pkce";
    }
    if (vendor === "google") {
      meta.oauthFlow = "google-code-assist-pkce";
    }
    if (vendor === "snowflake-cortex") {
      const account = options.account ?? env["SNOWFLAKE_ACCOUNT"]?.trim();
      if (account !== undefined && account.length > 0) meta.snowflakeAccount = account;
    }
    // The token was issued to this client: a refresh must send the same client ID, not the built-in one.
    if (
      provider.clientId !== CONNECT_OAUTH_PROVIDERS[vendor]?.clientId &&
      result.clientId === undefined
    ) {
      meta.oauthClientId = provider.clientId;
    }
    // Config-declared providers keep discovered endpoints in non-secret credential metadata so
    // refresh works without repeating discovery on every model request.
    if (CONNECT_OAUTH_PROVIDERS[vendor] === undefined) {
      meta.oauthAuthorizeUrl = provider.authorizeUrl;
      meta.oauthTokenUrl = provider.tokenUrl;
      if (provider.deviceAuthorizationUrl !== undefined)
        meta.oauthDeviceAuthorizationUrl = provider.deviceAuthorizationUrl;
    }
    const credential: ConnectCredential = asNewSignIn({
      vendor,
      authMode: storedAuthMode,
      secret: new RedactedSecret(result.accessToken.reveal(), `${vendor}-${storedAuthMode}`),
      ...(result.refreshToken !== undefined ? { refreshToken: result.refreshToken } : {}),
      ...(result.expiresAt !== undefined ? { expiresAt: result.expiresAt } : {}),
      source: "login",
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
    });
    // Persist the completed login first so a slow/failing optional org lookup never loses the credential.
    if (options.addToPool === true)
      await persistPooledCredential(store, vendor, credential, options.accountLabel);
    else await store.setCredential(credential);
    if (vendor === "opencode") {
      const orgId = await fetchOpenCodeOrgId(result.accessToken.reveal(), io.fetch ?? fetch);
      if (orgId !== undefined) {
        if (options.addToPool === true) {
          await persistPooledCredential(
            store,
            vendor,
            { ...credential, meta: { ...(credential.meta ?? {}), opencodeOrgId: orgId } },
            options.accountLabel,
          );
        } else {
          await store.compareAndSetOAuthCredential(
            "opencode",
            {
              accessToken: credential.secret,
              ...(credential.refreshToken !== undefined
                ? { refreshToken: credential.refreshToken }
                : {}),
            },
            (stored) => ({
              ...stored,
              meta: { ...(stored.meta ?? {}), opencodeOrgId: orgId },
            }),
          );
        }
      }
    }
    const replaceQuarantinedAnthropic =
      vendor !== "anthropic" && (await hasOnlyQuarantinedAnthropicCredential(store, env));
    if (CONNECT_OAUTH_PROVIDERS[vendor] !== undefined && canChatOn(vendor, credential, env)) {
      persistDefaultUserChatBackend(
        chatConfigHome(store.dir, env),
        vendor,
        options.defaultModelOverride ?? defaultModelForVendor(vendor, storedAuthMode),
        {
          onlyIfUnset: true,
          ...(replaceQuarantinedAnthropic ? { replaceIfBackend: "anthropic" } : {}),
        },
      );
    }
    await beginAtTerminal(credential, io, env);
    const kindLabel = storedAuthMode === "apiKey" ? "API key (via OAuth PKCE)" : "OAuth token";
    writeOut(
      io,
      `Stored ${vendor} ${kindLabel} (${credential.secret.preview()}) in ${store.file}.\n`,
    );
    return 0;
  } catch (error) {
    if (signal?.aborted === true || isOAuthLoginCancelled(error)) {
      reportFailure({ kind: "cancelled" });
      writeOut(io, "Login cancelled; nothing was stored.\n");
      return 1;
    }
    if (error instanceof PromptInterruptedError) {
      reportFailure({ kind: "cancelled" });
      options.onFailureReason?.("cancelled");
      writeErr(io, "Login cancelled; nothing was stored.\n");
      return 1;
    }
    const status = error instanceof OAuthError ? error.status : undefined;
    const words = signInFailureWords(error, provider.label ?? vendor);
    reportFailure(oauthLoginFailureOf(error, status, words));
    const reason = classifyLoginFailureReason(error);
    if (reason !== undefined) options.onFailureReason?.(reason);
    const what =
      words !== undefined
        ? `${words.what} Nothing was stored.`
        : error instanceof Error
          ? error.message
          : String(error);
    const next =
      words !== undefined || status === 408
        ? `Run \`omega login ${vendor} --oauth\` to try again${words?.tryKey === true ? `, or use an API key: \`omega login ${vendor} --api-key\`` : ""}.\n`
        : "";
    writeErr(
      io,
      `OAuth login failed: ${maskCaughtErrorText(error, what)}\n${next}${otherSignInLine(vendor)}`,
    );
    return 1;
  }
}

/** For a person at the terminal: the account begins with the newest model of its own list. In the chat its models are listed instead. */
async function beginAtTerminal(
  credential: ConnectCredential,
  io: AuthCommandIo,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (
    credential.vendor !== "github-copilot" ||
    io.prompt !== undefined ||
    process.stdin.isTTY !== true
  )
    return;
  await (await import("./chat/newest-model-of-key.js")).beginSignInWithNewest(
    credential,
    env,
    io.fetch,
  );
}

/**
 * Import an existing CLI's stored credential, read-only, into Omega's own store. ToS-gated: the
 * foreign store (Keychain item / credentials file) is not even read until the gate passes.
 */
async function reuseForeignCredential(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  vendor: ConnectVendor,
  options: {
    readonly acceptSubscriptionTerms?: boolean;
    readonly yesPassed?: boolean;
    /** Internal auto-import path: do not print a miss because OAuth will run next. */
    readonly silentIfMissing?: boolean;
    readonly enterpriseHost?: string;
    readonly resourceName?: string | undefined;
    readonly addToPool?: boolean;
    readonly accountLabel?: string;
  } = {},
): Promise<number> {
  const provider = CONNECT_OAUTH_PROVIDERS[vendor];
  if (vendor === "azure") {
    const result = await (io.readAzureCli ?? readAzureCliCredential)({
      env,
      ...(options.resourceName !== undefined ? { resourceName: options.resourceName } : {}),
    });
    if (!result.ok || result.credential === undefined) {
      writeErr(
        io,
        `Could not reuse Azure CLI credentials: ${maskEchoedValue(result.reason ?? "unknown reason")}\n`,
      );
      return 1;
    }
    if (options.addToPool === true)
      await persistPooledCredential(store, vendor, result.credential, options.accountLabel);
    else {
      await noteReplacedCredential(io, store, vendor, "account sign-in");
      await store.setCredential(result.credential);
    }
    persistDefaultUserChatBackend(
      chatConfigHome(store.dir, env),
      vendor,
      defaultModelForVendor(vendor, result.credential.authMode),
      { onlyIfUnset: true },
    );
    writeOut(
      io,
      `Imported azure oauth credential from ${result.origin ?? "Azure CLI"} (${result.credential.secret.preview()}; read-only, the source was not modified).\n`,
    );
    return 0;
  }
  if (
    provider === undefined ||
    (vendor !== "openai" &&
      vendor !== "opencode" &&
      vendor !== "anthropic" &&
      vendor !== "google" &&
      vendor !== "github-copilot" &&
      vendor !== "qwen")
  ) {
    writeErr(io, unsupportedOAuthVendorMessage(vendor));
    return 2;
  }
  if (
    !(await ensureTosAcknowledged(io, store, io.prompt ?? readLine, {
      vendor,
      noticeText: provider.termsNotice ?? SUBSCRIPTION_TERMS_NOTICE,
      ...(options.acceptSubscriptionTerms !== undefined
        ? { acceptSubscriptionTerms: options.acceptSubscriptionTerms }
        : {}),
      ...(options.yesPassed !== undefined ? { yesPassed: options.yesPassed } : {}),
    }))
  ) {
    return 1;
  }
  const result =
    vendor === "opencode"
      ? await (io.readOpenCode ?? readOpenCodeCredential)({ env })
      : vendor === "anthropic"
        ? await (io.readClaudeCode ?? readClaudeCodeCredential)({ env })
        : vendor === "google"
          ? await (io.readGemini ?? readGeminiCredential)({ env })
          : vendor === "github-copilot"
            ? await (io.readCopilot ?? readCopilotAppsCredential)({
                env,
                ...(options.enterpriseHost !== undefined
                  ? { enterpriseHost: options.enterpriseHost }
                  : {}),
              })
            : vendor === "qwen"
              ? await (io.readQwen ?? readQwenCredential)({ env })
              : await (io.readCodex ?? readCodexCredential)({});
  if (!result.ok || result.credential === undefined) {
    if (options.silentIfMissing === true) return -1;
    writeErr(
      io,
      `Could not reuse ${maskEchoedSpan(vendor)} credentials: ${maskEchoedValue(result.reason ?? "unknown reason")}\n`,
    );
    return 1;
  }
  // Copy into Omega's OWN store; the foreign store was read-only and is never written/refreshed.
  const imported = asNewSignIn(result.credential);
  if (options.addToPool === true)
    await persistPooledCredential(store, vendor, imported, options.accountLabel);
  else {
    await noteReplacedCredential(io, store, vendor, "account sign-in");
    await store.setCredential(imported);
  }
  const replaceQuarantinedAnthropic = await hasOnlyQuarantinedAnthropicCredential(store, env);
  if (canChatOn(vendor, result.credential, env))
    persistDefaultUserChatBackend(
      chatConfigHome(store.dir, env),
      vendor,
      defaultModelForVendor(vendor, result.credential.authMode),
      {
        onlyIfUnset: true,
        ...(replaceQuarantinedAnthropic ? { replaceIfBackend: "anthropic" } : {}),
      },
    );
  await beginAtTerminal(result.credential, io, env);
  writeOut(
    io,
    `Imported ${vendor} ${result.credential.authMode} credential from ${result.origin ?? "the local CLI"} ` +
      `(${result.credential.secret.preview()}; read-only, the source was not modified).\n`,
  );
  return 0;
}

function authHelp(): string {
  return [
    "omega auth <login|status|logout> [--<vendor>] [--api-key|--oauth|--reuse] [--key <value>]",
    "",
    "  login   --<vendor> --api-key             store a vendor API key",
    "          --key <value>                    provide the key inline (else a hidden paste prompt)",
    "          --oauth                          OAuth / subscription sign-in for supported vendors:",
    `                                           ${CONNECT_OAUTH_VENDORS.join(", ")}`,
    "          --device | --headless            force headless device-code or code-paste OAuth flow",
    "                                           (auto-defaulted over SSH, CI, and containers)",
    "          --browser                        force browser loopback PKCE S256 flow",
    "          --enterprise-url <url>           Enterprise URL for --github-copilot (GH_HOST) or --gitlab (GITLAB_HOST/GITLAB_INSTANCE_URL)",
    "          --resource <name>                Azure OpenAI resource name for --azure --reuse (or set AZURE_OPENAI_RESOURCE)",
    "          --account <account>              Snowflake Cortex account (or set SNOWFLAKE_ACCOUNT)",
    "          --client-id <id>                 override the public OAuth client id",
    "          --accept-subscription-terms      acknowledge the vendor's subscription/OAuth terms non-interactively",
    "                                           (--yes alone does not accept vendor subscription terms)",
    "          --reuse                          --openai / --opencode / --anthropic / --google / --github-copilot: import the local CLI/editor login, READ-ONLY;",
    "                                           --anthropic reads Claude Code's existing OAuth credential file (or macOS Keychain)",
    "                                           into ~/.omega/connect.json; the source is never modified",
    "                                           use the interactive Claude Code choice for `omega chat --backend claude-code`",
    "  status  [--json]                         show configured backends; stored credential previews show at most",
    `                                           the final four characters (values shorter than ${LAST4_DISPLAY_MIN_LENGTH} show no tail)`,
    "  logout  [--<vendor> | <vendor>] [--yes]  remove a stored credential",
    "  logout  --claude-token [--yes]           remove only a stored Anthropic OAuth token; asks first (type y), or --yes",
    "  list | providers | switch | remove | refresh",
    "                                           manage multi-provider keyring profiles in ~/.omega/auth.json",
    "",
    "Connect vendor credentials are stored in ~/.omega/connect.json (0600); gateway/keyring profiles in ~/.omega/auth.json (0600). Secrets are never printed.",
    "Run `omega setup` for the guided first-run wizard.",
    "",
  ].join("\n");
}

/** The Anthropic Console's API-keys page, for the chat TUI's Console choice. */
export { ANTHROPIC_CONSOLE_API_KEYS_URL } from "./auth-claude-routes.js";

/**
 * The seams the Claude subscription token's questions need (removing it, or replacing it with an API key): a
 * prompt only when someone can answer, a terminal or a test's scripted answers.
 */
function claudeTokenContext(io: AuthCommandIo): Pick<ClaudeRouteContext, "out" | "err" | "prompt"> {
  const prompt = io.prompt ?? (io.isTty === true ? readLine : undefined);
  return {
    out: (text) => writeOut(io, text),
    err: (text) => writeErr(io, text),
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

/** Best-effort lookup of the user's primary OpenCode Console organization ID after device OAuth login. */
async function fetchOpenCodeOrgId(
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<string | undefined> {
  try {
    const resp = await tokenRequestFetch(fetchImpl)(OPENCODE_CONSOLE_ORGS_URL, {
      method: "GET",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "user-agent": "opencode/cli",
        accept: "application/json",
      },
      signal: AbortSignal.timeout(5_000),
    });
    if (!resp.ok) return undefined;
    const raw = (await resp.json()) as unknown;
    const list: unknown[] = Array.isArray(raw)
      ? raw
      : raw !== null && typeof raw === "object"
        ? Array.isArray((raw as Record<string, unknown>).orgs)
          ? ((raw as Record<string, unknown>).orgs as unknown[])
          : Array.isArray((raw as Record<string, unknown>).data)
            ? ((raw as Record<string, unknown>).data as unknown[])
            : []
        : [];
    for (const entry of list) {
      if (entry !== null && typeof entry === "object" && Object.hasOwn(entry, "id")) {
        const id = (entry as Record<string, unknown>).id;
        if (typeof id === "string" && id.trim().length > 0) {
          return id.trim();
        }
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Prompt for a non-secret menu/vendor choice, re-prompting without echoing when the user pastes a key. */
async function promptChoiceWithoutKeyEcho(
  io: AuthCommandIo,
  prompt: (
    q: string,
    opts?: { readonly masked?: boolean; readonly notice?: string },
  ) => Promise<string>,
  question: string,
): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = (await prompt(question)).trim();
    if (!looksLikePastedCredential(answer)) {
      return answer;
    }
    writeOut(
      io,
      "That looks like an API key — choose a provider name first (the next prompt hides your key).\n",
    );
  }
  return "";
}

/** Interactive `omega login` picker supporting Claude Code, API keys, OAuth/subscription, and custom endpoints. */
async function runInteractiveLoginPicker(
  io: AuthCommandIo,
  prompt: (
    q: string,
    opts?: { readonly masked?: boolean; readonly notice?: string },
  ) => Promise<string>,
): Promise<number> {
  const pickerEnv = io.env ?? process.env;
  const isTerminal = io.isTty ?? Boolean(process.stdin.isTTY);
  const detectedReusables = isTerminal
    ? detectReusableLoginEntries({
        ...(pickerEnv.HOME?.trim() || pickerEnv.USERPROFILE?.trim()
          ? { home: pickerEnv.HOME?.trim() || pickerEnv.USERPROFILE?.trim() }
          : {}),
        ...(pickerEnv.CODEX_HOME?.trim() ? { codexHome: pickerEnv.CODEX_HOME.trim() } : {}),
        ...(pickerEnv.CLAUDE_CONFIG_DIR?.trim()
          ? { claudeConfigDir: pickerEnv.CLAUDE_CONFIG_DIR.trim() }
          : {}),
        env: pickerEnv,
      })
    : [];
  if (detectedReusables.length > 0) {
    writeOut(
      io,
      `${reusableLoginDetectedNotice(detectedReusables[0]!)}. Choose 0 or type "reuse" to use it.\n`,
    );
  }
  writeOut(io, "Connect a model to Omega:\n");
  writeOut(
    io,
    "  1) Claude subscription — sign in via your local Claude Code (`claude`) for `omega chat --backend claude-code` and code-worker\n",
  );
  writeOut(
    io,
    "  2) Anthropic API key — sign in to the Anthropic Console in your browser and paste a key (metered)\n",
  );
  writeOut(io, "  3) OpenAI API key\n");
  writeOut(
    io,
    "  4) Sign in with OAuth / subscription — ChatGPT, GitHub Copilot, xAI, OpenCode, Hugging Face, Qwen Code, Kimi, OpenRouter, Google, GitLab Duo, Snowflake Cortex, Poe\n",
  );
  writeOut(io, "  5) Other vendor API key — any supported model provider\n");
  writeOut(
    io,
    "  6) Custom OpenAI-compatible endpoint — your own base URL, proxy, vLLM, or LiteLLM (`omega providers add`)\n",
  );
  const choice = await promptChoiceWithoutKeyEcho(
    io,
    prompt,
    "Choose [1-6] or type a vendor name: ",
  );
  if (detectedReusables.length > 0 && (choice === "0" || /^(?:reuse|y|yes)$/iu.test(choice))) {
    const firstReuse = detectedReusables[0]!.vendor;
    if (firstReuse === "claude-code") {
      const env = io.env ?? process.env;
      const store = io.store ?? savedKeyStore(env);
      return await runClaudeCodeLoginAndPersist(io, store, env, false);
    }
    const reuseFlag = firstReuse === "github-copilot" ? "--github-copilot" : "--openai";
    return await authCommand(["login", reuseFlag, "--reuse"], { ...io, prompt });
  }
  if (
    choice === "1" ||
    /^(?:claude-code|claude-sub|claude-subscription|claude\s+(?:--)?oauth|anthropic\s+(?:--)?oauth)$/iu.test(
      choice,
    )
  ) {
    const env = io.env ?? process.env;
    const store = io.store ?? savedKeyStore(env);
    return await runClaudeCodeLoginAndPersist(io, store, env, false);
  }
  if (choice === "2") {
    const env = io.env ?? process.env;
    const store = io.store ?? savedKeyStore(env);
    const code = await anthropicConsoleLogin({ ...io, prompt }, store, env, undefined, false);
    if (code === 0 && io.store === undefined)
      noteSavedProfileHome(env, io.stderr ?? process.stderr);
    return code;
  }
  if (choice === "3") {
    return await authCommand(["login", "--openai", "--api-key"], { ...io, prompt });
  }
  if (choice === "4") {
    writeOut(io, "Sign in with OAuth / subscription:\n");
    const oauthVendors = oauthProviderVendors(io.env ?? process.env);
    for (let i = 0; i < oauthVendors.length; i += 1) {
      const v = oauthVendors[i]!;
      const cfg = CONNECT_OAUTH_PROVIDERS[v];
      writeOut(
        io,
        `  ${i + 1}) ${cfg?.label ?? configuredOAuthProviderLabel(v, io.env ?? process.env) ?? v} (${v})\n`,
      );
    }
    for (const [index, { name, label }] of OWN_CLI_SIGN_INS.entries())
      writeOut(io, `  ${oauthVendors.length + index + 1}) ${label} (${name})\n`);
    const pick = await promptChoiceWithoutKeyEcho(
      io,
      prompt,
      `Choose provider [1-${oauthVendors.length + OWN_CLI_SIGN_INS.length}] or name: `,
    );
    const ownPick = /^\d+$/u.test(pick)
      ? OWN_CLI_SIGN_INS[Number(pick) - oauthVendors.length - 1]?.name
      : undefined;
    const own = await ownCliCommand("login", [ownPick ?? pick], { ...io, prompt });
    if (own !== undefined) return own;
    if (pick.length === 0) {
      writeOut(io, "No choice made; nothing changed. Run `omega login` any time.\n");
      return 0;
    }
    const idx = Number.parseInt(pick, 10);
    if (isClaudeCodeLoginAlias(pick) || vendorForBackend(pick) === "anthropic") {
      const env = io.env ?? process.env;
      const store = io.store ?? savedKeyStore(env);
      return await runClaudeCodeLoginAndPersist(io, store, env, false);
    }
    const chosenVendor: ConnectVendor | undefined =
      Number.isInteger(idx) && String(idx) === pick && idx >= 1 && idx <= oauthVendors.length
        ? oauthVendors[idx - 1]
        : (oauthVendors.find((candidate) => candidate === pick) ??
          vendorForBackend(pick) ??
          vendorForEverydayName(pick));
    if (
      chosenVendor === undefined ||
      (!oauthVendors.includes(chosenVendor) && CONNECT_OAUTH_PROVIDERS[chosenVendor] === undefined)
    ) {
      writeErr(io, `Invalid OAuth provider. Supported: ${oauthVendors.join(", ")}.\n`);
      return 2;
    }
    return await authCommand(["login", `--${chosenVendor}`, "--oauth"], { ...io, prompt });
  }
  if (choice === "5") {
    const rawVendor = await promptChoiceWithoutKeyEcho(
      io,
      prompt,
      "Vendor name (e.g. groq, deepseek, mistral, openrouter): ",
    );
    if (rawVendor.length === 0) {
      writeOut(io, "No choice made; nothing changed. Run `omega login` any time.\n");
      return 0;
    }
    const pickedVendor = vendorForBackend(rawVendor) ?? vendorForEverydayName(rawVendor);
    if (pickedVendor === undefined) {
      writeErr(io, unknownVendorMessage(rawVendor, "login"));
      return UNKNOWN_VENDOR_EXIT_CODE;
    }
    return await authCommand(["login", `--${pickedVendor}`, "--api-key"], { ...io, prompt });
  }
  if (choice === "6" || /^(?:custom|openai-compatible)$/iu.test(choice)) {
    const baseUrl = (await prompt("Base URL (e.g. https://api.example.com/v1): ")).trim();
    if (baseUrl.length === 0) {
      writeOut(
        io,
        "No base URL entered; nothing changed. Run `omega providers add --openai-compatible <url> --key-stdin` any time.\n",
      );
      return 0;
    }
    const providerId = await promptChoiceWithoutKeyEcho(
      io,
      prompt,
      "Provider id (press Enter to derive from host): ",
    );
    const apiKey = (
      await prompt("Paste API key (input hidden, or press Enter for keyless local endpoint): ", {
        masked: true,
      })
    ).trim();
    const noKey = spaceInKeyReason(pastedApiKey(apiKey));
    if (noKey !== undefined) {
      writeErr(io, `${noKey} Nothing stored.\n`);
      return 1;
    }
    const { providersRegistryCommand } = await import("./models-registry-command.js");
    const env = io.env ?? process.env;
    const providerStore = env["OMEGA_PROVIDERS_FILE"]?.trim()
      ? new OmegaProviderStore({ env })
      : io.store !== undefined
        ? new OmegaProviderStore({ env, dir: io.store.dir })
        : new OmegaProviderStore({ env });
    return await providersRegistryCommand(
      [
        "add",
        "--openai-compatible",
        baseUrl,
        ...(providerId.length > 0 ? ["--id", providerId] : []),
        ...(apiKey.length > 0 ? ["--key-stdin"] : ["--keyless"]),
      ],
      {
        stdout: io.stdout,
        stderr: io.stderr ?? io.stdout,
        env,
        store: providerStore,
        ...(io.workspaceRoot !== undefined ? { cwd: io.workspaceRoot } : {}),
        ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
        readStdin: async () => apiKey,
      },
    );
  }
  const own = await ownCliCommand("login", [choice], { ...io, prompt }); if (own !== undefined) return own; if (choice.length > 0) {
    const directVendor = vendorForBackend(choice) ?? vendorForEverydayName(choice);
    if (directVendor !== undefined) {
      const useOAuth = hasUsableOAuthClient(directVendor, { env: io.env ?? process.env });
      return await authCommand(["login", `--${directVendor}`, useOAuth ? "--oauth" : "--api-key"], {
        ...io,
        prompt,
      });
    }
    writeErr(
      io,
      "Invalid choice. Expected 1-6 or a supported vendor name (or choose 6 / run `omega providers add` for a custom endpoint).\n",
    );
    return 2;
  }
  writeOut(io, "No choice made; nothing changed. Run `omega login` any time.\n");
  return 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import {
  maskCaughtErrorText,
  maskEchoedSpan,
  maskEchoedValue,
} from "./environment-variable-name.js";
import {
  hasUsableOAuthClient,
  isPlaceholderOAuthClientId,
  OPENCODE_CONSOLE_ORGS_URL,
  placeholderOAuthClientIdRefusal,
} from "./connect/providers.js";
import { isOAuthLoginCancelled } from "./connect/oauth-flow.js";
import type { SignInCard } from "./connect/sign-in-card.js";
import { looksLikeTypedKey, mayBePieceOfKey } from "./chat/credential-value.js";

/** Classify a failed OAuth login from its status (408 timeout, 403 denied) and the flow's own expiry code. */
function oauthLoginFailureOf(
  error: unknown,
  status: number | undefined,
  words: SignInFailureWords | undefined,
): OAuthLoginFailure {
  if (status === 408 || (error instanceof OAuthError && error.code === "code_expired")) {
    return { kind: "timeout" };
  }
  return { kind: status === 403 ? "denied" : "error", ...(words !== undefined ? { words } : {}) };
}

import { verifyVendorApiKey, type VendorApiKeyVerification } from "./providers/live-key-check.js";

// Declared last so the lines above keep their numbers (docs cite them).
/**
 * After `omega auth logout --claude-token` removed the stored Anthropic OAuth token: whether another Anthropic
 * credential (the environment, `anthropic.key`, `providers.json` or the keyring) still resolves, so a saved
 * `backend: anthropic` default keeps working and is left as written. With no anthropic entry in connect.json
 * the resolution only reads: there is nothing to synchronize from a foreign store. A resolution that throws
 * counts as still resolving, so a broken lookup never rewrites the saved default.
 */
async function anthropicStillResolves(
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const resolved = await resolveConnectBackend({ vendor: "anthropic", store, env }).catch(
    () => "threw" as const,
  );
  return resolved === "threw" || resolved.ok === true;
}

function logoutProviderStore(store: OmegaConnectStore, env: NodeJS.ProcessEnv): OmegaProviderStore {
  const fromEnv = new OmegaProviderStore({ env });
  const defaultFromEnv = new OmegaProviderStore({ env, dir: connectHomeDir(env) });
  return fromEnv.file !== defaultFromEnv.file
    ? fromEnv
    : new OmegaProviderStore({ env, dir: store.dir });
}
import {
  detectReusableLoginEntries,
  reusableLoginDetectedNotice,
  reusableLoginLabel,
} from "./chat/reusable-login.js";
import {
  incompleteApiKeyReason,
  keyUnlessStored,
  misplacedApiKey,
  pastedApiKey,
  pasteHint,
  spaceInKeyReason,
} from "./auth/pasted-api-key.js";
import { LOCAL_SERVER_VENDORS, VENDOR_ARGUMENT_VALUE_FLAGS } from "./connect/vendor-argument.js";

/** The key of `omega login openai sk-...`, unless the command signs in another way or the word could replace a stored credential by mistake. */
async function misplacedLoginKey(
  args: readonly string[],
  store: OmegaConnectStore,
): Promise<string | undefined> {
  if (
    ["--oauth", "--reuse", "--device", "--headless", "--browser", "--adc"].some((flag) =>
      args.includes(flag),
    )
  )
    return undefined;
  const named = resolveVendorArgument(args);
  const vendor = named.kind === "vendor" ? named.vendor : "anthropic"; // the default of `auth login`
  const word = misplacedApiKey(
    named.kind === "vendor" ? vendor : undefined,
    args,
    [...VENDOR_ARGUMENT_VALUE_FLAGS, "--provider", "--org", "--resource"],
    vendorForBackend,
  );
  return await keyUnlessStored(word, async () =>
    Object.hasOwn((await store.load()).credentials, vendor),
  );
}

/** The store that a sign-out of one vendor deletes from: the one whose key a chat sends, so the saved profile's first. */
async function signOutStore(
  rest: readonly string[],
  env: NodeJS.ProcessEnv,
  person: boolean,
): Promise<OmegaConnectStore> {
  const own = savedKeyStore(env);
  const homes = savedProfileHomes(env);
  if (homes === undefined || hasFlag(rest, "--all")) return own;
  if (rest.some((arg) => arg === "--claude-token" || arg.startsWith("--claude-token="))) {
    // This token is never sent, so no chat uses the home that has it: the profile's own home first, then the other one.
    const here = await own.load().then(
      (config) => config.credentials.anthropic?.authMode === "oauth",
      () => true,
    );
    return here ? own : new OmegaConnectStore({ dir: homes.base });
  }
  const named = resolveVendorArgument(rest, undefined, env);
  if (named.kind === "unknown" || (named.kind === "none" && person)) return own; // the gateway, or the list of what is stored
  // Without a name a script signs out of anthropic, as it always did.
  return keyStoreFor(named.kind === "vendor" ? named.vendor : "anthropic", env);
}

/** After a sign-out: names the key files that Omega goes on reading, after the variable that comes first. Omega did not write them, so it does not delete them. */
async function noteKeyFilesLeft(
  rest: readonly string[],
  homes: readonly string[],
  env: NodeJS.ProcessEnv,
  stderr: { write(text: string): unknown },
): Promise<void> {
  const named = resolveVendorArgument(rest, undefined, env);
  const vendors = hasFlag(rest, "--all")
    ? CONNECT_VENDORS
    : named.kind === "vendor"
      ? [named.vendor]
      : named.kind === "none"
        ? ["anthropic" as const]
        : [];
  for (const vendor of vendors) {
    const files = (
      await Promise.all(
        homes.map((home) => providerKeyFiles(home, vendor, VENDOR_PROFILES[vendor]?.aliases ?? [])),
      )
    ).flat();
    const variable = files.length === 0 ? undefined : vendorEnvApiKey(vendor, env)?.envVar;
    if (variable !== undefined)
      stderr.write(
        `omega: ${variable} is set in the environment, so Omega goes on using its key for ${vendor}. Unset it to stop that.\n`,
      );
    for (const file of files)
      stderr.write(`omega: ${keyFileLeftNote(vendor, file, false, variable)}\n`);
  }
}

/** The terms were accepted before the profile had its own sign-ins: the same person is not asked again, and `store` notes it. */
async function acceptedInMainHome(
  store: OmegaConnectStore,
  vendor: ConnectVendor,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const homes = savedProfileHomes(env);
  if (homes === undefined || store.dir !== homes.own) return false;
  const main = await new OmegaConnectStore({ dir: homes.base }).load().catch(() => undefined);
  if (main === undefined || !isTosAcknowledgedForVendor(main, vendor)) return false;
  await store.acknowledgeTos(
    main.tosAcknowledgedVendors?.[vendor] ?? main.tosAcknowledgedAt ?? new Date().toISOString(),
    vendor,
  );
  return true;
}

/** After a sign-out in the saved profile's home: the main home, whose config names the default provider, still has its key. */
function defaultStillWorks(
  store: OmegaConnectStore,
  vendor: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const homes = savedProfileHomes(env);
  return homes !== undefined && store.dir === homes.own && holdsKeyFor(vendor, homes.base);
}

/** The home with the copies that an upgrade made of the keys in `store`. */
function backupsHome(store: OmegaConnectStore, env: NodeJS.ProcessEnv): string {
  return store.dir === savedProfileHomes(env)?.own ? store.dir : connectHomeDir(env);
}
import {
  keyStoreFor,
  keyStores,
  noteSavedProfileHome,
  savedKeyStore,
  savedProfileHomes,
} from "./chat/key-stores.js";
import { holdsKeyFor, keyFileLeftNote } from "./chat/key-homes.js";
import { takeBackEnvKeys, vendorsOfEnvKeys } from "./chat/unnamed-model.js";
import { defaultAtStart } from "./chat/start-default-model.js";
import { providerKeyFiles } from "./connect/key-file.js";
import { VENDOR_PROFILES } from "./connect/vendor-metadata.js";
import { keysForbidden } from "./connect/own-address.js";
import { otherChatGptSignIn } from "./connect/chatgpt-token-sharing.js";

/** One more line under a failed sign-in, when the vendor has another way. */
function otherSignInLine(vendor: ConnectVendor): string {
  const other = otherChatGptSignIn(vendor);
  return other.length > 0 ? `${other}\n` : "";
}

/**
 * Omega keeps one credential per vendor. Before a sign-in or a key takes the place of an account, or an account that of a
 * key, one line says so and how to keep both: a profile has its own credential store. A new API key over an old one is the
 * usual way to change a key and says nothing, nor does a new sign-in over one that the provider has ended.
 */
async function noteReplacedCredential(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  vendor: ConnectVendor,
  incoming: "account sign-in" | "API key",
): Promise<void> {
  const stored = (await store.load().catch(() => undefined))?.credentials[vendor];
  if (
    stored === undefined ||
    stored.ended !== undefined ||
    (stored.authMode !== "oauth" && incoming === "API key")
  )
    return;
  const what = stored.authMode === "oauth" ? "an account sign-in" : "an API key";
  writeErr(
    io,
    `Note: ${what} is already stored for ${vendor}; this ${incoming} replaces it. ` +
      "To keep both, run this login and the chats that use it with OMEGA_PROFILE=<name>, such as OMEGA_PROFILE=work: each profile has its own sign-ins.\n",
  );
}

/**
 * After an account sign-in or import that worked (`code` 0): `--default` makes the vendor the default provider, and when
 * the next chat here would still run on another one, one line says so ({@link noteChatElsewhere}). The chat never runs on
 * the sign-in of a provider that only providers.json declares, nor on one that {@link canChatOn} refuses: neither is
 * saved as the default.
 */
async function afterAccountSignIn(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  vendor: ConnectVendor,
  rest: readonly string[],
  code: number,
): Promise<number> {
  if (code !== 0) return code;
  const stored = (await store.load().catch(() => undefined))?.credentials[vendor];
  if (stored === undefined || stored.source === "manual") return code; // Google's API-key fallback: storeApiKey said it
  const setDefault = hasFlag(rest, "--default") || hasFlag(rest, "--set-default");
  const chats = canChatOn(vendor, stored, env);
  if (!chats || !VENDORS.includes(vendor)) {
    if (!chats || setDefault) writeErr(io, signInWithoutChatNote(vendor, setDefault));
    return code;
  }
  if (setDefault)
    persistDefaultUserChatBackend(
      chatConfigHome(store.dir, env),
      vendor,
      defaultModelForVendor(vendor, stored.authMode),
    );
  noteChatElsewhere(io, env, vendor, true);
  io.onConnected?.(vendor);
  return code;
}

/** The line after a sign-in that the chat cannot run on. */
export function signInWithoutChatNote(vendor: ConnectVendor, setDefault: boolean): string {
  const unchanged = setDefault ? ", so --default changes nothing" : "";
  if (vendor === "vertex")
    return `Note: \`omega chat\` needs a Google Cloud project for vertex and none is set${unchanged}. Set GOOGLE_CLOUD_PROJECT to its id.\n`;
  return `Note: \`omega chat\` cannot run on the ${vendor} sign-in${unchanged}.${vendor === "google" ? " To chat with Gemini, store an API key: `omega login google --api-key`." : ""}\n`;
}

/**
 * One line when a chat in this folder does not use the credential just stored: who answers instead, why, and the command
 * that uses the new one. Who pays is never switched here. `includeDefault` is false after an API key, whose own line
 * already speaks of the default.
 */
function noteChatElsewhere(
  io: AuthCommandIo,
  env: NodeJS.ProcessEnv,
  vendor: ConnectVendor,
  includeDefault: boolean,
): void {
  if (!VENDORS.includes(vendor)) return; // declared in providers.json: the chat cannot use what was stored
  try {
    const workspaceRoot = io.workspaceRoot ?? process.cwd();
    const clean = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]/gu, "");
    const used = loadChatConfig(workspaceRoot, env).backend?.trim();
    if (
      used === undefined ||
      used.length === 0 ||
      vendorForBackend(used) === vendor ||
      used === vendor
    )
      return;
    const shown = maskEchoedSpan(clean(used)).slice(0, 64);
    const file = projectChatConfigPath(workspaceRoot);
    const inFolder = existsSync(file)
      ? pickChatConfig(
          JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>,
        ).backend?.trim()
      : undefined;
    if (inFolder === used) {
      writeErr(
        io,
        `Note: the chat in this folder stays on ${shown}, which ${clean(file)} chooses. To use ${vendor} here: \`omega chat --backend ${vendor}\`, or change "backend" in that file.\n`,
      );
    } else if (includeDefault) {
      writeErr(
        io,
        `Note: the chat stays on ${shown}, your default provider. To use ${vendor}: \`omega chat --backend ${vendor}\`. To make it the default, sign in with --default.\n`,
      );
    }
  } catch {
    // A best-effort hint: a config that cannot be read never fails a sign-in that worked.
  }
}
import { signInFailureWords, type SignInFailureWords } from "./connect/sign-in-failure-words.js";
import { asNewSignIn } from "./connect/shared-renewal.js";
import { tokenRequestFetch } from "./connect/token-request-fetch.js";
import { isServiceAddress } from "./connect/service-address.js";

/** `omega login <address>`: a model server of the person's own, such as a proxy. */
async function loginAtAddress(
  address: string,
  args: readonly string[],
  io: AuthCommandIo,
): Promise<number> {
  const { stdout, stderr, env, fetch: fetchImpl, prompt, isTty } = io;
  return await (await import("./connect-address-command.js")).connectAddress(address, args, {
    stdout,
    ...(stderr !== undefined ? { stderr } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(isTty !== undefined ? { isTty } : {}),
  });
}
import { reusedTool } from "./connect/reuse-sync.js";
import type { ProxyTool } from "./connect/proxy-discover.js";

/** The proxy that Claude Code or Codex goes through, connected with the key that the tool has. Undefined when it goes through none. */
async function toolProxyLogin(tool: ProxyTool, args: readonly string[], io: AuthCommandIo): Promise<number | undefined> {
  const { stdout, stderr, env, fetch: fetchImpl, prompt, isTty } = io;
  return await (await import("./connect-address-command.js")).connectToolProxy(tool, args, {
    stdout,
    ...(stderr !== undefined ? { stderr } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(isTty !== undefined ? { isTty } : {})
  });
}

/** `--reuse` where the tool goes through a proxy: its sign-in is then not the one in use. Undefined when it goes through none. */
async function reusedProxyLogin(vendor: ConnectVendor, args: readonly string[], io: AuthCommandIo): Promise<number | undefined> {
  const tool = reusedTool(vendor);
  if (tool === undefined) return undefined;
  const code = await toolProxyLogin(tool, hasFlag(args, "--default") || hasFlag(args, "--set-default") ? ["--default"] : [], io);
  if (code !== undefined && code !== 0) writeErr(io, `To sign in to ${vendor} without that proxy: omega login ${vendor} --oauth\n`);
  return code;
}

/** `omega login --from-claude` and `omega login --from-codex`. */
async function loginFromTool(args: readonly string[], io: AuthCommandIo): Promise<number> {
  const tool: ProxyTool = hasFlag(args, "--from-codex") ? "codex" : "claude-code";
  const code = await toolProxyLogin(tool, args.filter((arg) => arg !== "--from-claude" && arg !== "--from-codex"), io);
  if (code !== undefined) return code;
  const [name, vendor] = tool === "codex" ? ["Codex", "openai"] : ["Claude Code", "anthropic"];
  writeErr(io, `${name} goes through no proxy here. To take over its sign-in: omega login ${vendor} --reuse. Nothing was saved.\n`);
  return 1;
}

import { signInToAntigravity } from "./connect/antigravity-sign-in.js";
import { forgetAwsProfile, signInWithAwsProfile, type AwsSignInOptions } from "./connect/aws-profile.js";
import { savedAwsProfile } from "./connect/saved-aws-profile.js";
import { wordToCopy } from "./copy-line.js";
import { GOOGLE_WAY_QUESTION, GOOGLE_WAYS, isGoogleAccountAnswer, signInToGcloud } from "./connect/google-account.js";
import { isHeadlessEnvironment } from "./connect/oauth-flow.js";
import { OWN_CLI_SIGN_INS, ownCliNamed, ownCliOfArgs, providersNamed, runOwnCli, type OwnCliContext, type RunOwnCli } from "./connect/own-cli.js";

type Prompt = NonNullable<AuthCommandIo["prompt"]>;

const OWN_CLI_LOGIN_FLAGS = new Set(["--oauth", "--reuse", "--browser", "--device", "--headless", "--yes", "--default", "--set-default", "--accept-subscription-terms"]);
const BEDROCK_VALUE_FLAGS = new Set(["--profile", "--region", "--model"]);

async function isOnPath(command: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  return (await import("./doctor/doctor-command.js")).commandOnPath(command, env);
}

function ownCliContext(io: AuthCommandIo, env: NodeJS.ProcessEnv, args: readonly string[] = []): OwnCliContext {
  return {
    out: (text) => writeOut(io, text),
    err: (text) => writeErr(io, text),
    env,
    isTty: io.isTty ?? Boolean(process.stdin.isTTY),
    isHeadless: !hasFlag(args, "--browser") && (hasFlag(args, "--device") || hasFlag(args, "--headless") || isHeadlessEnvironment(env)),
    run: async (command, words, options) => {
      if (options.isShown && (io.prompt === undefined || io.prompt === readLine)) closeInteractivePrompt(); // the terminal is the other program's now
      return await (io.runOwnCli ?? runOwnCli)(command, words, options);
    }
  };
}

/**
 * `omega login` and `omega auth logout` for a sign-in that belongs to another company's program (connect/own-cli.ts).
 * Undefined when the words name none, or name a provider that providers.json declares under that name.
 */
async function ownCliCommand(sub: string | undefined, args: readonly string[], io: AuthCommandIo): Promise<number | undefined> {
  const env = io.env ?? process.env;
  if (sub === "logout" && hasFlag(args, "--all")) return undefined; // it forgets the profile as well, once the rest is gone
  if (sub !== "login" && sub !== "logout") return undefined;
  const declared: readonly string[] = configuredOAuthProviderIds(env);
  const isTwo = twoSignInsRefusal(args, declared);
  if (isTwo !== undefined) {
    writeErr(io, isTwo);
    return UNKNOWN_VENDOR_EXIT_CODE;
  }
  const named = ownCliOfArgs(args);
  if (named === undefined || declared.includes(named)) return undefined;
  if (sub === "logout") return await ownCliLogout(named, args, io, env);
  const badFlag = args.find((arg, index) => {
    const isValue = [...BEDROCK_VALUE_FLAGS, "--org", "--vendor", "--provider"].includes(args[index - 1] ?? "");
    const isKnown = OWN_CLI_LOGIN_FLAGS.has(arg) || /^--(?:org|vendor|provider)(?:=|$)/u.test(arg) || (named === "bedrock" && /^--(?:profile|region|model)=/u.test(arg)) || ownCliOfArgs([arg]) !== undefined || (named === "bedrock" && BEDROCK_VALUE_FLAGS.has(arg));
    return !isValue && arg.startsWith("-") && !isKnown;
  });
  if (badFlag !== undefined) {
    const key = /^--(?:api-key|key|key-stdin|token)(?:=|$)/u.test(badFlag);
    writeErr(io, key && named === "bedrock"
      ? "Omega stores no Bedrock API key: set AWS_BEARER_TOKEN_BEDROCK and AWS_REGION, then run `omega chat --backend bedrock --model <id>`. With an AWS profile: `omega login bedrock --profile <name>`.\n"
      : key ? "Google Antigravity takes no API key. For a Gemini API key: `omega login google --api-key`.\n"
        : `Unknown option for ${named}: ${formatUnknownFlagForError(badFlag)}. Run \`omega login --help\`.\n`);
    return 2;
  }
  const refusal = managedLoginRefusal(env, "oauth-browser", [named], valueAfter(args, "--org"));
  if (refusal !== undefined) {
    writeErr(io, `${refusal}\n`);
    return 2;
  }
  const context = ownCliContext(io, env, args);
  const prompt = io.prompt ?? (context.isTty ? readLine : undefined);
  try {
    if (named === "bedrock") return await bedrockLogin(context, args, io, prompt);
    const result = await signInToAntigravity(context);
    if (result !== "missing" || prompt === undefined) return result === "signed-in" ? 0 : 1;
    const way = await askGoogleWay(io, prompt);
    if (isGoogleAccountAnswer(way)) return await googleAccountLogin(io, io.store ?? savedKeyStore(env), env, {});
    if (way === "2") return await authCommand(["login", "--google", "--api-key"], { ...io, prompt });
    writeOut(io, "Nothing changed.\n");
    return 1;
  } catch (error) {
    return promptInterruptedExit(io, error);
  } finally {
    if (io.prompt === undefined) closeInteractivePrompt();
  }
}

/** The refusal when the words name one of these sign-ins and another provider beside it. A word that is no provider's name is not repeated: it can be a key. */
function twoSignInsRefusal(args: readonly string[], declared: readonly string[]): string | undefined {
  const known = providersNamed(args).map((name) => ownCliNamed(name) ?? vendorForBackend(name) ?? normalizeProviderId(name) ?? "another provider");
  const [first, second] = new Set(known);
  if (second === undefined || !known.some((name) => ownCliNamed(name) !== undefined && !declared.includes(name))) return undefined;
  return `Two providers are named, ${first} and ${second}. Name one. Nothing was changed.\n`;
}

async function bedrockLogin(context: OwnCliContext, args: readonly string[], io: AuthCommandIo, prompt: Prompt | undefined): Promise<number> {
  const { env } = context;
  const model = valueAfter(args, "--model")?.trim();
  const isDefault = hasFlag(args, "--default") || hasFlag(args, "--set-default");
  if (isDefault && !model) {
    writeErr(io, "To make Amazon Bedrock the default, name its model too: `omega login bedrock --model <id> --default`. Nothing was stored.\n");
    return 2;
  }
  const code = await signInWithAwsProfile({
    ...context,
    profile: valueAfter(args, "--profile")?.trim(),
    region: valueAfter(args, "--region")?.trim(),
    ...(prompt !== undefined ? { ask: async (question: string) => await prompt(question) } : {}),
    ...(io.checkAwsProfile !== undefined ? { check: io.checkAwsProfile } : {})
  });
  if (code !== 0) return code;
  if (model && persistDefaultUserChatBackend(chatConfigHome(connectHomeDir(env), env), "bedrock", model, { onlyIfUnset: !isDefault, isChosen: true })) {
    writeOut(io, `\`omega chat\` now starts with Bedrock's ${maskEchoedSpan(model)}.\n`);
    io.onConnected?.("bedrock");
  } else writeOut(io, `Chat with it: \`omega chat --backend bedrock --model ${wordToCopy(model || "amazon.nova-lite-v1:0", "MODEL")}\`${model ? "" : ", or another model of the account"}.\n`);
  return 0;
}

async function ownCliLogout(named: "bedrock" | "antigravity", args: readonly string[], io: AuthCommandIo, env: NodeJS.ProcessEnv): Promise<number> {
  const say = (loggedOut: boolean, text: string): void =>
    writeOut(io, hasFlag(args, "--json") ? `${JSON.stringify({ ok: true, loggedOut, message: text })}\n` : `${text}\n`);
  if (named === "antigravity") {
    say(false, "Omega holds nothing of Google Antigravity. To sign its CLI out, run `agy logout`.");
    return 0;
  }
  if (!(await forgetAwsProfile(env))) {
    say(false, "No AWS profile is saved for Amazon Bedrock; nothing changed.");
    return 0;
  }
  repairDefaultUserChatBackendOnLogout(chatConfigHome(connectHomeDir(env), env), "bedrock");
  say(true, "Omega forgot the AWS profile for Amazon Bedrock. The profile itself is as it was; `aws sso logout` ends its SSO session.");
  return 0;
}

/** Which of the two ways to Gemini. A key pasted here is not shown and is no answer. */
async function askGoogleWay(io: AuthCommandIo, prompt: Prompt): Promise<string> {
  writeOut(io, GOOGLE_WAYS);
  return (await promptChoiceWithoutKeyEcho(io, prompt, GOOGLE_WAY_QUESTION)).trim();
}

/** Gemini with a Google account that signs in through the Google Cloud CLI: what `omega login vertex --oauth` stores. */
async function googleAccountLogin(io: AuthCommandIo, store: OmegaConnectStore, env: NodeJS.ProcessEnv, options: OAuthLoginInvocationOptions): Promise<number> {
  const refusal = managedLoginRefusal(env, "oauth-browser", ["vertex"], ownField(options, "orgId"));
  if (refusal !== undefined) {
    writeErr(io, `${refusal}\n`);
    return 2;
  }
  if (!(await isOnPath("gcloud", env))) {
    writeErr(io, "The Google Cloud CLI (`gcloud`) is not installed here. Install it from https://cloud.google.com/sdk, then run `omega login vertex --oauth`. Nothing was stored.\n");
    return 1;
  }
  if (!(await signInToGcloud(ownCliContext(io, env)))) return 1;
  return await afterAccountSignIn(io, store, env, "vertex", [], await oauthLogin(io, store, "vertex", { ...options, env, forceAdc: true }));
}
