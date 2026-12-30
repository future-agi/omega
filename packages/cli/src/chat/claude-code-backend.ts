import {
  execFile,
  personsEnvironment,
  spawnForPerson as spawn,
  type ChildProcess,
  type SpawnOptions,
} from "../own-programs.js";
import { createHash } from "node:crypto";
import { chmod, mkdir, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import type {
  ContentPart,
  JsonObject,
  Message,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ModelUsage,
} from "@omega/core";
import {
  CLAUDE_CODE_DEFAULT_PERMISSION_MODE,
  claudeCodeNotFoundMessage,
  claudeCodePermissionModeProblem,
  findClaudeCodeBinary,
  type ClaudeCodeBinaryLookup,
  type ClaudeCodePermissionMode,
  type ClaudeCodePermissionOptions,
} from "@omega/code-worker-adapter";
import { ownField, regExpReplace, regExpTest } from "../own-fields.js";
import { CLAUDE_CODE_AUTH_FAILED_PREFIX, CLAUDE_CODE_EXITED_PREFIX, CLAUDE_CODE_SIGNALLED_PREFIX } from "./claude-code-turn-error.js";
import { declareRouteBilling } from "../providers/resolve-selection.js";
import {
  checkedClaudeCodeEnv,
  checkedClaudeCodeModel,
  checkedClaudeCodeModelError,
  startedModelNotice,
  untypedClaudeCodeModel,
} from "./claude-code-checked-model.js";
import {
  checkManagedLoginPolicy,
  checkManagedModelPolicy,
  loadManagedSettings,
} from "./managed-settings.js";
import {
  CLAUDE_CODE_NO_TOOLS_NOTE,
  stripToolMarkup,
  ToolMarkupFilter,
} from "./claude-code-tool-markup.js";
import { isSettledResultsRow } from "./settled-lane-results.js";

/**
 * `--backend claude-code` — streaming chat powered by the user's own, unmodified local Claude Code
 * CLI (`claude`).
 *
 * Matches the T3 Code / Goose / Zed architecture:
 * - Omega NEVER reads `~/.claude/.credentials.json` or Keychain, NEVER stores or refreshes a
 *   Claude.ai OAuth token, and NEVER sends a spoofed identity to `api.anthropic.com`.
 * - Auth state is probed strictly through `claude auth status --json` and initiated through
 *   `claude auth login --claudeai` when interactive.
 * - Each turn spawns `claude -p --output-format stream-json --verbose --include-partial-messages`
 *   with `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, and `CLAUDECODE` removed from its child
 *   environment so the user's Claude subscription owns auth cleanly even inside nested sessions. Only behind a
 *   proxy that the person set up for Claude Code do its address and key go in ({@link claudeCodeChatEnv}).
 * - Subsequent turns for the same agent with an exact matching message prefix resume the Claude
 *   Code session via `--resume <id>`, and start fresh automatically on `/new`, `/resume` of another
 *   conversation, or a failed turn. The system prompt (which carries per-turn memory and recall) is
 *   sent on every turn, so it is not part of that match.
 */

export const CLAUDE_CODE_BACKEND = "claude-code" as const;

/** Default model for `--backend claude-code` (matches Anthropic's current flagship). */
export const CLAUDE_CODE_DEFAULT_MODEL = "claude-opus-5-5";

/** Stripped from every `claude` child process launched by chat/auth, unless a proxy is set up for them ({@link claudeCodeChatEnv}). */
export const CLAUDE_CODE_CHAT_REMOVED_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDECODE",
] as const;

const DEFAULT_AUTH_PROBE_TIMEOUT_MS = 8_000;
const KILL_ESCALATION_MS = 2_000;
const MAX_SYSTEM_PROMPT_CHARS = 32_768;
const MAX_STDERR_TAIL_CHARS = 4_000;
const MAX_ACCUMULATED_TEXT_CHARS = 8 * 1024 * 1024;
const MAX_LINE_BUFFER_CHARS = 8 * 1024 * 1024;
const MAX_TRACKED_SESSIONS = 32;

const CLAUDE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/u;
const CLAUDE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const CLAUDE_AUTH_FAILURE_RE =
  /\b(?:failed to authenticate|oauth session expired|not logged in|not authenticated|please log ?in|please sign in|run `claude|authentication (?:failed|error|required)|unauthorized|invalid api key|oauth token (?:expired|invalid|revoked))\b/iu;

function isValidClaudeModel(model: string): boolean {
  return regExpTest(CLAUDE_MODEL_RE, model);
}

function isValidClaudeSessionId(sessionId: string): boolean {
  return regExpTest(CLAUDE_SESSION_ID_RE, sessionId);
}

/** A copy of `env` with API-key and nested-session variables removed for `claude`; behind a proxy of the person's, with its address and key. */
export function claudeCodeChatEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return withClaudeCodeProxy(claudeCodeSignInEnv(env), permittedClaudeCodeProxy(env));
}

export interface ClaudeCodeAuthStatus {
  readonly installed: boolean;
  readonly binaryPath?: string;
  readonly loggedIn: boolean;
  readonly email?: string;
  readonly authMethod?: string;
  readonly subscriptionType?: string;
  readonly reason?: string;
}

export interface ClaudeCodeCommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly code?: string;
  readonly signal?: NodeJS.Signals | null;
  readonly timedOut?: boolean;
}

export type ClaudeCodeExecFn = (
  binary: string,
  args: readonly string[],
  options: { readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number },
) => Promise<ClaudeCodeCommandResult>;

export interface ProbeClaudeCodeAuthOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Isolated Claude Code profile directory. */
  readonly configDir?: string;
  readonly explicitPath?: string;
  readonly timeoutMs?: number;
  readonly locateClaudeCode?: () => ClaudeCodeBinaryLookup;
  readonly execCommand?: ClaudeCodeExecFn;
}

export interface RunClaudeCodeLoginOptions extends ProbeClaudeCodeAuthOptions {
  readonly isTty?: boolean;
  readonly method?: "claudeai" | "console" | "sso";
  readonly spawnLogin?: (
    binary: string,
    args: readonly string[],
    options: { readonly env: NodeJS.ProcessEnv },
  ) => Promise<{ readonly exitCode: number | null; readonly error?: string }>;
}

export interface RunClaudeCodeLoginResult {
  readonly ok: boolean;
  readonly status: ClaudeCodeAuthStatus;
  readonly reason?: string;
}

/** Return the profile root used by Omega-managed Claude Code subscriptions. */
export function claudeCodeProfileRoot(env: NodeJS.ProcessEnv = process.env): string {
  const omegaHome = env["OMEGA_HOME"]?.trim() || env["HOME"]?.trim() || process.cwd();
  return path.join(path.resolve(omegaHome), "claude-profiles");
}

function safeProfileSlug(label: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  return slug || "profile";
}

/** Create a private profile directory without following an existing symlink. */
export async function createClaudeCodeProfileDir(
  label: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const root = claudeCodeProfileRoot(env);
  await mkdir(root, { recursive: true, mode: 0o700 });
  let candidate = path.join(root, safeProfileSlug(label));
  for (let i = 2; i < 1000; i += 1) {
    try {
      const st = await lstat(candidate);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        candidate = path.join(root, `${safeProfileSlug(label)}-${i}`);
        continue;
      }
      throw new Error("Claude Code profile path is not a directory");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await mkdir(candidate, { recursive: false, mode: 0o700 });
    await chmod(candidate, 0o700);
    return candidate;
  }
  throw new Error("Could not allocate a Claude Code profile directory.");
}

/** Validate a user supplied profile directory is canonical, private, and under HOME or OMEGA_HOME. */
export async function validateClaudeCodeConfigDir(
  input: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const raw = input.trim();
  if (raw.length === 0) throw new Error("Claude Code config directory cannot be empty.");
  const requested = path.resolve(raw);
  const roots = [env["OMEGA_HOME"], env["HOME"]]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => path.resolve(v));
  const containingRoot = roots.find((root) => {
    const relative = path.relative(root, requested);
    return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
  });
  if (containingRoot === undefined) {
    throw new Error(
      "Claude Code config directory must be strictly contained inside $HOME or $OMEGA_HOME.",
    );
  }
  // Walk every existing component so a symlinked parent cannot smuggle a profile elsewhere.
  for (const root of [containingRoot]) {
    {
      const relative = path.relative(root, requested);
      let cursor = root;
      for (const part of relative.split(path.sep).filter(Boolean)) {
        cursor = path.join(cursor, part);
        const component = await lstat(cursor).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
          throw error;
        });
        if (component?.isSymbolicLink())
          throw new Error("Claude Code config directory may not contain symlink components.");
      }
      break;
    }
  }
  const st = await lstat(requested).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (st !== undefined && !st.isDirectory())
    throw new Error("Claude Code config directory must be a directory.");
  if (st === undefined) await mkdir(requested, { recursive: true, mode: 0o700 });
  await chmod(requested, 0o700);
  const canonical = await realpath(requested);
  const canonicalRelative = path.relative(containingRoot, canonical);
  if (
    canonicalRelative.length === 0 ||
    canonicalRelative.startsWith("..") ||
    path.isAbsolute(canonicalRelative)
  ) {
    throw new Error("Claude Code config directory resolves outside $HOME or $OMEGA_HOME.");
  }
  return canonical;
}

export function claudeCodeProfileEnv(env: NodeJS.ProcessEnv, configDir: string): NodeJS.ProcessEnv {
  return { ...env, CLAUDE_CONFIG_DIR: configDir };
}

function ownString(record: Record<string, unknown>, key: string): string | undefined {
  const value = ownField(record, key);
  return typeof value === "string" ? value : undefined;
}

function ownTrimmedString(record: Record<string, unknown>, key: string): string | undefined {
  const value = ownString(record, key)?.trim();
  return value !== undefined && value.length > 0 ? value : undefined;
}

function ownFiniteNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = ownField(record, key);
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Parse `claude auth status --json` stdout without ever reading or retaining secret fields. */
export function parseClaudeCodeAuthStatusOutput(stdout: string):
  | {
      readonly loggedIn: boolean;
      readonly email?: string;
      readonly authMethod?: string;
      readonly subscriptionType?: string;
    }
  | undefined {
  const tryParse = (text: string): Record<string, unknown> | undefined => {
    try {
      return asPlainObject(JSON.parse(text));
    } catch {
      return undefined;
    }
  };
  let record = tryParse(stdout.trim());
  if (record === undefined) {
    const lines = stdout.split(/\r?\n/u);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!.trim();
      if (line.startsWith("{")) {
        record = tryParse(line);
        if (record !== undefined) break;
      }
    }
  }
  if (record === undefined) return undefined;
  const loggedIn = ownField(record, "loggedIn");
  if (typeof loggedIn !== "boolean") {
    return undefined;
  }
  const email = ownTrimmedString(record, "email");
  const authMethod = ownTrimmedString(record, "authMethod");
  const subscriptionType = ownTrimmedString(record, "subscriptionType");
  return {
    loggedIn,
    ...(email !== undefined ? { email } : {}),
    ...(authMethod !== undefined ? { authMethod } : {}),
    ...(subscriptionType !== undefined ? { subscriptionType } : {}),
  };
}

function defaultExecClaudeCommand(
  binary: string,
  args: readonly string[],
  options: { readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number },
): Promise<ClaudeCodeCommandResult> {
  return new Promise((resolve) => {
    execFile(
      binary,
      [...args],
      {
        env: personsEnvironment(options.env),
        timeout: options.timeoutMs,
        maxBuffer: 256 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const errObj = error as NodeJS.ErrnoException & {
            readonly code?: string | number;
            readonly killed?: boolean;
            readonly signal?: NodeJS.Signals | null;
          };
          const code = typeof errObj.code === "string" ? errObj.code : undefined;
          const exitCode = typeof errObj.code === "number" ? errObj.code : null;
          const signal = errObj.signal ?? null;
          const timedOut = errObj.killed === true && signal !== null;
          resolve({
            exitCode,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
            ...(code !== undefined ? { code } : {}),
            ...(signal !== null ? { signal } : {}),
            ...(timedOut ? { timedOut: true } : {}),
          });
          return;
        }
        resolve({
          exitCode: 0,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      },
    );
  });
}

function locateBinary(
  options: Pick<ProbeClaudeCodeAuthOptions, "env" | "explicitPath" | "locateClaudeCode">,
): ClaudeCodeBinaryLookup {
  if (options.locateClaudeCode !== undefined) {
    return options.locateClaudeCode();
  }
  const env = options.env ?? process.env;
  const explicitPath = options.explicitPath?.trim() || undefined;
  return findClaudeCodeBinary({
    env,
    ...(explicitPath !== undefined ? { explicitPath } : {}),
  });
}

/**
 * Probe the local `claude` CLI's authentication state via `claude auth status --json`.
 * Never reads `~/.claude/.credentials.json` or Keychain.
 */
export async function probeClaudeCodeAuthStatus(
  options: ProbeClaudeCodeAuthOptions = {},
): Promise<ClaudeCodeAuthStatus> {
  const env = options.env ?? process.env;
  const commandEnv =
    options.configDir !== undefined ? claudeCodeProfileEnv(env, options.configDir) : env;
  const found = locateBinary({ ...options, env: commandEnv });
  if (!found.ok) {
    return { installed: false, loggedIn: false, reason: found.reason };
  }
  const execFn = options.execCommand ?? defaultExecClaudeCommand;
  const timeoutMs = options.timeoutMs ?? DEFAULT_AUTH_PROBE_TIMEOUT_MS;
  const result = await execFn(found.path, ["auth", "status", "--json"], {
    env: claudeCodeChatEnv(commandEnv),
    timeoutMs,
  });
  const parsed = parseClaudeCodeAuthStatusOutput(result.stdout);
  if (parsed !== undefined) {
    return {
      installed: true,
      binaryPath: found.path,
      loggedIn: parsed.loggedIn,
      ...(parsed.email !== undefined ? { email: parsed.email } : {}),
      ...(parsed.authMethod !== undefined ? { authMethod: parsed.authMethod } : {}),
      ...(parsed.subscriptionType !== undefined
        ? { subscriptionType: parsed.subscriptionType }
        : {}),
      ...(!parsed.loggedIn ? { reason: "Claude Code is installed but not signed in yet." } : {}),
    };
  }
  if (result.timedOut === true) {
    return {
      installed: true,
      binaryPath: found.path,
      loggedIn: false,
      reason: `Timed out after ${timeoutMs}ms waiting for \`${found.path} auth status --json\`.`,
    };
  }
  if (result.code === "ENOENT" || result.code === "EACCES") {
    return {
      installed: true,
      binaryPath: found.path,
      loggedIn: false,
      reason: `Could not execute \`${found.path} auth status --json\` (${result.code}).`,
    };
  }
  const detail =
    withoutSecrets(result.stderr, env) ||
    withoutSecrets(result.stdout, env) ||
    (result.signal ? `signal ${result.signal}` : `exit ${result.exitCode ?? "unknown"}`);
  return {
    installed: true,
    binaryPath: found.path,
    loggedIn: false,
    reason: `Could not verify Claude Code sign-in status (${detail.slice(0, 240)}).`,
  };
}

function defaultSpawnClaudeLogin(
  binary: string,
  args: readonly string[],
  options: { readonly env: NodeJS.ProcessEnv },
): Promise<{ readonly exitCode: number | null; readonly error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: {
      readonly exitCode: number | null;
      readonly error?: string;
    }): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child: ChildProcess;
    try {
      child = spawn(binary, [...args], {
        env: personsEnvironment(options.env),
        stdio: "inherit",
        windowsHide: false,
      });
    } catch (error) {
      finish({ exitCode: null, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    child.once("error", (error) => {
      finish({ exitCode: null, error: error.message });
    });
    child.once("close", (code) => {
      finish({ exitCode: code });
    });
  });
}

/**
 * Run Anthropic's own interactive `claude auth login --claudeai` via the local `claude` binary,
 * then re-probe `claude auth status --json`. Never reads or stores any Claude token.
 */
export async function runClaudeCodeAuthLogin(
  options: RunClaudeCodeLoginOptions = {},
): Promise<RunClaudeCodeLoginResult> {
  const env = options.env ?? process.env;
  const commandEnv =
    options.configDir !== undefined ? claudeCodeProfileEnv(env, options.configDir) : env;
  const found = locateBinary({ ...options, env: commandEnv });
  if (!found.ok) {
    return {
      ok: false,
      status: { installed: false, loggedIn: false, reason: found.reason },
      reason: found.reason,
    };
  }
  const interactive =
    options.spawnLogin !== undefined || (options.isTty ?? Boolean(process.stdin.isTTY));
  if (!interactive) {
    const reason =
      `Claude Code is installed at ${found.path}, but signing in requires an interactive terminal. ` +
      "Run `claude auth login --claudeai` (or `omega login --reuse` in a terminal), then retry `omega chat --backend claude-code`.";
    return {
      ok: false,
      status: { installed: true, binaryPath: found.path, loggedIn: false, reason },
      reason,
    };
  }
  const methodFlag =
    options.method === "console" ? "--console" : options.method === "sso" ? "--sso" : "--claudeai";
  const spawnLogin = options.spawnLogin ?? defaultSpawnClaudeLogin;
  const run = await spawnLogin(found.path, ["auth", "login", methodFlag], {
    env: claudeCodeLoginEnv(commandEnv),
  });
  const status = await probeClaudeCodeAuthStatus({
    env: commandEnv,
    explicitPath: found.path,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.locateClaudeCode !== undefined
      ? { locateClaudeCode: options.locateClaudeCode }
      : {}),
    ...(options.execCommand !== undefined ? { execCommand: options.execCommand } : {}),
  });
  if (status.loggedIn) {
    return { ok: true, status };
  }
  const detail = run.error
    ? `Failed to start \`claude auth login ${methodFlag}\`: ${run.error}`
    : run.exitCode !== 0 && run.exitCode !== null
      ? `\`claude auth login ${methodFlag}\` exited with code ${run.exitCode}.`
      : "Claude Code sign-in did not complete.";
  return {
    ok: false,
    status,
    reason: `${detail} Run \`claude auth login --claudeai\` to sign in, or use \`omega login claude\` for an Anthropic Console API key.`,
  };
}

/** One parsed event from Claude Code's `--output-format stream-json --verbose --include-partial-messages`. */
export type ParsedClaudeCodeStreamEvent =
  | { readonly kind: "session"; readonly sessionId: string }
  | { readonly kind: "text_block_start" }
  | { readonly kind: "text_delta"; readonly text: string }
  | { readonly kind: "thinking_delta"; readonly thinking: string }
  | { readonly kind: "assistant_text"; readonly text: string; readonly sessionId?: string }
  | {
      readonly kind: "result";
      readonly subtype: string;
      readonly isError: boolean;
      readonly resultText?: string;
      readonly sessionId?: string;
      readonly usage?: ModelUsage;
      readonly errors?: readonly string[];
    };

function parseClaudeUsage(raw: unknown): ModelUsage | undefined {
  const u = asPlainObject(raw);
  if (u === undefined) return undefined;
  const rawInput = ownFiniteNumber(u, "input_tokens");
  const outputTokens = ownFiniteNumber(u, "output_tokens");
  const cacheRead = ownFiniteNumber(u, "cache_read_input_tokens");
  const cacheWrite = ownFiniteNumber(u, "cache_creation_input_tokens");
  if (
    rawInput === undefined &&
    outputTokens === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined
  ) {
    return undefined;
  }
  // In Omega's ModelUsage contract, `inputTokens` includes cached input tokens (Anthropic wire reports them separately).
  const inputTokens = (rawInput ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
  const totalTokens = outputTokens !== undefined ? inputTokens + outputTokens : undefined;
  return {
    inputTokens,
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheRead !== undefined ? { cacheReadInputTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteInputTokens: cacheWrite } : {}),
  };
}

/** Parse one NDJSON line emitted by `claude -p --output-format stream-json`. Pure and fail-soft. */
export function parseClaudeCodeStreamLine(line: string): ParsedClaudeCodeStreamEvent | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0 || !trimmed.startsWith("{")) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const record = asPlainObject(raw);
  if (record === undefined) return undefined;
  const type = ownString(record, "type");

  if (type === "system") {
    const sid = ownTrimmedString(record, "session_id");
    return sid !== undefined ? { kind: "session", sessionId: sid } : undefined;
  }

  if (type === "stream_event") {
    const ev = asPlainObject(ownField(record, "event"));
    if (ev === undefined) return undefined;
    const evType = ownString(ev, "type");
    if (evType === "content_block_start") {
      const block = asPlainObject(ownField(ev, "content_block"));
      if (block !== undefined && ownString(block, "type") === "text") {
        return { kind: "text_block_start" };
      }
      return undefined;
    }
    if (evType === "content_block_delta") {
      const d = asPlainObject(ownField(ev, "delta"));
      if (d === undefined) return undefined;
      const deltaType = ownString(d, "type");
      if (deltaType === "text_delta") {
        const text = ownString(d, "text");
        if (text !== undefined && text.length > 0) {
          return { kind: "text_delta", text };
        }
      }
      if (deltaType === "thinking_delta") {
        const thinking = ownString(d, "thinking");
        if (thinking !== undefined && thinking.length > 0) {
          return { kind: "thinking_delta", thinking };
        }
      }
    }
    return undefined;
  }

  if (type === "assistant") {
    const message = asPlainObject(ownField(record, "message"));
    if (message === undefined) return undefined;
    const content = ownField(message, "content");
    if (!Array.isArray(content)) return undefined;
    const textParts: string[] = [];
    for (const block of content) {
      const b = asPlainObject(block);
      if (b !== undefined && ownString(b, "type") === "text") {
        const text = ownString(b, "text");
        if (text !== undefined && text.length > 0) {
          textParts.push(text);
        }
      }
    }
    if (textParts.length === 0) return undefined;
    const sid = ownTrimmedString(record, "session_id");
    return {
      kind: "assistant_text",
      text: textParts.join("\n\n"),
      ...(sid !== undefined ? { sessionId: sid } : {}),
    };
  }

  if (type === "result") {
    const subtype = ownString(record, "subtype") ?? "unknown";
    const isError = ownField(record, "is_error") === true || subtype.startsWith("error");
    const resultText = ownString(record, "result");
    const sid = ownTrimmedString(record, "session_id");
    const usage = parseClaudeUsage(ownField(record, "usage"));
    const rawErrors = ownField(record, "errors");
    const errors = Array.isArray(rawErrors)
      ? rawErrors.filter(
          (item): item is string => typeof item === "string" && item.trim().length > 0,
        )
      : undefined;
    return {
      kind: "result",
      subtype,
      isError,
      ...(resultText !== undefined ? { resultText } : {}),
      ...(sid !== undefined ? { sessionId: sid } : {}),
      ...(usage !== undefined ? { usage } : {}),
      ...(errors !== undefined && errors.length > 0 ? { errors } : {}),
    };
  }

  return undefined;
}

function serializeContent(content: string | readonly ContentPart[]): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const part of content) {
    if (part.type === "text") {
      parts.push(part.text);
    } else if (part.type === "event") {
      parts.push(`${part.name}: ${JSON.stringify(part.payload)}`);
    } else if (part.type === "search_result") {
      const body = part.content.map((c) => c.text).join("\n");
      parts.push(`[${part.title}]\n${body}`);
    } else {
      parts.push(`[${part.type}: ${part.filename ?? part.mimeType}]`);
    }
  }
  return parts.join("\n");
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function hashTurnMessage(role: string, name: string | undefined, trimmedText: string): string {
  return sha256Text(`${role}\0${name ?? ""}\0${trimmedText}`);
}

function formatMessagesForPrompt(messages: readonly Message[]): string {
  if (messages.length === 1) {
    return serializeContent(messages[0]!.content).trim();
  }
  return messages
    .map((m) => {
      const text = serializeContent(m.content).trim();
      if (text.length === 0) return "";
      const roleLabel =
        m.role === "user"
          ? "User"
          : m.role === "assistant"
            ? "Assistant"
            : `Tool (${m.name ?? "result"})`;
      return `${roleLabel}:\n${text}`;
    })
    .filter((entry) => entry.length > 0)
    .join("\n\n");
}

/** Build the system prompt (turn 1) and stdin prompt for a Claude Code turn. Exported for tests. */
export function buildClaudeCodeTurnPrompt(
  messages: readonly Message[],
  resuming: boolean,
  resumeStartIndex?: number,
): {
  readonly systemPrompt?: string;
  readonly prompt: string;
  readonly nonSystemCount: number;
  readonly nonSystemHashes: readonly string[];
} {
  const systemParts: string[] = [];
  const nonSystem: Message[] = [];
  // The results of background tasks stand in one turn only. Without a hash they do not make the next one a new talk.
  const nonSystemHashes: string[] = [];
  /** Where the message behind each hashed one stands. */
  const behind: number[] = [];
  for (const msg of messages) {
    const text = serializeContent(msg.content).trim();
    // Developer rows are harness steering (the goal anchor), so they go with the system prompt.
    if (msg.role === "system" || msg.role === "developer") {
      if (text.length > 0) systemParts.push(text);
    } else {
      nonSystem.push(msg);
      if (isSettledResultsRow(msg)) continue;
      nonSystemHashes.push(hashTurnMessage(msg.role, msg.name, text));
      behind.push(nonSystem.length);
    }
  }

  const rawSystem = systemParts.join("\n\n").trim();
  const systemPrompt =
    rawSystem.length > 0
      ? rawSystem.length > MAX_SYSTEM_PROMPT_CHARS
        ? rawSystem.slice(0, MAX_SYSTEM_PROMPT_CHARS)
        : rawSystem
      : undefined;

  if (resuming) {
    let startIdx: number;
    if (
      resumeStartIndex !== undefined &&
      resumeStartIndex >= 0 &&
      resumeStartIndex <= behind.length
    ) {
      startIdx = resumeStartIndex === 0 ? 0 : behind[resumeStartIndex - 1]!;
    } else {
      startIdx = nonSystem.length;
      for (let i = nonSystem.length - 1; i >= 0; i -= 1) {
        if (nonSystem[i]!.role === "assistant") break;
        startIdx = i;
      }
    }
    const tail = nonSystem.slice(startIdx);
    const prompt = formatMessagesForPrompt(tail);
    return {
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      prompt,
      nonSystemCount: nonSystem.length,
      nonSystemHashes,
    };
  }

  return {
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    prompt: formatMessagesForPrompt(nonSystem),
    nonSystemCount: nonSystem.length,
    nonSystemHashes,
  };
}

function appendBoundedTail(current: string, chunk: string, limit: number): string {
  const combined = current + chunk;
  return combined.length <= limit ? combined : combined.slice(combined.length - limit);
}

function looksLikeClaudeAuthFailure(text: string): boolean {
  return regExpTest(CLAUDE_AUTH_FAILURE_RE, text);
}

function formatClaudeTurnError(input: {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly resultText?: string;
  readonly errors?: readonly string[];
  readonly stderrTail: string; readonly proxy?: ClaudeCodeProxy | undefined;
}): string {
  const said = [...(input.errors ?? []), input.resultText?.trim() ?? "", input.stderrTail.trim()]
    .filter((part) => part.length > 0)
    .join(" — ");
  const detail = withoutProxyKey(said, input.proxy); if (input.proxy !== undefined && looksLikeClaudeAuthFailure(detail)) return proxyRefusal(input.proxy, detail);

  if (looksLikeClaudeAuthFailure(detail)) {
    return (
      `${CLAUDE_CODE_AUTH_FAILED_PREFIX} (${detail.slice(0, 300)}). ` +
      "Run `omega login --reuse` (or `claude auth login --claudeai`) to sign in with your Claude account, " +
      "or use `omega login claude` for an Anthropic Console API key."
    );
  }
  if (detail.length > 0) {
    return `${CLAUDE_CODE_EXITED_PREFIX} with an error${input.exitCode !== null ? ` (code ${input.exitCode})` : ""}: ${detail.slice(0, 600)}`;
  }
  if (input.signal !== null) {
    return `${CLAUDE_CODE_SIGNALLED_PREFIX} ${input.signal}.`;
  }
  return `${CLAUDE_CODE_EXITED_PREFIX} with code ${input.exitCode ?? "unknown"}.`;
}

export type ClaudeCodeSpawnFn = (
  binary: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface CreateClaudeCodeChatProviderOptions extends ClaudeCodePermissionOptions {
  readonly claudePath: string;
  /** Optional isolated Claude Code profile directory. */
  readonly configDir?: string;
  readonly model: string;
  /** The model `claude` is started on when it is not `model` itself: its full name, under managed model rules. */
  readonly startModel?: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly totalTimeoutMs?: number;
  readonly spawnImpl?: ClaudeCodeSpawnFn;
}

interface ClaudeCodeSessionState {
  readonly sessionId: string;
  readonly messageHashes: readonly string[];
}

function prefixesMatch(prior: readonly string[], current: readonly string[]): boolean {
  if (current.length <= prior.length) return false;
  for (let i = 0; i < prior.length; i += 1) {
    if (prior[i] !== current[i]) return false;
  }
  return true;
}

/**
 * Create a streaming `ModelProvider` backed by the unmodified local `claude` CLI.
 * Route billing is declared as `"plan"` so `/cost` reports `"billed by your plan, not per token"`.
 */
export function createClaudeCodeChatProvider(
  options: CreateClaudeCodeChatProviderOptions,
): ModelProvider {
  const model = options.model.trim();
  if (!isValidClaudeModel(model)) {
    throw new Error(
      `Invalid Claude Code model "${model.slice(0, 64)}": model names must start with an alphanumeric character and contain no whitespace or leading dashes.`,
    );
  }
  const startModel = options.startModel ?? model;
  const permissionMode: ClaudeCodePermissionMode =
    options.permissionMode ?? CLAUDE_CODE_DEFAULT_PERMISSION_MODE;
  const permissionProblem = claudeCodePermissionModeProblem({
    permissionMode,
    ...(options.allowAcceptEdits !== undefined
      ? { allowAcceptEdits: options.allowAcceptEdits }
      : {}),
    ...(options.allowBypassPermissions !== undefined
      ? { allowBypassPermissions: options.allowBypassPermissions }
      : {}),
  });
  if (permissionProblem !== undefined) {
    throw new Error(permissionProblem);
  }

  const spawnFn: ClaudeCodeSpawnFn =
    options.spawnImpl ?? ((bin, args, opts) => spawn(bin, [...args], opts));
  const providerId = `${CLAUDE_CODE_BACKEND}:${model}`;
  const route = Object.freeze({
    providerId: CLAUDE_CODE_BACKEND,
    endpointId: "cli",
    modelId: model,
  });
  if (permittedClaudeCodeProxy(options.env) === undefined) declareRouteBilling(route, "plan"); // who pays behind a proxy is not known

  // Track Claude Code `--resume` sessions strictly per agent id and verified message-prefix hash so
  // shared-provider organs (verifier, planner, subagents) or `/resume` never cross-contaminate another
  // conversation's Claude session.
  const sessions = new Map<string, ClaudeCodeSessionState>();

  function rememberSession(agentKey: string, state: ClaudeCodeSessionState): void {
    sessions.delete(agentKey);
    if (sessions.size >= MAX_TRACKED_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey !== undefined) sessions.delete(oldestKey);
    }
    sessions.set(agentKey, state);
  }

  async function* streamTurn(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (request.signal?.aborted) {
      throw new Error("Claude Code turn aborted before start.");
    }

    const agentId =
      typeof request.agent?.id === "string" && request.agent.id.trim().length > 0
        ? request.agent.id.trim()
        : "default";

    const fullBuilt = buildClaudeCodeTurnPrompt(request.messages, false);
    const prior = sessions.get(agentId);

    let canResume = false;
    let resumeSessionId: string | undefined;
    let built = fullBuilt;

    if (
      prior !== undefined &&
      isValidClaudeSessionId(prior.sessionId) &&
      prefixesMatch(prior.messageHashes, fullBuilt.nonSystemHashes)
    ) {
      const resumed = buildClaudeCodeTurnPrompt(request.messages, true, prior.messageHashes.length);
      if (resumed.prompt.length > 0) {
        canResume = true;
        resumeSessionId = prior.sessionId;
        built = resumed;
      }
    }

    if (!canResume) {
      sessions.delete(agentId);
    }

    // Isolate chat turns as a pure streaming text model: disable Claude Code's built-in tools,
    // user MCP servers, and user setting sources so ~/.claude/settings.json allow-rules cannot
    // execute commands or file edits outside Omega's sandbox and approval gate. Users who want
    // Claude Code's native coding agent use `omega code-worker chat --provider claude-code`.
    // Pass `--append-system-prompt` on every turn (including `--resume`) because Claude Code
    // rebuilds its system prompt per invocation.
    const args: string[] = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-mode",
      permissionMode,
      "--tools",
      "",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--setting-sources",
      "",
      "--model",
      startModel,
      ...(canResume && resumeSessionId !== undefined ? ["--resume", resumeSessionId] : []),
      `--append-system-prompt=${built.systemPrompt !== undefined ? `${built.systemPrompt}\n\n` : ""}${CLAUDE_CODE_NO_TOOLS_NOTE}`,
    ];

    const proxy = permittedClaudeCodeProxy(options.env); const child = spawnFn(options.claudePath, args, {
      cwd: options.cwd,
      env: claudeCodeChatEnv(
        options.configDir !== undefined
          ? claudeCodeProfileEnv(options.env, options.configDir)
          : options.env,
      ),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const queue: Array<ModelStreamEvent | { readonly __done: true; readonly error?: Error }> = [];
    let wake: (() => void) | undefined;
    const enqueue = (
      item: ModelStreamEvent | { readonly __done: true; readonly error?: Error },
    ): void => {
      queue.push(item);
      const fn = wake;
      wake = undefined;
      fn?.();
    };

    let lineBuffer = "";
    let lineOverflowed = false;
    let stderrTail = "";
    let streamedText = "";
    let sawStreamDelta = false;
    let needsBlockSeparator = false;
    let assistantFallbackText = "";
    const toolMarkup = new ToolMarkupFilter();
    let resultEvent: Extract<ParsedClaudeCodeStreamEvent, { readonly kind: "result" }> | undefined;
    let turnSessionId = canResume ? resumeSessionId : undefined;
    let aborted = false;
    let timedOut = false;
    let finished = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const clearKillTimer = (): void => {
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const killChild = (): void => {
      if (child.killed || child.exitCode !== null) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      if (killTimer === undefined) {
        killTimer = setTimeout(() => {
          try {
            if (child.exitCode === null) child.kill("SIGKILL");
          } catch {
            // Already exited.
          }
        }, KILL_ESCALATION_MS);
        killTimer.unref?.();
      }
    };

    const onAbort = (): void => {
      aborted = true;
      killChild();
    };

    const cleanupTurnListeners = (): void => {
      if (request.signal !== undefined) {
        request.signal.removeEventListener("abort", onAbort);
      }
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
    };

    const handleParsedLine = (line: string): void => {
      const parsed = parseClaudeCodeStreamLine(line);
      if (parsed === undefined) return;
      if (parsed.kind === "session") {
        if (isValidClaudeSessionId(parsed.sessionId)) {
          turnSessionId = parsed.sessionId;
        }
        return;
      }
      if (parsed.kind === "text_block_start") {
        if (streamedText.length > 0 && !/\s$/u.test(streamedText)) {
          needsBlockSeparator = true;
        }
        return;
      }
      if (parsed.kind === "text_delta") {
        sawStreamDelta = true;
        const chunkText = toolMarkup.push(needsBlockSeparator ? `\n\n${parsed.text}` : parsed.text);
        needsBlockSeparator = false;
        if (chunkText.length === 0) return;
        if (streamedText.length < MAX_ACCUMULATED_TEXT_CHARS) {
          streamedText += chunkText.slice(0, MAX_ACCUMULATED_TEXT_CHARS - streamedText.length);
        }
        enqueue({
          kind: "model.stream.delta",
          content: chunkText,
          metadata: { source: "claude-code.stream", providerId },
        });
        return;
      }
      if (parsed.kind === "thinking_delta") {
        enqueue({
          kind: "model.stream.reasoning",
          content: parsed.thinking,
          metadata: { source: "claude-code.thinking", providerId },
        });
        return;
      }
      if (parsed.kind === "assistant_text") {
        const sid = ownField(parsed, "sessionId");
        if (typeof sid === "string" && isValidClaudeSessionId(sid)) turnSessionId = sid;
        assistantFallbackText = parsed.text;
        return;
      }
      if (parsed.kind === "result") {
        const sid = ownField(parsed, "sessionId");
        if (typeof sid === "string" && isValidClaudeSessionId(sid)) turnSessionId = sid;
        resultEvent = parsed;
      }
    };

    try {
      if (request.signal !== undefined) {
        request.signal.addEventListener("abort", onAbort, { once: true });
        if (request.signal.aborted) {
          onAbort();
        }
      }

      if (
        options.totalTimeoutMs !== undefined &&
        Number.isFinite(options.totalTimeoutMs) &&
        options.totalTimeoutMs > 0
      ) {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          killChild();
        }, options.totalTimeoutMs);
        timeoutTimer.unref?.();
      }

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("error", () => {});
      child.stdout?.on("data", (chunk: string) => {
        if (lineOverflowed) {
          const nl = chunk.indexOf("\n");
          if (nl < 0) return;
          lineOverflowed = false;
          lineBuffer = chunk.slice(nl + 1);
        } else {
          lineBuffer += chunk;
        }
        let newlineIdx = lineBuffer.indexOf("\n");
        while (newlineIdx >= 0) {
          const line = lineBuffer.slice(0, newlineIdx);
          lineBuffer = lineBuffer.slice(newlineIdx + 1);
          handleParsedLine(line);
          newlineIdx = lineBuffer.indexOf("\n");
        }
        if (lineBuffer.length > MAX_LINE_BUFFER_CHARS) {
          lineBuffer = "";
          lineOverflowed = true;
        }
      });

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("error", () => {});
      child.stderr?.on("data", (chunk: string) => {
        stderrTail = appendBoundedTail(stderrTail, chunk, MAX_STDERR_TAIL_CHARS);
      });

      child.once("error", (error) => {
        if (finished) return;
        finished = true;
        cleanupTurnListeners();
        clearKillTimer();
        sessions.delete(agentId);
        enqueue({
          __done: true,
          error: new Error(`Failed to run Claude Code (${options.claudePath}): ${error.message}`),
        });
      });

      child.once("close", (exitCode, signal) => {
        if (finished) return;
        finished = true;
        cleanupTurnListeners();
        clearKillTimer();

        if (!lineOverflowed && lineBuffer.trim().length > 0) {
          handleParsedLine(lineBuffer);
          lineBuffer = "";
        }

        if (aborted) {
          sessions.delete(agentId);
          enqueue({ __done: true, error: new Error("Claude Code turn aborted.") });
          return;
        }
        if (timedOut) {
          sessions.delete(agentId);
          enqueue({
            __done: true,
            error: new Error(`Claude Code turn timed out after ${options.totalTimeoutMs}ms.`),
          });
          return;
        }

        const failed =
          resultEvent?.isError === true || (exitCode !== 0 && exitCode !== null) || signal !== null;
        if (failed) {
          sessions.delete(agentId);
          const reason = formatClaudeTurnError({
            exitCode,
            signal,
            ...(resultEvent?.resultText !== undefined
              ? { resultText: resultEvent.resultText }
              : {}),
            ...(resultEvent?.errors !== undefined ? { errors: resultEvent.errors } : {}),
            stderrTail, proxy,
          });
          const failure = new Error(
            checkedClaudeCodeModelError(model, startModel, reason),
          ) as Error & {
            status?: number;
            retryAfterMs?: number;
            code?: string;
          };
          const lowerReason = reason.toLowerCase();
          if (/\b(?:429|rate[ -]?limit|too many requests|usage limit|quota)\b/u.test(lowerReason)) {
            failure.status = 429;
            failure.code =
              lowerReason.includes("quota") || lowerReason.includes("usage limit")
                ? "quota_exhausted"
                : "rate_limit";
            const retrySeconds = /retry(?:-after| in)\s*:?[ ]*(\d+(?:\.\d+)?)\s*s?/u.exec(
              lowerReason,
            )?.[1];
            if (retrySeconds !== undefined)
              failure.retryAfterMs = Math.min(
                86_400_000,
                Math.max(0, Math.ceil(Number(retrySeconds) * 1000)),
              );
          }
          enqueue({ __done: true, error: failure });
          return;
        }

        if (sawStreamDelta) {
          const tail = toolMarkup.flush();
          if (tail.length > 0) {
            if (streamedText.length < MAX_ACCUMULATED_TEXT_CHARS) {
              streamedText += tail.slice(0, MAX_ACCUMULATED_TEXT_CHARS - streamedText.length);
            }
            enqueue({
              kind: "model.stream.delta",
              content: tail,
              metadata: { source: "claude-code.stream", providerId },
            });
          }
        }
        const finalText = sawStreamDelta
          ? streamedText
          : stripToolMarkup(
              assistantFallbackText.length > 0
                ? assistantFallbackText
                : (resultEvent?.resultText ?? ""),
            );

        if (resultEvent === undefined && !sawStreamDelta && finalText.length === 0) {
          sessions.delete(agentId);
          enqueue({
            __done: true,
            error: new Error(
              stderrTail.trim().length > 0
                ? `${CLAUDE_CODE_EXITED_PREFIX} without returning a response: ${withoutProxyKey(stderrTail.trim(), proxy).slice(0, 400)}`
                : `${CLAUDE_CODE_EXITED_PREFIX} cleanly without returning a response.`,
            ),
          });
          return;
        }

        if (!sawStreamDelta && finalText.length > 0) {
          enqueue({
            kind: "model.stream.delta",
            content: finalText,
            metadata: { source: "claude-code.final", providerId },
          });
        }

        if (turnSessionId !== undefined && isValidClaudeSessionId(turnSessionId)) {
          rememberSession(agentId, {
            sessionId: turnSessionId,
            messageHashes: [
              ...fullBuilt.nonSystemHashes,
              hashTurnMessage("assistant", undefined, finalText.trim()),
            ],
          });
        } else {
          sessions.delete(agentId);
        }

        const response: ModelResponse = {
          content: finalText,
          ...(resultEvent?.usage !== undefined ? { usage: resultEvent.usage } : {}),
          ...(turnSessionId !== undefined
            ? { metadata: { sessionId: turnSessionId } as JsonObject }
            : {}),
        };
        enqueue({
          kind: "model.stream.completed",
          response,
          metadata: { providerId, api: "claude-code.cli" },
        });
        enqueue({ __done: true });
      });

      // Write the turn prompt to stdin and close it; swallow EPIPE if the child exited immediately.
      if (child.stdin !== null) {
        child.stdin.on("error", () => {});
        child.stdin.end(built.prompt);
      }

      for (;;) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        const item = queue.shift()!;
        if ("__done" in item) {
          if (item.error !== undefined) {
            throw item.error;
          }
          return;
        }
        yield item;
      }
    } finally {
      if (!finished) {
        aborted = true;
        sessions.delete(agentId);
        killChild();
      }
      // Keep `killTimer` armed until `close`/`error` fires so an unresponsive child still receives SIGKILL.
      cleanupTurnListeners();
    }
  }

  return {
    id: providerId,
    supports: ["text"],
    requestModel: model,
    billing: "paid",
    billingSource: "caller",
    route,
    stream: streamTurn,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      let finalResponse: ModelResponse | undefined;
      let fallbackText = "";
      for await (const event of streamTurn(request)) {
        if (event.kind === "model.stream.delta" && typeof event.content === "string") {
          fallbackText += event.content;
        } else if (event.kind === "model.stream.completed" && event.response !== undefined) {
          finalResponse = event.response;
        }
      }
      return finalResponse ?? { content: fallbackText };
    },
  };
}

export type ClaudeCodeChatBackendResolution =
  | {
      readonly ok: true;
      readonly provider: ModelProvider;
      readonly model: string;
      readonly binaryPath: string;
      /** The line to show when managed model rules made Omega choose the model. */
      readonly notice?: string;
    }
  | { readonly ok: false; readonly reason: string };

export interface ResolveClaudeCodeChatBackendOptions extends ClaudeCodePermissionOptions {
  readonly model?: string;
  /** `model` comes from a settings file and nobody typed it for this start. */
  readonly savedModel?: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly explicitPath?: string;
  readonly configDir?: string;
  readonly totalTimeoutMs?: number;
  readonly locateClaudeCode?: () => ClaudeCodeBinaryLookup;
  readonly spawnImpl?: ClaudeCodeSpawnFn;
}

/** Resolve `--backend claude-code` into a live streaming `ModelProvider`, or a typed actionable failure. */
export async function resolveClaudeCodeChatBackend(
  options: ResolveClaudeCodeChatBackendOptions,
): Promise<ClaudeCodeChatBackendResolution> {
  const env =
    options.configDir !== undefined
      ? claudeCodeProfileEnv(options.env, options.configDir)
      : options.env;
  const found = locateBinary({
    env,
    ...(options.explicitPath !== undefined ? { explicitPath: options.explicitPath } : {}),
    ...(options.locateClaudeCode !== undefined
      ? { locateClaudeCode: options.locateClaudeCode }
      : {}),
  });
  if (!found.ok) {
    return { ok: false, reason: found.reason };
  }

  // Permission mode comes strictly from caller options (never env vars), matching code-worker policy.
  const rawPermission = options.permissionMode ?? CLAUDE_CODE_DEFAULT_PERMISSION_MODE;
  const permissionProblem = claudeCodePermissionModeProblem({
    permissionMode: rawPermission,
    ...(options.allowAcceptEdits !== undefined
      ? { allowAcceptEdits: options.allowAcceptEdits }
      : {}),
    ...(options.allowBypassPermissions !== undefined
      ? { allowBypassPermissions: options.allowBypassPermissions }
      : {}),
  });
  if (permissionProblem !== undefined) {
    return { ok: false, reason: permissionProblem };
  }

  const asked = options.model?.trim() || undefined;
  const proxy = permittedClaudeCodeProxy(env), standard = proxy === undefined ? CLAUDE_CODE_DEFAULT_MODEL : proxyModel(proxy);
  const wanted = asked ?? standard;
  if (!isValidClaudeModel(wanted)) {
    return {
      ok: false,
      reason: `Invalid Claude Code model "${wanted.slice(0, 64)}": model names must start with an alphanumeric character and contain no whitespace or leading dashes.`,
    };
  }
  const loadedManaged = loadManagedSettings(env);
  if (loadedManaged.failClosed === true) {
    return {
      ok: false,
      reason: `Blocked by managed settings: managed settings failed closed (${loadedManaged.errors.join("; ") || "malformed admin file"}).`,
    };
  }
  const orgId = env["OMEGA_ORG_ID"]?.trim();
  // The rules were asked about the proxy itself in permittedClaudeCodeProxy; the Claude sign-in is not used with it.
  const managedLogin = proxy !== undefined ? { allowed: true as const } : checkManagedLoginPolicy(loadedManaged.settings, {
    method: "oauth-browser",
    provider: "anthropic",
    ...(orgId !== undefined && orgId.length > 0 ? { orgId } : {}),
  });
  if (!managedLogin.allowed) {
    return { ok: false, reason: `Blocked by managed settings: ${managedLogin.reason}` };
  }
  const chosen =
    asked !== undefined && options.savedModel !== true
      ? { ok: true as const, model: asked }
      : untypedClaudeCodeModel(loadedManaged.settings, standard, env, asked);
  if (!chosen.ok) {
    return { ok: false, reason: `Blocked by managed settings: ${chosen.reason}` };
  }
  const { model } = chosen;
  const why = "why" in chosen ? chosen.why : undefined;
  const managedModel = checkManagedModelPolicy(loadedManaged.settings, model, CLAUDE_CODE_BACKEND);
  if (!managedModel.allowed) {
    return { ok: false, reason: `Blocked by managed settings: ${managedModel.reason}` };
  }
  const checked = checkedClaudeCodeModel(loadedManaged.settings, model, env);
  if (!checked.ok) {
    return { ok: false, reason: `Blocked by managed settings: ${checked.reason}` };
  }
  const provider = createClaudeCodeChatProvider({
    claudePath: found.path,
    model,
    startModel: checked.model,
    cwd: options.cwd ?? process.cwd(),
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    env: checkedClaudeCodeEnv(loadedManaged.settings, checked.model, env),
    permissionMode: rawPermission,
    ...(options.allowAcceptEdits !== undefined
      ? { allowAcceptEdits: options.allowAcceptEdits }
      : {}),
    ...(options.allowBypassPermissions !== undefined
      ? { allowBypassPermissions: options.allowBypassPermissions }
      : {}),
    ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
    ...(options.spawnImpl !== undefined ? { spawnImpl: options.spawnImpl } : {}),
  });

  return {
    ok: true,
    provider,
    model,
    binaryPath: found.path,
    ...(why !== undefined ? { notice: startedModelNotice(checked.model, why) } : {}),
  };
}

/** Synchronous binary-only check (no subprocess) for cheap startup hints. */
export function claudeCodeBinaryPresent(env: NodeJS.ProcessEnv = process.env): boolean {
  return locateBinary({ env }).ok;
}

export { claudeCodeNotFoundMessage };

/** Whether a resolver detail is the "Claude Code is not installed" message. */
export function isClaudeCodeNotFoundDetail(detail: string): boolean {
  return detail.includes(claudeCodeNotFoundMessage().split(".")[0]!);
}

// Last in the file (imports are hoisted), so that the lines above keep their numbers.
import { CLAUDE_CREDENTIALS, claudeCodeProxyIn, type ClaudeCodeProxy } from "../connect/proxy-discover.js";
import { keysForbidden } from "../connect/own-address.js";
import { providerIdFromBaseUrl } from "../connect/provider-id-of-address.js";
import { companyKeyRefusal } from "../model-policy.js";
import { declinedEnvKeys } from "./chat-model-memory.js";
import { redactSecretValuesInText } from "@omega/core";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";

/** `env` for the person's own Claude sign-in: without a key and without the mark of a Claude Code around this one. */
function claudeCodeSignInEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  for (const name of CLAUDE_CODE_CHAT_REMOVED_ENV) delete copy[name];
  return copy;
}

/** `env` for `claude auth login`: it signs in to Anthropic itself, so the address of a proxy stays out as its key does. */
function claudeCodeLoginEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = claudeCodeSignInEnv(env);
  delete copy["ANTHROPIC_BASE_URL"];
  return copy;
}

/**
 * The proxy that the person set up for Claude Code, with a key beside it. Undefined where a rule of the company forbids keys or this server,
 * and where the person said no to the key in the environment: then everything is as without a proxy.
 */
function permittedClaudeCodeProxy(env: NodeJS.ProcessEnv): ClaudeCodeProxy | undefined {
  const named = claudeCodeProxyIn(env);
  if (named === undefined) return undefined;
  const declined = named.isFromEnvironment ? declinedEnvKeys(env) : [];
  const credentials = { ...named.credentials };
  for (const name of CLAUDE_CREDENTIALS) if (declined.includes(name)) delete credentials[name];
  if (Object.keys(credentials).length === 0 || keysForbidden(env)) return undefined;
  const { baseUrl } = named;
  if (companyKeyRefusal(env, providerIdFromBaseUrl(baseUrl), { address: baseUrl, added: true }) !== undefined) return undefined;
  return { ...named, credentials };
}

/** `signIn` with the address and the key of `proxy`. This environment is the only place where the key is written out. */
function withClaudeCodeProxy(signIn: NodeJS.ProcessEnv, proxy: ClaudeCodeProxy | undefined): NodeJS.ProcessEnv {
  if (proxy === undefined) return signIn;
  const env: NodeJS.ProcessEnv = { ...signIn, ANTHROPIC_BASE_URL: proxy.baseUrl };
  for (const name of CLAUDE_CREDENTIALS) {
    const secret = proxy.credentials[name];
    if (secret !== undefined) env[name] = secret.reveal();
  }
  return env;
}

/** The model for a chat that names none: the one Claude Code is set to, else Omega's usual one if the proxy has it, else its first Claude. */
function proxyModel({ model, models }: ClaudeCodeProxy): string {
  if (model !== undefined && isValidClaudeModel(model)) return model;
  const usable = models.filter(isValidClaudeModel);
  if (usable.length === 0 || usable.includes(CLAUDE_CODE_DEFAULT_MODEL)) return CLAUDE_CODE_DEFAULT_MODEL;
  return usable.find((name) => name.startsWith("claude")) ?? usable[0]!;
}

function withoutProxyKey(text: string, proxy: ClaudeCodeProxy | undefined): string {
  return CLAUDE_CREDENTIALS.reduce((shown, name) => {
    const secret = proxy?.credentials[name]?.reveal();
    return secret === undefined ? shown : shown.replaceAll(secret, "[key]");
  }, text);
}

/**
 * What a program said, in one line for the screen: without the key of the proxy and every other key in it or in `env`, and without signs that
 * steer a terminal. The whole text is looked at before anything is cut off it, for half a key is known by nobody.
 */
function withoutSecrets(said: string, env: NodeJS.ProcessEnv): string {
  const held = CLAUDE_CREDENTIALS.flatMap((name) => env[name]?.trim() || []);
  const shown = held.reduce((text, key) => text.replaceAll(key, "[key]"), withoutProxyKey(said, claudeCodeProxyIn(env)));
  return regExpReplace(redactSecretValuesInText(sanitizeExternalTerminalText(shown)), /\s+/gu, " ").trim();
}

function proxyRefusal({ host, place, credentials }: ClaudeCodeProxy, detail: string): string {
  const name = CLAUDE_CREDENTIALS.find((each) => credentials[each] !== undefined)!;
  return `Claude Code uses your proxy at ${host}, and the sign-in there failed (${detail.slice(0, 300)}). Check ${name} in ${place}, or the accounts of the proxy.`;
}
