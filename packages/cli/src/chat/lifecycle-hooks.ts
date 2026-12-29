import { spawnForProject as spawn } from "../own-programs.js";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  isSensitiveSecretFieldName,
  redactSecretsInText,
  type JsonObject,
  type Message,
  type RuntimeMiddleware
} from "@omega/core";
import { startCache } from "../compile-cache-folder.js"; import { markAsHook } from "../connect/hook-word.js"; import { environmentSecretValues } from "../connect/known-secret-values.js";
import { ownField, regExpExec, regExpReplace, regExpTest, splitLiteral } from "../own-fields.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import { loadManagedSettings } from "./managed-settings.js"; import { stringifyJsonLine } from "./terminal-text-sanitizer.js";

/** Protocol version for structured lifecycle hook audit records. */
export const LIFECYCLE_HOOKS_PROTOCOL = "omega-lifecycle-hooks/v1";

/** Supported declarative lifecycle hook events in `.omega/hooks.json`. */
export const LIFECYCLE_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "FileChanged",
  "Stop",
  "Notification",
  "WorktreeCreate"
] as const;
export type LifecycleHookEvent = (typeof LIFECYCLE_HOOK_EVENTS)[number];

const VALID_EVENTS = new Set<string>(LIFECYCLE_HOOK_EVENTS);

export const DEFAULT_HOOK_TIMEOUT_MS = 5_000;
export const MAX_HOOK_TIMEOUT_MS = 30_000;
export const MAX_HOOKS_TOTAL = 64;
export const MAX_HOOKS_PER_EVENT = 32;
export const MAX_HOOK_MATCHER_PATTERNS = 32;
export const MAX_HOOK_REGEX_CHARS = 256;
export const MAX_HOOK_COMMAND_CHARS = 4_096;
export const MAX_HOOKS_CONFIG_BYTES = 256 * 1024;
const MAX_STDOUT_BYTES = 128 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_SCRUB_DEPTH = 12;
const DEFAULT_MAX_STOP_VETOES = 2;

const STOP_VETO_COUNT_KEY = "omega.lifecycle-hooks.stop-veto-count";
const STOP_VETO_REASON_KEY = "omega.lifecycle-hooks.stop-veto-reason";
const USER_PROMPT_SUBMIT_KEY = "omega.lifecycle-hooks.user-prompt-submit";

const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_ROOT_META_KEYS = new Set(["hooks", "version", "$schema"]);
const ALLOWED_RULE_KEYS = new Set(["name", "matcher", "type", "command", "args", "timeoutMs", "timeout", "enabled", "hooks"]);
const ALLOWED_FLAT_RULE_KEYS = new Set(["event", "name", "matcher", "type", "command", "args", "timeoutMs", "timeout", "enabled", "hooks"]);
const ALLOWED_INNER_HOOK_KEYS = new Set(["name", "type", "command", "args", "timeoutMs", "timeout", "enabled"]);
const REGEX_LITERAL_PATTERN = /^\/(.+)\/([imsu]*)$/u;
const REGEX_FLAG_CHAR_PATTERN = /^[imsu]*$/u;
const GLOB_ESCAPE_PATTERN = /[.+^${}()|[\]\\]/gu;
const WHITESPACE_COLLAPSE_PATTERN = /\s+/gu;

/** Safe baseline environment variables forwarded to hook subprocesses. */
export const HOOK_ENV_ALLOWLIST: readonly string[] = Object.freeze([
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "TERM",
  "SHELL",
  "USER",
  "PWD"
]);

const WINDOWS_EXTRA_ENV_ALLOWLIST: readonly string[] = Object.freeze([
  "SystemRoot",
  "COMSPEC",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "PATHEXT"
]);

export type LifecycleHookSkipReason =
  | "untrusted_workspace"
  | "not_configured"
  | "symlink_escape"
  | "invalid_config"
  | "managed_policy_disabled";

export interface ParsedLifecycleHook {
  readonly event: LifecycleHookEvent;
  readonly name?: string;
  readonly matchers: readonly string[];
  readonly command: string | readonly string[];
  readonly args?: readonly string[];
  readonly timeoutMs: number;
  readonly enabled: boolean; /** From the managed settings, not from the workspace's file. */ readonly managed?: true;
}

export type ParseLifecycleHooksConfigResult =
  | {
      readonly ok: true;
      readonly hooksByEvent: ReadonlyMap<LifecycleHookEvent, readonly ParsedLifecycleHook[]>;
      readonly totalHooks: number;
    }
  | {
      readonly ok: false;
      readonly errors: readonly string[];
      /**
       * Present only when every error is scoped to individual entries (unsupported event or key,
       * bad field, bad matcher): the hooks from the entries that validated cleanly. The runtime
       * loads these so one bad entry never disables a valid guard; absent for whole-file errors.
       */
      readonly hooksByEvent?: ReadonlyMap<LifecycleHookEvent, readonly ParsedLifecycleHook[]>;
      readonly totalHooks?: number;
    };

export interface LoadWorkspaceHooksResult {
  readonly ok: boolean;
  readonly trusted: boolean;
  readonly skipped?: LifecycleHookSkipReason;
  readonly configPath: string;
  readonly hooksByEvent?: ReadonlyMap<LifecycleHookEvent, readonly ParsedLifecycleHook[]>;
  readonly totalHooks: number;
  readonly errors?: readonly string[];
  /** True when some entries were invalid and skipped while the valid ones in `hooksByEvent` still load. */
  readonly partial?: boolean;
  /** What the project's file brings, and what of it waits for the person's yes: that is not in `hooksByEvent`. Absent where the caller says that all of it counts. */
  readonly review?: FolderReview;
  /** The settings of the company, where they name hooks. In a folder that is not trusted `hooksByEvent` holds only these. */
  readonly company?: CompanyHooksFile;
}

/** Where the company's hooks stand, and the entries of them that Omega does not know: those are left out, and the others run. */
export interface CompanyHooksFile {
  readonly file: string;
  readonly errors?: readonly string[];
  /** So many of its hooks run. */
  readonly count: number;
}

export interface LifecycleHookExecutionOutcome {
  readonly event: LifecycleHookEvent;
  readonly matched: boolean;
  readonly outcome: "allowed" | "blocked" | "error" | "timeout";
  readonly exitCode?: number;
  readonly timedOut: boolean;
  readonly elapsedMs: number;
  readonly decision?: "allow" | "block" | "deny";
  readonly reason?: string;
  readonly message?: string;
  /** Context returned by a SessionStart/UserPromptSubmit hook and injected into the request. */
  readonly context?: string;
  readonly updatedInput?: Readonly<Record<string, unknown>>;
  readonly stderr?: string;
  readonly error?: string;
}

export interface LifecycleHookAuditRecord {
  readonly protocol: typeof LIFECYCLE_HOOKS_PROTOCOL;
  readonly event: LifecycleHookEvent;
  readonly trusted: boolean;
  readonly skipped?: LifecycleHookSkipReason;
  readonly hooksEvaluated: number;
  readonly hooksExecuted: number;
  readonly blocked: boolean;
  readonly blockReason?: string;
  readonly errors?: readonly string[];
  /** Present when the company's settings hold hooks that Omega does not know. */
  readonly company?: CompanyHooksFile;
  /** A hook that has not looked at this step ({@link isNotRun}): the step went on without it. Of several, one of the company's. */
  readonly didNotRun?: { readonly command: string; readonly why: string; readonly of: "company" | "project"; readonly onlyFirstLine?: true };
  /** Present when something of the project waits for the person's yes, or a guard that they know is missing. */
  readonly review?: FolderReview;
  /** The last matching hook outcome, retained for the live `/hooks` receipt. */
  readonly lastOutcome?: Pick<LifecycleHookExecutionOutcome, "event" | "outcome" | "elapsedMs" | "decision" | "reason"> & { readonly matcher?: string };
}

/** Gets every audit record, and one line for each hook that failed in that run. */
export type LifecycleHookAuditObserver = (audit: LifecycleHookAuditRecord, failures: readonly string[]) => void;

const latestLifecycleHookAudits = new Map<string, LifecycleHookAuditRecord>();

function emitLifecycleHookAudit(
  workspaceRoot: string,
  audit: LifecycleHookAuditRecord,
  onAudit?: LifecycleHookAuditObserver,
  failures: readonly string[] = []
): void {
  const key = canonicalWorkspaceRoot(workspaceRoot);
  const previous = latestLifecycleHookAudits.get(key);
  latestLifecycleHookAudits.set(key, audit.lastOutcome === undefined && previous?.lastOutcome !== undefined
    ? { ...audit, lastOutcome: previous.lastOutcome }
    : audit);
  onAudit?.(audit, failures);
}

/** Return the most recent lifecycle-hook audit for a workspace in this chat process. */
export function latestLifecycleHookAudit(workspaceRoot: string): LifecycleHookAuditRecord | undefined {
  return latestLifecycleHookAudits.get(canonicalWorkspaceRoot(workspaceRoot));
}

function lastOutcomeField(
  lastOutcome: LifecycleHookAuditRecord["lastOutcome"] | undefined
): { readonly lastOutcome?: NonNullable<LifecycleHookAuditRecord["lastOutcome"]> } {
  return lastOutcome !== undefined ? { lastOutcome } : {};
}

function hookAuditOutcome(
  outcome: LifecycleHookExecutionOutcome | undefined,
  matcher?: string
): LifecycleHookAuditRecord["lastOutcome"] | undefined {
  return outcome === undefined
    ? undefined
    : {
        event: outcome.event,
        outcome: outcome.outcome,
        elapsedMs: outcome.elapsedMs,
        ...(outcome.decision !== undefined ? { decision: outcome.decision } : {}),
        ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
        ...(matcher !== undefined ? { matcher } : {})
      };
}

export interface RunLifecycleHooksResult {
  readonly event: LifecycleHookEvent;
  readonly trusted: boolean;
  readonly skipped?: LifecycleHookSkipReason;
  readonly blocked: boolean;
  readonly blockReason?: string;
  readonly message?: string;
  readonly context?: string;
  readonly updatedInput?: Readonly<Record<string, unknown>>;
  readonly outcomes: readonly LifecycleHookExecutionOutcome[];
  readonly audit: LifecycleHookAuditRecord;
}

export interface RunWorkspaceLifecycleHooksInput {
  readonly workspaceRoot: string;
  readonly event: LifecycleHookEvent;
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Optional pre-resolved folder trust predicate answer (from `directoryTrustAllowsRelaxations`).
   * When omitted, this module evaluates `directoryTrustAllowsRelaxations({ workspaceRoot, env })`.
   * Only `true` permits loading or executing workspace hooks.
   */
  readonly trusted?: boolean;
  readonly toolName?: string;
  readonly toolInput?: unknown;
  readonly toolResult?: unknown;
  readonly reason?: string;
  readonly message?: string;
  /** Runtime identity copied into the hook payload for Claude Code-compatible scripts. */
  readonly sessionId?: string;
  readonly turn?: number;
  readonly agentId?: string;
  /** User prompt text for SessionStart/UserPromptSubmit hooks. */
  readonly prompt?: unknown;
  /** Changed path for FileChanged hooks. */
  readonly filePath?: string;
  /** Override the hook process cwd for events that describe another workspace, such as WorktreeCreate. */
  readonly hookCwd?: string;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
  readonly worktreeCreated?: boolean;
  readonly now?: () => Date;
  readonly onAudit?: LifecycleHookAuditObserver;
}

export interface ChatLifecycleHooksMiddlewareOptions {
  readonly workspaceRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly trusted?: boolean;
  readonly excludedAgentIds?: ReadonlySet<string>;
  readonly maxStopVetoes?: number;
  readonly onAudit?: LifecycleHookAuditObserver;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ownKeyValue(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function hasForbiddenKeys(record: Record<string, unknown>): boolean {
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) return true;
  }
  return false;
}

function canonicalWorkspaceRoot(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isPathInsideRoot(canonicalRoot: string, candidateAbs: string): boolean {
  if (candidateAbs === canonicalRoot) {
    return true;
  }
  const prefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`;
  if (!candidateAbs.startsWith(prefix)) {
    return false;
  }
  const rel = path.relative(canonicalRoot, candidateAbs);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveDeepestRealpath(absPath: string): string {
  const missing: string[] = [];
  let cursor = path.resolve(absPath);
  for (;;) {
    try {
      const real = realpathSync(cursor);
      return missing.length === 0 ? real : path.resolve(real, ...missing.reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return path.resolve(absPath);
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function symlinkEscapesRoot(canonicalRoot: string, targetAbs: string): boolean {
  try {
    const resolved = realpathSync(targetAbs);
    return !isPathInsideRoot(canonicalRoot, resolved);
  } catch {
    try {
      const rawLink = readlinkSync(targetAbs);
      const resolved = resolveDeepestRealpath(path.resolve(path.dirname(targetAbs), rawLink));
      return !isPathInsideRoot(canonicalRoot, resolved);
    } catch {
      return true;
    }
  }
}

function compileMatcher(pattern: string): { readonly ok: true; readonly test: (value: string) => boolean } | { readonly ok: false; readonly error: string } {
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.includes("\u0000")) {
    return { ok: false, error: "Matcher pattern must be a non-empty string." };
  }
  if (pattern === "*") {
    return { ok: true, test: () => true };
  }
  if (pattern.startsWith("/") && pattern.lastIndexOf("/") > 0) {
    const match = regExpExec(REGEX_LITERAL_PATTERN, pattern);
    if (match === null) {
      return { ok: false, error: `Invalid regex matcher syntax: ${pattern}` };
    }
    const source = match[1]!;
    const flags = match[2]!.trim();
    if (source.length > MAX_HOOK_REGEX_CHARS) {
      return { ok: false, error: `Regex matcher exceeds ${MAX_HOOK_REGEX_CHARS} characters.` };
    }
    if (!regExpTest(REGEX_FLAG_CHAR_PATTERN, flags)) {
      return { ok: false, error: `Unsupported regex matcher flags: ${flags}` };
    }
    try {
      const compiled = new RegExp(source, flags);
      return { ok: true, test: (value: string) => regExpTest(compiled, value) };
    } catch {
      return { ok: false, error: `Invalid regex matcher: ${pattern}` };
    }
  }
  if (pattern.includes("*") || pattern.includes("?")) {
    if (pattern.length > MAX_HOOK_REGEX_CHARS) {
      return { ok: false, error: `Glob matcher exceeds ${MAX_HOOK_REGEX_CHARS} characters.` };
    }
    const escaped = regExpReplace(pattern, GLOB_ESCAPE_PATTERN, "\\$&");
    const regexSource = `^${regExpReplace(regExpReplace(escaped, /\*/gu, ".*"), /\?/gu, ".")}$`;
    const compiled = new RegExp(regexSource, "u");
    return { ok: true, test: (value: string) => regExpTest(compiled, value) };
  }
  return { ok: true, test: (value: string) => value === pattern };
}

/** Check whether a value matches any of a hook's matcher patterns. */
export function matchesHookPattern(matchers: readonly string[], target: string): boolean {
  for (const pattern of matchers) {
    const compiled = compileMatcher(pattern);
    if (compiled.ok && compiled.test(target)) {
      return true;
    }
  }
  return false;
}

function parseMatchers(raw: unknown, label: string, errors: string[]): readonly string[] | undefined {
  if (raw === undefined) {
    return ["*"];
  }
  const list = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : undefined;
  if (list === undefined || list.length === 0) {
    errors.push(`${label}.matcher must be a non-empty string or array of strings.`);
    return undefined;
  }
  if (list.length > MAX_HOOK_MATCHER_PATTERNS) {
    errors.push(`${label}.matcher exceeds maximum of ${MAX_HOOK_MATCHER_PATTERNS} patterns.`);
    return undefined;
  }
  const patterns: string[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (typeof item !== "string" || item.trim().length === 0) {
      errors.push(`${label}.matcher[${index}] must be a non-empty string.`);
      return undefined;
    }
    const compiled = compileMatcher(item);
    if (!compiled.ok) {
      errors.push(`${label}.matcher[${index}]: ${compiled.error}`);
      return undefined;
    }
    patterns.push(item);
  }
  return patterns;
}

function parseTimeoutMs(record: Record<string, unknown>, label: string, errors: string[]): number | undefined {
  const rawTimeoutMs = ownKeyValue(record, "timeoutMs");
  const rawTimeout = ownKeyValue(record, "timeout");
  if (rawTimeoutMs !== undefined && rawTimeout !== undefined) {
    errors.push(`${label} must specify only one of timeoutMs or timeout.`);
    return undefined;
  }
  const raw = rawTimeoutMs !== undefined ? rawTimeoutMs : rawTimeout;
  if (raw === undefined) {
    return DEFAULT_HOOK_TIMEOUT_MS;
  }
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0 || raw > MAX_HOOK_TIMEOUT_MS) {
    errors.push(`${label}.timeoutMs must be a finite number between 1 and ${MAX_HOOK_TIMEOUT_MS}.`);
    return undefined;
  }
  return Math.trunc(raw);
}

function parseCommandSpec(
  record: Record<string, unknown>,
  label: string,
  errors: string[]
): { readonly command: string | readonly string[]; readonly args?: readonly string[] } | undefined {
  const rawType = ownKeyValue(record, "type");
  if (rawType !== undefined && rawType !== "command") {
    errors.push(`${label}.type must be "command" when provided.`);
    return undefined;
  }
  const rawCommand = ownKeyValue(record, "command");
  const rawArgs = ownKeyValue(record, "args");
  if (typeof rawCommand === "string") {
    if (rawCommand.trim().length === 0 || rawCommand.includes("\u0000") || rawCommand.length > MAX_HOOK_COMMAND_CHARS) {
      errors.push(`${label}.command must be a non-empty string up to ${MAX_HOOK_COMMAND_CHARS} chars without NUL bytes.`);
      return undefined;
    }
    if (rawArgs !== undefined) {
      if (!Array.isArray(rawArgs) || rawArgs.some((item) => typeof item !== "string" || item.includes("\u0000"))) {
        errors.push(`${label}.args must be an array of strings without NUL bytes.`);
        return undefined;
      }
      return { command: rawCommand, args: [...(rawArgs as string[])] };
    }
    return { command: rawCommand };
  }
  if (Array.isArray(rawCommand)) {
    if (rawArgs !== undefined) {
      errors.push(`${label}.args cannot be combined with an array command.`);
      return undefined;
    }
    if (
      rawCommand.length === 0 ||
      rawCommand.some((item) => typeof item !== "string" || item.includes("\u0000")) ||
      (rawCommand[0] as string).trim().length === 0
    ) {
      errors.push(`${label}.command array must be a non-empty string argv with a non-empty executable.`);
      return undefined;
    }
    const joinedLength = (rawCommand as string[]).reduce((sum, part) => sum + part.length, 0);
    if (joinedLength > MAX_HOOK_COMMAND_CHARS) {
      errors.push(`${label}.command argv exceeds ${MAX_HOOK_COMMAND_CHARS} total characters.`);
      return undefined;
    }
    return { command: [...(rawCommand as string[])] };
  }
  errors.push(`${label}.command must be a non-empty string or string argv array.`);
  return undefined;
}

function parseRuleListForEvent(
  event: LifecycleHookEvent,
  rawList: unknown,
  label: string,
  target: ParsedLifecycleHook[],
  errors: string[],
  allowEventKey = false,
  /** For fields that nobody knows. With a list of their own only the field is left out, and not the whole entry. */
  unknownFields: string[] = errors
): void {
  if (!Array.isArray(rawList)) {
    errors.push(`${label} must be an array of hook definitions.`);
    return;
  }
  const allowedKeys = allowEventKey ? ALLOWED_FLAT_RULE_KEYS : ALLOWED_RULE_KEYS;
  for (let index = 0; index < rawList.length; index += 1) {
    const entry = rawList[index];
    const entryLabel = `${label}[${index}]`;
    // An entry (or nested hook) that produced any error is skipped as a whole: a hook whose
    // definition was not fully understood never runs, while its valid siblings still load.
    const entryErrorStart = errors.length;
    if (!isPlainRecord(entry) || hasForbiddenKeys(entry)) {
      errors.push(`${entryLabel} must be a plain object without reserved prototype keys.`);
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (!allowedKeys.has(key)) {
        unknownFields.push(`${entryLabel} contains unsupported field "${key}".`);
      }
    }
    const rawName = ownKeyValue(entry, "name");
    if (rawName !== undefined && (typeof rawName !== "string" || rawName.trim().length === 0 || rawName.length > 120)) {
      errors.push(`${entryLabel}.name must be a non-empty string up to 120 characters.`);
    }
    const name = typeof rawName === "string" ? rawName : undefined;
    const matchers = parseMatchers(ownKeyValue(entry, "matcher"), entryLabel, errors);
    const outerEnabledRaw = ownKeyValue(entry, "enabled");
    if (outerEnabledRaw !== undefined && typeof outerEnabledRaw !== "boolean") {
      errors.push(`${entryLabel}.enabled must be a boolean.`);
      continue;
    }
    const outerEnabled = outerEnabledRaw !== false;

    const nestedHooks = ownKeyValue(entry, "hooks");
    if (nestedHooks !== undefined) {
      if (ownKeyValue(entry, "command") !== undefined) {
        errors.push(`${entryLabel} cannot declare both command and nested hooks.`);
        continue;
      }
      if (!Array.isArray(nestedHooks) || nestedHooks.length === 0) {
        errors.push(`${entryLabel}.hooks must be a non-empty array.`);
        continue;
      }
      const outerValid = errors.length === entryErrorStart;
      for (let subIndex = 0; subIndex < nestedHooks.length; subIndex += 1) {
        const sub = nestedHooks[subIndex];
        const subLabel = `${entryLabel}.hooks[${subIndex}]`;
        const subErrorStart = errors.length;
        if (!isPlainRecord(sub) || hasForbiddenKeys(sub)) {
          errors.push(`${subLabel} must be a plain object without reserved prototype keys.`);
          continue;
        }
        for (const key of Object.keys(sub)) {
          if (!ALLOWED_INNER_HOOK_KEYS.has(key)) {
            unknownFields.push(`${subLabel} contains unsupported field "${key}".`);
          }
        }
        const innerNameRaw = ownKeyValue(sub, "name");
        if (innerNameRaw !== undefined && (typeof innerNameRaw !== "string" || innerNameRaw.trim().length === 0 || innerNameRaw.length > 120)) {
          errors.push(`${subLabel}.name must be a non-empty string up to 120 characters.`);
        }
        const innerName = typeof innerNameRaw === "string" ? innerNameRaw : undefined;
        const innerEnabledRaw = ownKeyValue(sub, "enabled");
        if (innerEnabledRaw !== undefined && typeof innerEnabledRaw !== "boolean") {
          errors.push(`${subLabel}.enabled must be a boolean.`);
          continue;
        }
        const cmd = parseCommandSpec(sub, subLabel, errors);
        const timeoutMs = parseTimeoutMs(sub, subLabel, errors);
        if (outerValid && errors.length === subErrorStart && matchers !== undefined && cmd !== undefined && timeoutMs !== undefined) {
          target.push({
            event,
            ...(innerName !== undefined ? { name: innerName } : name !== undefined ? { name } : {}),
            matchers,
            command: cmd.command,
            ...(cmd.args !== undefined ? { args: cmd.args } : {}),
            timeoutMs,
            enabled: outerEnabled && innerEnabledRaw !== false
          });
        }
      }
      continue;
    }

    const cmd = parseCommandSpec(entry, entryLabel, errors);
    const timeoutMs = parseTimeoutMs(entry, entryLabel, errors);
    if (errors.length === entryErrorStart && matchers !== undefined && cmd !== undefined && timeoutMs !== undefined) {
      target.push({
        event,
        ...(name !== undefined ? { name } : {}),
        matchers,
        command: cmd.command,
        ...(cmd.args !== undefined ? { args: cmd.args } : {}),
        timeoutMs,
        enabled: outerEnabled
      });
    }
  }
}

/**
 * Strictly parse and validate a `.omega/hooks.json` document using own-property reads only. `isCompanys`: the hooks of the company's settings.
 * Those may be as many as it likes, the limits hold for a project; and a field that nobody knows takes no guard away, it is left out by itself.
 */
export function parseLifecycleHooksConfig(raw: unknown, isCompanys = false): ParseLifecycleHooksConfigResult {
  if (!isPlainRecord(raw) || hasForbiddenKeys(raw)) {
    return { ok: false, errors: ["hooks.json root must be a plain JSON object."] };
  }

  const errors: string[] = [];
  const unknownFields: string[] = isCompanys ? [] : errors;
  const buckets = new Map<LifecycleHookEvent, ParsedLifecycleHook[]>();
  for (const event of LIFECYCLE_HOOK_EVENTS) {
    buckets.set(event, []);
  }

  const rootKeys = Object.keys(raw);
  const hasHooksWrapper = Object.hasOwn(raw, "hooks");
  const hasTopLevelEvent = rootKeys.some((key) => VALID_EVENTS.has(key));

  if (hasHooksWrapper && hasTopLevelEvent) {
    return { ok: false, errors: ["hooks.json cannot mix top-level event keys with a root hooks wrapper."] };
  }

  for (const key of rootKeys) {
    if (!ALLOWED_ROOT_META_KEYS.has(key) && !VALID_EVENTS.has(key)) {
      errors.push(isCompanys ? `Unsupported hook event ${JSON.stringify(key)}.` : `Unsupported top-level key "${key}" in hooks.json.`);
    }
  }

  if (hasHooksWrapper) {
    const hooksField = ownKeyValue(raw, "hooks");
    if (Array.isArray(hooksField)) {
      for (let index = 0; index < hooksField.length; index += 1) {
        const entry = hooksField[index];
        const entryLabel = `hooks[${index}]`;
        if (!isPlainRecord(entry) || hasForbiddenKeys(entry)) {
          errors.push(`${entryLabel} must be a plain object.`);
          continue;
        }
        const eventRaw = ownKeyValue(entry, "event");
        if (typeof eventRaw !== "string" || !VALID_EVENTS.has(eventRaw)) {
          errors.push(`${entryLabel}.event must be one of ${LIFECYCLE_HOOK_EVENTS.join(", ")}.`);
          continue;
        }
        parseRuleListForEvent(eventRaw as LifecycleHookEvent, [entry], entryLabel, buckets.get(eventRaw as LifecycleHookEvent)!, errors, true, unknownFields);
      }
    } else if (isPlainRecord(hooksField) && !hasForbiddenKeys(hooksField)) {
      for (const key of Object.keys(hooksField)) {
        if (!VALID_EVENTS.has(key)) {
          errors.push(`Unsupported hook event "${key}". Allowed events: ${LIFECYCLE_HOOK_EVENTS.join(", ")}.`);
          continue;
        }
        parseRuleListForEvent(
          key as LifecycleHookEvent,
          ownKeyValue(hooksField, key),
          `hooks.${key}`,
          buckets.get(key as LifecycleHookEvent)!,
          errors, false, unknownFields
        );
      }
    } else {
      errors.push("hooks field must be an object keyed by event name or an array of hook rules.");
      return { ok: false, errors };
    }
  } else {
    for (const key of rootKeys) {
      if (!VALID_EVENTS.has(key)) continue;
      parseRuleListForEvent(
        key as LifecycleHookEvent,
        ownKeyValue(raw, key),
        key,
        buckets.get(key as LifecycleHookEvent)!,
        errors, false, unknownFields
      );
    }
  }

  // Limit overflows invalidate the whole file: no partial hook set is returned for them.
  const limitErrors: string[] = [];
  let totalHooks = 0;
  for (const [event, list] of buckets) {
    if (list.length > MAX_HOOKS_PER_EVENT) {
      limitErrors.push(`${event} defines ${list.length} hooks, exceeding maximum of ${MAX_HOOKS_PER_EVENT}.`);
    }
    totalHooks += list.length;
  }
  if (totalHooks > MAX_HOOKS_TOTAL) {
    limitErrors.push(`hooks.json defines ${totalHooks} hooks, exceeding maximum of ${MAX_HOOKS_TOTAL}.`);
  }

  if (limitErrors.length > 0 && !isCompanys) {
    return { ok: false, errors: [...errors, ...limitErrors] };
  }
  const said = isCompanys ? [...errors, ...unknownFields] : errors;
  if (said.length > 0) {
    return { ok: false, errors: said, hooksByEvent: buckets, totalHooks };
  }
  return { ok: true, hooksByEvent: buckets, totalHooks };
}

/**
 * Load and validate `<workspaceRoot>/.omega/hooks.json` behind the folder trust gate and
 * symlink-escape guard.
 */
function mergeParsedHookMaps(
  first: ReadonlyMap<LifecycleHookEvent, readonly ParsedLifecycleHook[]> | undefined,
  second: ReadonlyMap<LifecycleHookEvent, readonly ParsedLifecycleHook[]> | undefined
): { readonly hooksByEvent: Map<LifecycleHookEvent, ParsedLifecycleHook[]>; readonly totalHooks: number } {
  const merged = new Map<LifecycleHookEvent, ParsedLifecycleHook[]>();
  // All of the first counts before anything of the second, over every event: that one has only the places which are left.
  let totalHooks = [...(first?.values() ?? [])].reduce((sum, list) => sum + list.length, 0);
  for (const event of LIFECYCLE_HOOK_EVENTS) {
    const before = first?.get(event) ?? [];
    const places = Math.max(0, Math.min(MAX_HOOKS_PER_EVENT - before.length, MAX_HOOKS_TOTAL - totalHooks));
    const added = (second?.get(event) ?? []).slice(0, places);
    totalHooks += added.length;
    if (before.length + added.length > 0) merged.set(event, [...before, ...added]);
  }
  return { hooksByEvent: merged, totalHooks };
}

/** The hooks that stand in the company's settings; the others are a project's. */
const companysHooks = new WeakSet<ParsedLifecycleHook>();

export function loadWorkspaceLifecycleHooks(input: {
  readonly workspaceRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly trusted?: boolean;
}): LoadWorkspaceHooksResult {
  const canonicalRoot = canonicalWorkspaceRoot(input.workspaceRoot);
  const omegaDir = path.join(canonicalRoot, ".omega");
  const configPath = path.join(omegaDir, "hooks.json");
  const env = input.env ?? process.env;

  const isTrusted = input.trusted !== undefined
    ? input.trusted === true
    : directoryTrustAllowsRelaxations({ workspaceRoot: canonicalRoot, env });

  const managed = loadManagedSettings(env);
  if (managed.settings.disableHooks === true) {
    return {
      ok: true,
      trusted: isTrusted,
      skipped: "managed_policy_disabled",
      configPath,
      totalHooks: 0
    };
  }
  const managedParsed = managed.settings.hooks !== undefined
    ? parseLifecycleHooksConfig(managed.settings.hooks, true)
    : undefined;
  // An entry of the company's that Omega does not know is named with its file, and takes nothing away from the others.
  const managedMap = managedParsed?.hooksByEvent === undefined ? undefined
    : new Map([...managedParsed.hooksByEvent].map(([event, hooks]) => [event, hooks.map((hook) => ({ ...hook, managed: true as const }))]));
  for (const hook of [...(managedMap?.values() ?? [])].flat()) companysHooks.add(hook);
  const managedTotal = managedParsed?.totalHooks ?? 0;
  const company = managedParsed === undefined ? {} : {
    company: { file: managed.sourcePath ?? configPath, count: managedTotal, ...(managedParsed.ok ? {} : { errors: managedParsed.errors }) }
  };

  if (managed.settings.allowManagedHooksOnly === true) {
    if (managedMap === undefined || managedTotal === 0) {
      return {
        ok: true,
        trusted: isTrusted,
        skipped: "not_configured",
        configPath: managed.sourcePath ?? configPath,
        totalHooks: 0,
        ...company
      };
    }
    return {
      ok: true,
      trusted: isTrusted,
      configPath: managed.sourcePath ?? configPath,
      hooksByEvent: managedMap,
      totalHooks: managedTotal,
      ...company
    };
  }

  if (!isTrusted) {
    if (managedMap !== undefined && managedTotal > 0) {
      return {
        ok: true,
        trusted: false,
        configPath: managed.sourcePath ?? configPath,
        hooksByEvent: managedMap,
        totalHooks: managedTotal,
        ...company
      };
    }
    return {
      ok: false,
      trusted: false,
      skipped: "untrusted_workspace",
      configPath,
      totalHooks: 0,
      ...company
    };
  }

  const read = readFolderHooks(canonicalRoot, omegaDir, configPath);
  const own = { ...withPluginHooks(input.trusted === true ? read : withoutWaitingHooks(read, canonicalRoot, env), env), ...company };
  if (managedMap === undefined || managedTotal === 0) return own;
  // Whatever the project's file says, and also when it cannot be read: it takes nothing away from the company's hooks.
  const { skipped, ...rest } = own;
  return {
    ...rest,
    ...(own.ok ? {} : { partial: true }), // the company's hooks run
    configPath: skipped === "not_configured" ? managed.sourcePath ?? configPath : configPath,
    ...mergeParsedHookMaps(managedMap, own.hooksByEvent)
  };
}

/** These run before something and can refuse it. A hook at the end holds nothing back in between. */
const GUARDING_EVENTS: ReadonlySet<LifecycleHookEvent> = new Set(["PreToolUse", "UserPromptSubmit"]);
/** What each hook of a project was when it was let in ({@link hookDigest}); the company's hooks have no entry. */
const letIn = new WeakMap<ParsedLifecycleHook, string>();

/** The hooks that have the person's yes; the others stay out until there is an answer about them. */
function withoutWaitingHooks(read: LoadWorkspaceHooksResult, root: string, env: NodeJS.ProcessEnv): LoadWorkspaceHooksResult {
  const hooks = [...(read.hooksByEvent?.values() ?? [])].flat();
  const things = new Map(hooks.filter(({ enabled }) => enabled).map((hook) => [hook, hookAsThing(root, hook)] as const));
  const review = reviewFolderThings({ workspaceRoot: root, kinds: ["hook"], things: [...things.values()], env });
  if (read.hooksByEvent === undefined) return { ...read, review };
  const waits = (hook: ParsedLifecycleHook): boolean => {
    const thing = things.get(hook);
    if (thing === undefined) return false; // switched off: it does not run
    letIn.set(hook, thing.digest);
    return review.waiting.some(({ id, digest }) => id === thing.id && digest === thing.digest);
  };
  const hooksByEvent = new Map([...read.hooksByEvent].map(([event, list]) => [event, list.filter((hook) => !waits(hook))]));
  return { ...read, review, hooksByEvent, totalHooks: [...hooksByEvent.values()].reduce((sum, list) => sum + list.length, 0) };
}

/** What a yes to the folder covers of its hooks, and what waits for one. Company settings that let no hook of a project run leave nothing to ask. */
export function reviewFolderHooks(input: { readonly workspaceRoot: string; readonly env?: NodeJS.ProcessEnv }): FolderReview {
  const env = input.env ?? process.env;
  const root = canonicalWorkspaceRoot(input.workspaceRoot);
  const { settings } = loadManagedSettings(env);
  if (settings.disableHooks === true || settings.allowManagedHooksOnly === true) return { things: [], waiting: [], missing: [], asks: false };
  const omegaDir = path.join(root, ".omega");
  return withoutWaitingHooks(readFolderHooks(root, omegaDir, path.join(omegaDir, "hooks.json")), root, env).review!;
}

function hookAsThing(root: string, hook: ParsedLifecycleHook): FolderThing {
  return {
    kind: "hook",
    id: `hook ${hook.event} ${digestOf([hook.command, hook.args ?? []])}`,
    digest: hookDigest(root, hook),
    name: wordsOf(hook).join(" "), // its own name could say something else than what it runs
    file: ".omega/hooks.json",
    when: hook.event,
    ...(startsUnseen(root, startedBy(hook)) ? { unseen: true as const } : {}),
    ...(GUARDING_EVENTS.has(hook.event) ? { guards: true as const } : {})
  };
}

const wordsOf = ({ command, args = [] }: ParsedLifecycleHook): readonly string[] => [...(typeof command === "string" ? [command] : command), ...args];
/** A line for a shell, or the words of a program that starts without one. */
const startedBy = (hook: ParsedLifecycleHook): string | readonly string[] => (typeof hook.command === "string" && hook.args === undefined ? hook.command : wordsOf(hook));

/** Over the entry and the files that its command starts in the project at `root`, as they are now. What those start in their turn is not covered. */
function hookDigest(root: string, hook: ParsedLifecycleHook): string {
  const { event, name = "", matchers, command, args, timeoutMs } = hook;
  const runs = filesThatRun(root, startedBy(hook));
  return digestOf([event, name, matchers, command, args ?? [], timeoutMs, ...runs]);
}

/** The hooks of the project's own `.omega/hooks.json`, for a folder that is trusted. */
function readFolderHooks(canonicalRoot: string, omegaDir: string, configPath: string): LoadWorkspaceHooksResult {
  // Guard `.omega` directory against symlink escape.
  try {
    const dirStat = lstatSync(omegaDir);
    if (dirStat.isSymbolicLink() && symlinkEscapesRoot(canonicalRoot, omegaDir)) {
      return {
        ok: false,
        trusted: true,
        skipped: "symlink_escape",
        configPath,
        totalHooks: 0,
        errors: [".omega directory is a symlink escaping workspace root."]
      };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return {
        ok: true,
        trusted: true,
        skipped: "not_configured",
        configPath,
        totalHooks: 0
      };
    }
    return {
      ok: false,
      trusted: true,
      skipped: "invalid_config",
      configPath,
      totalHooks: 0,
      errors: [error instanceof Error ? error.message : String(error)]
    };
  }

  // Guard `.omega/hooks.json` against symlink escape and oversized payloads.
  let fileStat;
  try {
    fileStat = lstatSync(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return {
        ok: true,
        trusted: true,
        skipped: "not_configured",
        configPath,
        totalHooks: 0
      };
    }
    return {
      ok: false,
      trusted: true,
      skipped: "invalid_config",
      configPath,
      totalHooks: 0,
      errors: [error instanceof Error ? error.message : String(error)]
    };
  }

  if (fileStat.isSymbolicLink()) {
    if (symlinkEscapesRoot(canonicalRoot, configPath)) {
      return {
        ok: false,
        trusted: true,
        skipped: "symlink_escape",
        configPath,
        totalHooks: 0,
        errors: [".omega/hooks.json is a symlink escaping workspace root."]
      };
    }
  }

  let resolvedPath: string;
  try {
    resolvedPath = realpathSync(configPath);
  } catch {
    return {
      ok: false,
      trusted: true,
      skipped: "symlink_escape",
      configPath,
      totalHooks: 0,
      errors: [".omega/hooks.json target cannot be resolved inside workspace root."]
    };
  }

  if (!isPathInsideRoot(canonicalRoot, resolvedPath)) {
    return {
      ok: false,
      trusted: true,
      skipped: "symlink_escape",
      configPath,
      totalHooks: 0,
      errors: [".omega/hooks.json resolves outside workspace root."]
    };
  }

  let rawText: string;
  try {
    const resolvedStat = lstatSync(resolvedPath);
    if (!resolvedStat.isFile()) {
      return {
        ok: false,
        trusted: true,
        skipped: "invalid_config",
        configPath,
        totalHooks: 0,
        errors: [".omega/hooks.json must be a regular file."]
      };
    }
    if (resolvedStat.size > MAX_HOOKS_CONFIG_BYTES) {
      return {
        ok: false,
        trusted: true,
        skipped: "invalid_config",
        configPath,
        totalHooks: 0,
        errors: [`.omega/hooks.json exceeds ${MAX_HOOKS_CONFIG_BYTES} bytes.`]
      };
    }
    rawText = readPlainTextSync(resolvedPath);
  } catch (error) {
    return {
      ok: false,
      trusted: true,
      skipped: "invalid_config",
      configPath,
      totalHooks: 0,
      errors: [error instanceof Error ? error.message : String(error)]
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = parseJsonText(rawText);
  } catch (error) {
    return {
      ok: false,
      trusted: true,
      skipped: "invalid_config",
      configPath,
      totalHooks: 0,
      errors: [`Invalid JSON in .omega/hooks.json: ${error instanceof Error ? error.message : String(error)}`]
    };
  }

  const parsed = parseLifecycleHooksConfig(parsedJson);
  if (!parsed.ok && parsed.hooksByEvent !== undefined && (parsed.totalHooks ?? 0) > 0) {
    // Skip only the invalid entries: the valid hooks (including PreToolUse guards) still run,
    // and the errors travel with every audit record so the session can warn about them.
    return {
      ok: false,
      trusted: true,
      partial: true,
      configPath,
      hooksByEvent: parsed.hooksByEvent,
      totalHooks: parsed.totalHooks ?? 0,
      errors: parsed.errors
    };
  }
  if (!parsed.ok) {
    return {
      ok: false,
      trusted: true,
      skipped: "invalid_config",
      configPath,
      totalHooks: 0,
      errors: parsed.errors
    };
  }

  return {
    ok: true,
    trusted: true,
    configPath,
    hooksByEvent: parsed.hooksByEvent,
    totalHooks: parsed.totalHooks
  };
}

/**
 * Read hook metadata for a status surface without executing hooks. Untrusted workspaces keep
 * their normal skip result, while a trusted parse supplies names and matchers for inventory.
 */
export function inspectWorkspaceLifecycleHooks(input: {
  readonly workspaceRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly trusted?: boolean;
}): LoadWorkspaceHooksResult {
  const actual = loadWorkspaceLifecycleHooks(input);
  if (actual.skipped !== "untrusted_workspace") {
    return actual;
  }
  const parsed = loadWorkspaceLifecycleHooks({ ...input, trusted: true });
  return {
    ...actual,
    totalHooks: parsed.totalHooks,
    ...(parsed.hooksByEvent !== undefined ? { hooksByEvent: parsed.hooksByEvent } : {}),
    ...(parsed.errors !== undefined ? { errors: parsed.errors } : {}),
    ...(parsed.partial !== undefined ? { partial: parsed.partial } : {})
  };
}

/**
 * Construct a strict secret-scrubbed environment for hook subprocesses.
 * Copies ONLY allowlisted safe shell/system keys plus `OMEGA_HOOK_EVENT`, `OMEGA_WORKSPACE_ROOT` and the word that shows a hook.
 */
export function buildScrubbedHookEnv(
  sourceEnv: NodeJS.ProcessEnv,
  options: { readonly event: LifecycleHookEvent; readonly workspaceRoot: string }
): Record<string, string> {
  const clean = Object.create(null) as Record<string, string>;
  const allowlist = process.platform === "win32"
    ? [...HOOK_ENV_ALLOWLIST, ...WINDOWS_EXTRA_ENV_ALLOWLIST]
    : HOOK_ENV_ALLOWLIST;
  for (const key of allowlist) {
    // Windows writes `Path` and `ComSpec`, and only its own environment object finds them under every spelling.
    const name = Object.hasOwn(sourceEnv, key) || process.platform !== "win32" ? key : Object.keys(sourceEnv).find((one) => one.toUpperCase() === key.toUpperCase()) ?? key;
    const value = Object.hasOwn(sourceEnv, name) ? sourceEnv[name] : undefined;
    if (typeof value === "string") {
      clean[key] = value;
    }
  }
  clean.OMEGA_HOOK_EVENT = options.event;
  clean.OMEGA_WORKSPACE_ROOT = canonicalWorkspaceRoot(options.workspaceRoot);
  markAsHook(clean, sourceEnv);
  return clean;
}

function collectEnvSecretValues(sourceEnv: NodeJS.ProcessEnv): readonly string[] {
  const values = new Set<string>(environmentSecretValues(sourceEnv, true));
  for (const [name, raw] of Object.entries(sourceEnv)) {
    if (typeof raw !== "string" || raw.length < 6) continue;
    if (isSensitiveSecretFieldName(name, [], { passphrase: true })) {
      values.add(raw);
      const trimmed = raw.trim();
      if (trimmed.length >= 6) values.add(trimmed);
    }
  }
  return [...values];
}

function scrubHookValue(
  value: unknown,
  secretValues: readonly string[],
  depth = 0,
  seen = new Set<object>()
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    let scrubbed = redactSecretsInText(value, { values: secretValues });
    for (const secret of secretValues) {
      if (secret.length >= 6 && scrubbed.includes(secret)) {
        scrubbed = splitLiteral(scrubbed, secret).join("[REDACTED]");
      }
    }
    return scrubbed;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value !== "object") return undefined;
  if (depth >= MAX_SCRUB_DEPTH || seen.has(value)) return "[TRUNCATED]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => scrubHookValue(item, secretValues, depth + 1, seen));
    }
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source)) {
      if (FORBIDDEN_JSON_KEYS.has(key)) continue;
      const item = source[key];
      if (isSensitiveSecretFieldName(key, [], { passphrase: true }) && typeof item === "string" && item.length > 0) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = scrubHookValue(item, secretValues, depth + 1, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeJsonObject(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (!isPlainRecord(value) || hasForbiddenKeys(value) || depth > MAX_SCRUB_DEPTH) {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) continue;
    const item = value[key];
    if (item === null || typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
      out[key] = item;
    } else if (Array.isArray(item)) {
      out[key] = sanitizeJsonArray(item, depth + 1);
    } else if (isPlainRecord(item)) {
      const nested = sanitizeJsonObject(item, depth + 1);
      if (nested !== undefined) out[key] = nested;
    }
  }
  return out;
}

function sanitizeJsonArray(items: readonly unknown[], depth: number): unknown[] {
  if (depth > MAX_SCRUB_DEPTH) return [];
  const out: unknown[] = [];
  for (const item of items) {
    if (item === null || typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
      out.push(item);
    } else if (Array.isArray(item)) {
      out.push(sanitizeJsonArray(item, depth + 1));
    } else if (isPlainRecord(item)) {
      const nested = sanitizeJsonObject(item, depth + 1);
      if (nested !== undefined) out.push(nested);
    }
  }
  return out;
}

interface ParsedHookStdoutDecision {
  readonly decision?: "allow" | "block" | "deny";
  readonly reason?: string;
  readonly message?: string;
  readonly context?: string;
  readonly updatedInput?: Record<string, unknown>;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = ownKeyValue(record, key);
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

const MAX_HOOK_CONTEXT_CHARS = 32_000;

function hookStringField(value: unknown, maxChars = MAX_HOOK_CONTEXT_CHARS): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 1)}…`;
}

function parseHookStdoutDecision(stdout: string, event: LifecycleHookEvent): ParsedHookStdoutDecision | undefined {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    const context = event === "SessionStart" || event === "UserPromptSubmit" ? hookStringField(trimmed) : undefined;
    return context === undefined ? undefined : { context };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isPlainRecord(parsed) || hasForbiddenKeys(parsed)) {
    return undefined;
  }
  const hookSpecificOutput = ownKeyValue(parsed, "hookSpecificOutput");
  const hookOutput = isPlainRecord(hookSpecificOutput) && !hasForbiddenKeys(hookSpecificOutput)
    ? hookSpecificOutput
    : undefined;
  const decisionRaw = ownKeyValue(parsed, "decision");
  const permissionDecision = hookOutput === undefined ? undefined : ownKeyValue(hookOutput, "permissionDecision");
  const decisionValue = decisionRaw ?? permissionDecision;
  const decision = decisionValue === "allow" || decisionValue === "block" || decisionValue === "deny"
    ? decisionValue
    : decisionValue === "ask"
      ? "block"
      : undefined;
  const reason = stringField(parsed, "reason")
    ?? (hookOutput === undefined ? undefined : stringField(hookOutput, "permissionDecisionReason"));
  const message = hookStringField(ownKeyValue(parsed, "message"));
  const updatedRaw = event === "PreToolUse"
    ? ownKeyValue(parsed, "updatedInput") ?? (hookOutput === undefined ? undefined : ownKeyValue(hookOutput, "updatedInput"))
    : undefined;
  const context = event === "SessionStart" || event === "UserPromptSubmit"
    ? hookStringField(ownKeyValue(parsed, "context")) ?? (hookOutput === undefined ? undefined : hookStringField(ownKeyValue(hookOutput, "additionalContext")))
    : undefined;
  const updatedInput = updatedRaw !== undefined ? sanitizeJsonObject(updatedRaw) : undefined;
  return {
    ...(decision !== undefined ? { decision } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(context !== undefined ? { context } : {}),
    ...(updatedInput !== undefined ? { updatedInput } : {})
  };
}

function executeHookProcess(
  hook: ParsedLifecycleHook,
  payloadJson: string,
  options: { readonly cwd: string; readonly env: Record<string, string> }
): Promise<LifecycleHookExecutionOutcome> {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const detached = process.platform !== "win32";

    let file: string;
    let argv: string[];
    let asWritten = {};
    if (Array.isArray(hook.command)) {
      file = hook.command[0]!;
      argv = hook.command.slice(1);
    } else if (hook.args !== undefined) {
      file = hook.command as string;
      argv = [...hook.args];
    } else {
      if (isNoPlaceForLine(options.cwd)) {
        const error = `on Windows a line cannot run in a folder on a network path (${options.cwd}). Write the hook as a list that starts a program, such as ["node", "check.js"]`;
        resolve({ event: hook.event, matched: true, outcome: "error", timedOut: false, elapsedMs: 0, error });
        return;
      }
      const line = hook.command as string;
      ({ file, args: argv, ...asWritten } = asLine(process.platform === "win32" ? inOneLineForCmd(line).line : line, options.env, options.cwd));
    }

    let child; let ended: ((couldWrite: boolean) => void) | undefined;
    try {
      child = spawn(file, argv, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["pipe", "pipe", "pipe"],
        detached,
        shell: false,
        ...asWritten
      }); ended = startCache()?.started(); // a hook runs without a sandbox
    } catch (error) {
      resolve({
        event: hook.event,
        matched: true,
        outcome: "error",
        timedOut: false,
        elapsedMs: Math.round(performance.now() - startedAt),
        error: error instanceof Error ? error.message : String(error)
      });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    let settled = false;

    const killGroup = (): void => {
      try {
        if (detached && child.pid !== undefined) {
          process.kill(-child.pid, "SIGKILL");
        } else {
          endWithAllItStarted(child.pid);
          child.kill("SIGKILL");
        }
      } catch {
        // Process group already exited.
      }
    };

    const finish = (result: LifecycleHookExecutionOutcome): void => {
      if (settled) return;
      settled = true; ended?.(true);
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      killGroup();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
      finish({
        event: hook.event,
        matched: true,
        outcome: "timeout",
        timedOut: true,
        elapsedMs: Math.round(performance.now() - startedAt),
        ...(stderrText.length > 0 ? { stderr: stderrText } : {}),
        error: `Hook timed out after ${hook.timeoutMs}ms.`
      });
    }, hook.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_STDOUT_BYTES) return;
      const room = MAX_STDOUT_BYTES - stdoutBytes;
      const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
      stdoutBytes += slice.length;
      stdoutChunks.push(slice);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const room = MAX_STDERR_BYTES - stderrBytes;
      const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
      stderrBytes += slice.length;
      stderrChunks.push(slice);
    });

    child.stdin.on("error", () => {
      // Child may exit before consuming stdin.
    });

    child.on("error", (error) => {
      finish({
        event: hook.event,
        matched: true,
        outcome: "error",
        timedOut: false,
        elapsedMs: Math.round(performance.now() - startedAt),
        error: error.message
      });
    });

    child.on("close", (code) => {
      const elapsedMs = Math.round(performance.now() - startedAt);
      const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
      const parsedDecision = parseHookStdoutDecision(stdoutText, hook.event);

      if (code === 0) {
        if (parsedDecision?.decision === "block" || parsedDecision?.decision === "deny") {
          const reason = parsedDecision.reason
            ?? parsedDecision.message
            ?? (stderrText.length > 0 ? stderrText : `Blocked by ${hook.event} hook.`);
          finish({
            event: hook.event,
            matched: true,
            outcome: "blocked",
            exitCode: 0,
            timedOut: false,
            elapsedMs,
            decision: parsedDecision.decision,
            reason,
            ...(parsedDecision.message !== undefined ? { message: parsedDecision.message } : {}),
            ...(parsedDecision.context !== undefined ? { context: parsedDecision.context } : {}),
            ...(stderrText.length > 0 ? { stderr: stderrText } : {})
          });
          return;
        }
        finish({
          event: hook.event,
          matched: true,
          outcome: "allowed",
          exitCode: 0,
          timedOut: false,
          elapsedMs,
          decision: "allow",
          ...(parsedDecision?.reason !== undefined ? { reason: parsedDecision.reason } : {}),
          ...(parsedDecision?.message !== undefined ? { message: parsedDecision.message } : {}),
          ...(parsedDecision?.context !== undefined ? { context: parsedDecision.context } : {}),
          ...(parsedDecision?.updatedInput !== undefined ? { updatedInput: parsedDecision.updatedInput } : {}),
          ...(stderrText.length > 0 ? { stderr: stderrText } : {})
        });
        return;
      }

      if (code === 2) {
        const blockMessage = stderrText.length > 0
          ? stderrText
          : parsedDecision?.reason
            ?? parsedDecision?.message
            ?? (stdoutText.trim().length > 0 ? stdoutText.trim() : `Blocked by ${hook.event} hook (exit code 2).`);
        finish({
          event: hook.event,
          matched: true,
          outcome: "blocked",
          exitCode: 2,
          timedOut: false,
          elapsedMs,
          decision: "block",
          reason: blockMessage,
          ...(stderrText.length > 0 ? { stderr: stderrText } : {})
        });
        return;
      }

      // cmd says 1 for a program that is not there; its own scripts say 9009, and that no program says by accident.
      const isMissing = code === 1 && process.platform === "win32" && typeof hook.command === "string" && hook.args === undefined && hasNoProgram(hook.command, options);
      finish({
        event: hook.event,
        matched: true,
        outcome: "error",
        ...(code !== null ? { exitCode: isMissing ? 9009 : code } : {}),
        timedOut: false,
        elapsedMs,
        ...(stderrText.length > 0 ? { stderr: stderrText } : {}),
        error: stderrText.length > 0 ? stderrText : `Hook exited with code ${code ?? "signal"}.`
      });
    });

    try {
      child.stdin.write(`${payloadJson}\n`);
      child.stdin.end();
    } catch {
      // Child closed stdin early.
    }
  });
}

function matcherTargetForEvent(input: RunWorkspaceLifecycleHooksInput): string {
  switch (input.event) {
    case "SessionStart":
      return input.reason ?? "startup";
    case "UserPromptSubmit":
      return input.reason ?? "prompt";
    case "PreToolUse":
    case "PostToolUse":
    case "PostToolUseFailure":
      return input.toolName ?? "";
    case "FileChanged":
      return input.filePath ?? input.toolName ?? "";
    case "Stop":
      return input.reason ?? "stop";
    case "Notification":
      return input.reason ?? input.message ?? "notification";
    case "WorktreeCreate":
      return input.worktreeBranch ?? input.worktreePath ?? "worktree-create";
  }
}

/**
 * Evaluate and execute matching workspace `.omega/hooks.json` lifecycle hooks for one event.
 * Enforces the folder trust gate, symlink confinement, secret-scrubbed env/stdin, bounded
 * timeouts, and exit-code / JSON decision semantics.
 */
export async function runWorkspaceLifecycleHooks(
  input: RunWorkspaceLifecycleHooksInput
): Promise<RunLifecycleHooksResult> {
  const sourceEnv = input.env ?? process.env;
  const loaded = loadWorkspaceLifecycleHooks({
    workspaceRoot: input.workspaceRoot,
    env: sourceEnv,
    ...(input.trusted !== undefined ? { trusted: input.trusted } : {})
  });

  const { trusted } = loaded;
  const companyErrors = {
    ...(loaded.company?.errors !== undefined ? { company: loaded.company } : {}),
    ...(loaded.review !== undefined && loaded.review.waiting.length + loaded.review.missing.length > 0 ? { review: loaded.review } : {})
  };
  // Nothing of a folder that is not trusted runs. The company's hooks do, there as well.
  if (!trusted && loaded.hooksByEvent === undefined) {
    const audit: LifecycleHookAuditRecord = {
      protocol: LIFECYCLE_HOOKS_PROTOCOL,
      event: input.event,
      trusted: false,
      skipped: "untrusted_workspace",
      hooksEvaluated: 0,
      hooksExecuted: 0,
      blocked: false,
      ...companyErrors
    };
    emitLifecycleHookAudit(input.workspaceRoot, audit, input.onAudit);
    return {
      event: input.event,
      trusted: false,
      skipped: "untrusted_workspace",
      blocked: false,
      outcomes: [],
      audit
    };
  }

  if (loaded.skipped !== undefined || loaded.hooksByEvent === undefined) {
    const skip = loaded.skipped ?? "not_configured";
    const audit: LifecycleHookAuditRecord = {
      protocol: LIFECYCLE_HOOKS_PROTOCOL,
      event: input.event,
      trusted,
      skipped: skip,
      hooksEvaluated: 0,
      hooksExecuted: 0,
      blocked: false,
      ...(loaded.errors !== undefined ? { errors: loaded.errors } : {}),
      ...companyErrors
    };
    emitLifecycleHookAudit(input.workspaceRoot, audit, input.onAudit);
    return {
      event: input.event,
      trusted,
      skipped: skip,
      blocked: false,
      outcomes: [],
      audit
    };
  }

  const auditConfigErrors = { ...(loaded.errors !== undefined ? { errors: loaded.errors } : {}), ...companyErrors };
  const eventHooks = loaded.hooksByEvent.get(input.event) ?? [];
  const target = matcherTargetForEvent(input);
  const matching = eventHooks.filter((hook) => hook.enabled && matchesHookPattern(hook.matchers, target));

  if (matching.length === 0) {
    const audit: LifecycleHookAuditRecord = {
      protocol: LIFECYCLE_HOOKS_PROTOCOL,
      event: input.event,
      trusted,
      hooksEvaluated: eventHooks.length,
      hooksExecuted: 0,
      blocked: false,
      ...auditConfigErrors
    };
    emitLifecycleHookAudit(input.workspaceRoot, audit, input.onAudit);
    return {
      event: input.event,
      trusted,
      blocked: false,
      outcomes: [],
      audit
    };
  }

  const canonicalRoot = canonicalWorkspaceRoot(input.workspaceRoot);
  const hookRoot = canonicalWorkspaceRoot(input.hookCwd ?? canonicalRoot);
  const scrubbedEnv = buildScrubbedHookEnv(sourceEnv, { event: input.event, workspaceRoot: hookRoot });
  // The name that other tools have for the same folder, so that a hook brought along finds its script. Not where nobody trusts the folder: a company's
  // hook would start a script of the project by it.
  if (trusted) scrubbedEnv.CLAUDE_PROJECT_DIR = hookRoot;
  const secretValues = collectEnvSecretValues(sourceEnv);
  const now = input.now ?? (() => new Date());

  let currentToolInput: unknown = input.toolInput;
  let updatedInput: Readonly<Record<string, unknown>> | undefined;
  let lastMessage: string | undefined;
  let lastContext: string | undefined;
  const outcomes: LifecycleHookExecutionOutcome[] = [];
  const failures: string[] = [];
  const sessionId = ownField(input, "sessionId") ?? "unknown";
  const turn = Number.isFinite(input.turn) ? Math.max(0, Math.trunc(input.turn!)) : 0;
  const agentId = ownField(input, "agentId") ?? "main";

  let isChangedByProject = false;
  let didNotRun: Pick<LifecycleHookAuditRecord, "didNotRun"> = {};
  /** Where a hook of the project has changed the step, the company's hooks see it once more, as it will run. */
  function* inOrder(): Generator<ParsedLifecycleHook> {
    yield* matching;
    if (isChangedByProject) yield* matching.filter((hook) => companysHooks.has(hook));
  }
  for (const hook of inOrder()) {
    const scrubbedToolInput = currentToolInput === undefined ? undefined : scrubHookValue(currentToolInput, secretValues);
    const scrubbedToolResult = input.toolResult === undefined ? undefined : scrubHookValue(input.toolResult, secretValues);
    const payload: Record<string, unknown> = {
      // Keep Omega's original names and emit the Claude Code-compatible aliases together.
      event: input.event,
      hookEventName: input.event,
      hook_event_name: input.event,
      workspaceRoot: canonicalRoot,
      cwd: canonicalRoot,
      workspace_root: canonicalRoot,
      sessionId,
      session_id: sessionId,
      turn,
      agentId,
      agent_id: agentId,
      ...(input.toolName !== undefined ? { toolName: input.toolName, tool_name: input.toolName } : {}),
      ...(scrubbedToolInput !== undefined ? { toolInput: scrubbedToolInput, tool_input: scrubbedToolInput } : {}),
      ...(scrubbedToolResult !== undefined ? { toolResult: scrubbedToolResult, tool_result: scrubbedToolResult } : {}),
      ...(input.reason !== undefined ? { reason: scrubHookValue(input.reason, secretValues) } : {}),
      ...(input.message !== undefined ? { message: scrubHookValue(input.message, secretValues) } : {}),
      ...(input.prompt !== undefined ? { prompt: scrubHookValue(input.prompt, secretValues) } : {}),
      ...(input.filePath !== undefined ? { path: scrubHookValue(input.filePath, secretValues) } : {}),
      ...(input.worktreePath !== undefined ? { worktreePath: canonicalRoot === input.worktreePath ? canonicalRoot : canonicalWorkspaceRoot(input.worktreePath) } : {}),
      ...(input.worktreeBranch !== undefined ? { worktreeBranch: input.worktreeBranch } : {}),
      ...(input.worktreeCreated !== undefined ? { worktreeCreated: input.worktreeCreated } : {}),
      timestamp: now().toISOString()
    };

    // A hook before this one, or another program, can have changed the file that this one runs; and a new work tree can hold another one.
    const known = letIn.get(hook);
    if (known !== undefined && input.trusted !== true && hookDigest(hookRoot, hook) !== known) {
      if (!GUARDING_EVENTS.has(input.event)) continue;
      return changedWhileItRan(input, eventHooks.length, outcomes, auditConfigErrors);
    }
    const outcome = await executeHookProcess(hook, stringifyJsonLine(payload), trusted
      ? { cwd: hookRoot, env: scrubbedEnv }
      // The company's hook, in a folder that is not trusted: a name or a relative path in it never means a file of that folder.
      : {
          cwd: path.dirname(loaded.company?.file ?? loaded.configPath),
          env: { ...scrubbedEnv, PATH: pathOutside([canonicalRoot, hookRoot], scrubbedEnv.PATH ?? "", scrubbedEnv.HOME ?? scrubbedEnv.USERPROFILE) }
        });
    outcomes.push(outcome);
    const of = companysHooks.has(hook) ? "company" : "project";
    const ranOnlyFirstLine = process.platform === "win32" && typeof hook.command === "string" && hook.args === undefined && !inOneLineForCmd(hook.command).whole;
    if ((isNotRun(outcome) || ranOnlyFirstLine) && (of === "company" || didNotRun.didNotRun?.of !== "company")) {
      const inOneLine = (text: string): string => text.replace(/[\s\u0000-\u001f\u007f-\u009f]+/gu, " ").trim().slice(0, 240);
      didNotRun = { didNotRun: { of, command: inOneLine([hook.command, hook.args ?? []].flat(2).join(" ")), why: inOneLine(outcome.error ?? "it took too long"), ...(isNotRun(outcome) ? {} : { onlyFirstLine: true }) } };
    } else if (outcome.outcome === "error" || outcome.outcome === "timeout") failures.push(hookFailureLine(hook, outcome));

    if (outcome.message !== undefined) {
      lastMessage = outcome.message;
    }
    if (outcome.context !== undefined) {
      lastContext = outcome.context;
    }

    if (outcome.outcome === "blocked") {
      const blockReason = outcome.reason ?? `Blocked by ${input.event} hook.`;
      const audit: LifecycleHookAuditRecord = {
        protocol: LIFECYCLE_HOOKS_PROTOCOL,
        event: input.event,
        trusted,
        hooksEvaluated: eventHooks.length,
        hooksExecuted: outcomes.length,
        blocked: true,
        blockReason,
        ...lastOutcomeField(hookAuditOutcome(outcome, hook.matchers.join(", "))),
        ...auditConfigErrors,
        ...didNotRun
      };
      emitLifecycleHookAudit(input.workspaceRoot, audit, input.onAudit, failures);
      return {
        event: input.event,
        trusted,
        blocked: true,
        blockReason,
        ...(lastMessage !== undefined ? { message: lastMessage } : {}),
        ...(lastContext !== undefined ? { context: lastContext } : {}),
        ...(updatedInput !== undefined ? { updatedInput } : {}),
        outcomes,
        audit
      };
    }

    if (input.event === "PreToolUse" && outcome.updatedInput !== undefined) {
      currentToolInput = outcome.updatedInput;
      updatedInput = outcome.updatedInput;
      if (!companysHooks.has(hook)) isChangedByProject = true;
    }
  }

  const audit: LifecycleHookAuditRecord = {
    protocol: LIFECYCLE_HOOKS_PROTOCOL,
    event: input.event,
    trusted,
    hooksEvaluated: eventHooks.length,
    hooksExecuted: outcomes.length,
    blocked: false,
    ...lastOutcomeField(hookAuditOutcome(outcomes[outcomes.length - 1], matching[matching.length - 1]?.matchers.join(", "))),
    ...auditConfigErrors,
    ...didNotRun
  };
  emitLifecycleHookAudit(input.workspaceRoot, audit, input.onAudit, failures);
  return {
    event: input.event,
    trusted,
    blocked: false,
    ...(lastMessage !== undefined ? { message: lastMessage } : {}),
    ...(lastContext !== undefined ? { context: lastContext } : {}),
    ...(updatedInput !== undefined ? { updatedInput } : {}),
    outcomes,
    audit
  };
}

/** A shell and Windows say with these that there is no such program, or that it may not be started. */
const NO_SUCH_PROGRAM: ReadonlySet<number> = new Set([126, 127, 9009]);
/** The hook has not looked at the step: it could not be started, or did not come to its end. One that ends with an error of its own has. */
const isNotRun = ({ outcome, exitCode }: LifecycleHookExecutionOutcome): boolean =>
  outcome === "timeout" || (outcome === "error" && (exitCode === undefined || NO_SUCH_PROGRAM.has(exitCode)));

/** A guard that is no longer the one with the person's yes refuses the step: without it nobody has looked at that step. */
function changedWhileItRan(
  input: RunWorkspaceLifecycleHooksInput,
  hooksEvaluated: number,
  outcomes: readonly LifecycleHookExecutionOutcome[],
  errors: { readonly errors?: readonly string[] }
): RunLifecycleHooksResult {
  const blockReason = "a hook of this project changed while it was about to run. Try the step again.";
  const audit: LifecycleHookAuditRecord = {
    protocol: LIFECYCLE_HOOKS_PROTOCOL, event: input.event, trusted: true, hooksEvaluated, hooksExecuted: outcomes.length, blocked: true, blockReason, ...errors
  };
  emitLifecycleHookAudit(input.workspaceRoot, audit, input.onAudit);
  return { event: input.event, trusted: true, blocked: true, blockReason, outcomes, audit };
}

const HOOK_REFUSAL_MESSAGE_MAX_CHARS = 200;

function clampHookRefusalMessage(reason: string | undefined): string {
  const base = regExpReplace(reason ?? "Blocked by PreToolUse hook.", WHITESPACE_COLLAPSE_PATTERN, " ").trim();
  const safe = base.length > 0 ? base : "Blocked by PreToolUse hook.";
  if (safe.length <= HOOK_REFUSAL_MESSAGE_MAX_CHARS) {
    return safe;
  }
  return `${safe.slice(0, HOOK_REFUSAL_MESSAGE_MAX_CHARS - 3)}...`;
}

const FILE_CHANGE_TOOLS = new Set([
  "file_write",
  "write_file",
  "edit_file",
  "file_delete",
  "file_mkdir",
  "file_create",
  "file_patch",
  "file_replace",
  "file_move",
  "file_copy",
  "file_rename"
]);

function changedFilePath(toolName: string, toolInput: unknown): string | undefined {
  if (!FILE_CHANGE_TOOLS.has(toolName) || !isPlainRecord(toolInput)) return undefined;
  const candidate = toolName === "file_move" || toolName === "file_copy" || toolName === "file_rename"
    ? ownKeyValue(toolInput, "to") ?? ownKeyValue(toolInput, "path")
    : ownKeyValue(toolInput, "path");
  return typeof candidate === "string" && candidate.trim().length > 0 ? candidate : undefined;
}

/**
 * Create a runtime middleware wiring all declarative `.omega/hooks.json` events into `OmegaRuntime`.
 */
export function createChatLifecycleHooksMiddleware(
  options: ChatLifecycleHooksMiddlewareOptions
): RuntimeMiddleware {
  const excluded = options.excludedAgentIds;
  const maxStopVetoes = Math.max(0, Math.trunc(options.maxStopVetoes ?? DEFAULT_MAX_STOP_VETOES));
  let sessionStarted = false;
  // The runtime sends the request beforeModel returns but keeps its own messages, so hook context is
  // added again on every model call: SessionStart's for the whole session, UserPromptSubmit's for its run.
  let sessionStartContext: string | undefined;

  return {
    name: "workspace-lifecycle-hooks",
    // Any hook on tool calls keeps them one at a time: a call can run others inside it that the hook matches and rewrites.
    editsArguments: (_call, context) => {
      if (excluded?.has(context.agent.id) === true) return false;
      const { hooksByEvent } = loadWorkspaceLifecycleHooks(options);
      return (["PreToolUse", "PostToolUse", "PostToolUseFailure"] as const).some((event) =>
        hooksByEvent?.get(event)?.some((hook) => hook.enabled) === true);
    },
    async beforeTool(call, context) {
      if (excluded?.has(context.agent.id) === true) {
        return undefined;
      }
      const toolInput = ownField(call, "arguments");
      const result = await runWorkspaceLifecycleHooks({
        workspaceRoot: options.workspaceRoot,
        event: "PreToolUse",
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.trusted !== undefined ? { trusted: options.trusted } : {}),
        toolName: call.name,
        toolInput,
        sessionId: context.sessionId,
        turn: context.turn,
        agentId: context.agent.id,
        ...(options.onAudit !== undefined ? { onAudit: options.onAudit } : {})
      });
      if (result.blocked) {
        return {
          limit: "refuse",
          message: clampHookRefusalMessage(result.blockReason)
        };
      }
      if (result.updatedInput !== undefined) {
        return {
          arguments: result.updatedInput as JsonObject
        };
      }
      return undefined;
    },
    async afterTool(result, context) {
      if (excluded?.has(context.agent.id) === true) {
        return undefined;
      }
      const toolInput = ownField(context.call, "arguments");
      // An edit that did not match its file is a finished call whose content says `ok: false`.
      const said = isPlainRecord(result.content) && ownField(result.content, "ok") === false ? result.content : undefined;
      const ok = result.ok && said === undefined;
      const toolResult = {
        ok,
        content: result.content,
        ...(result.error !== undefined ? { error: result.error } : {})
      };
      const common = {
        workspaceRoot: options.workspaceRoot,
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.trusted !== undefined ? { trusted: options.trusted } : {}),
        toolName: context.call.name,
        toolInput,
        toolResult,
        sessionId: context.sessionId,
        turn: context.turn,
        agentId: context.agent.id,
        ...(options.onAudit !== undefined ? { onAudit: options.onAudit } : {})
      };
      const file = ok ? changedFilePath(context.call.name, toolInput) : undefined; // an agent's file in the copy of the folder is not at its place yet: both wait until it is
      if (file !== undefined && waitsForFile(file, async () => { await runWorkspaceLifecycleHooks({ ...common, event: "PostToolUse" }); await runWorkspaceLifecycleHooks({ ...common, event: "FileChanged", filePath: file }); })) return undefined;
      await runWorkspaceLifecycleHooks({ ...common, event: "PostToolUse" });
      if (!ok) await runWorkspaceLifecycleHooks({ ...common, event: "PostToolUseFailure" });
      // An edit can also fail after the file was written: it could not be read back, or another program wrote to it.
      if (ok || (result.ok && said !== undefined && (ownField(said, "editApplied") === true || ownField(said, "verification") !== undefined))) {
        const filePath = changedFilePath(context.call.name, toolInput);
        if (filePath !== undefined) {
          await runWorkspaceLifecycleHooks({ ...common, event: "FileChanged", filePath });
        }
      }
      return undefined;
    },
    async beforeModel(request, context) {
      if (excluded?.has(context.agent.id) === true) {
        return undefined;
      }
      let messages = [...request.messages];
      const hookContextMessages: Message[] = [];
      const block = (event: LifecycleHookEvent, reason: string | undefined) => ({
        jumpTo: "end" as const,
        output: `${event} hook blocked this request: ${clampHookRefusalMessage(reason)}`
      });

      if (!sessionStarted) {
        sessionStarted = true;
        const sessionStartResult = await runWorkspaceLifecycleHooks({
          workspaceRoot: options.workspaceRoot,
          event: "SessionStart",
          ...(options.env !== undefined ? { env: options.env } : {}),
          ...(options.trusted !== undefined ? { trusted: options.trusted } : {}),
          reason: "startup",
          sessionId: context.sessionId,
          turn: context.turn,
          agentId: context.agent.id,
          ...(options.onAudit !== undefined ? { onAudit: options.onAudit } : {})
        });
        if (sessionStartResult.blocked) return block("SessionStart", sessionStartResult.blockReason);
        sessionStartContext = sessionStartResult.context;
      }
      if (sessionStartContext !== undefined) {
        hookContextMessages.push({ role: "system", content: `Context from SessionStart hook:\n${sessionStartContext}` });
      }

      if (!context.state.has(USER_PROMPT_SUBMIT_KEY)) {
        context.state.set(USER_PROMPT_SUBMIT_KEY, "");
        const promptMessage = [...request.messages].reverse().find((message) => message.role === "user");
        const prompt = promptMessage?.content;
        const result = await runWorkspaceLifecycleHooks({
          workspaceRoot: options.workspaceRoot,
          event: "UserPromptSubmit",
          ...(options.env !== undefined ? { env: options.env } : {}),
          ...(options.trusted !== undefined ? { trusted: options.trusted } : {}),
          reason: "prompt",
          prompt,
          sessionId: context.sessionId,
          turn: context.turn,
          agentId: context.agent.id,
          ...(options.onAudit !== undefined ? { onAudit: options.onAudit } : {})
        });
        if (result.blocked) return block("UserPromptSubmit", result.blockReason);
        if (result.context !== undefined) context.state.set(USER_PROMPT_SUBMIT_KEY, result.context);
      }
      const promptContext = context.state.get(USER_PROMPT_SUBMIT_KEY);
      if (typeof promptContext === "string" && promptContext.length > 0) {
        hookContextMessages.push({ role: "system", content: `Context from UserPromptSubmit hook:\n${promptContext}` });
      }

      if (hookContextMessages.length > 0) {
        messages = [...messages, ...hookContextMessages];
      }
      const pendingVetoReason = context.state.get(STOP_VETO_REASON_KEY);
      if (typeof pendingVetoReason === "string" && pendingVetoReason.length > 0) {
        context.state.delete(STOP_VETO_REASON_KEY);
        messages.push({
          role: "user",
          content: `Stop hook vetoed ending this turn: ${pendingVetoReason}`
        });
      }
      return messages.length === request.messages.length ? undefined : { ...request, messages };
    },
    async afterModel(response, context) {
      if (excluded?.has(context.agent.id) === true) {
        return undefined;
      }
      if (response.toolCalls !== undefined && response.toolCalls.length > 0) {
        return undefined;
      }
      const messageText = typeof response.content === "string"
        ? response.content
        : JSON.stringify(response.content);
      const result = await runWorkspaceLifecycleHooks({
        workspaceRoot: options.workspaceRoot,
        event: "Stop",
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.trusted !== undefined ? { trusted: options.trusted } : {}),
        reason: "end_turn",
        message: messageText,
        sessionId: context.sessionId,
        turn: context.turn,
        agentId: context.agent.id,
        ...(options.onAudit !== undefined ? { onAudit: options.onAudit } : {})
      });
      if (result.blocked) {
        const count = (context.state.get(STOP_VETO_COUNT_KEY) as number | undefined) ?? 0;
        if (count < maxStopVetoes) {
          context.state.set(STOP_VETO_COUNT_KEY, count + 1);
          context.state.set(STOP_VETO_REASON_KEY, result.blockReason ?? "Blocked by Stop hook.");
          return { jumpTo: "model" };
        }
      }
      return undefined;
    }
  };
}

const HOOK_CONFIG_WARNING_MAX_ERRORS = 5;

/** The first few hooks.json validation errors joined for one line, with a "(+N more)" tail. */
export function lifecycleHookErrorSummary(errors: readonly string[]): string {
  const shown = errors.slice(0, HOOK_CONFIG_WARNING_MAX_ERRORS).join("; ");
  const more = errors.length > HOOK_CONFIG_WARNING_MAX_ERRORS ? ` (+${errors.length - HOOK_CONFIG_WARNING_MAX_ERRORS} more)` : "";
  const summary = `${shown}${more}`;
  return summary.endsWith(".") ? summary.slice(0, -1) : summary;
}

/**
 * The one-line warning for a `.omega/hooks.json` that failed validation, or `undefined` when the
 * record carries no config errors. Names the skipped entries and whether the valid hooks still run.
 */
export function lifecycleHookConfigWarning(record: {
  readonly skipped?: LifecycleHookSkipReason;
  readonly errors?: readonly string[];
}): string | undefined {
  const errors = record.errors ?? [];
  if (errors.length === 0 || record.skipped === "untrusted_workspace" || record.skipped === "not_configured") {
    return undefined;
  }
  const summary = lifecycleHookErrorSummary(errors);
  if (record.skipped !== undefined) {
    return `.omega/hooks.json is invalid, so NO workspace hooks will run: ${summary}. Run \`omega doctor\` for details.`;
  }
  return `.omega/hooks.json has ${errors.length} validation error${errors.length === 1 ? "" : "s"}; those entries are skipped and the valid hooks still run: ${summary}. Run \`omega doctor\` for details.`;
}

/** The one line about hooks in the company's settings that Omega does not know, or `undefined` when it knows all of them. */
export function companyHooksWarning(company: CompanyHooksFile | undefined): string | undefined {
  const errors = company?.errors ?? [];
  if (company === undefined || errors.length === 0) return undefined;
  const others = company.count === 0 ? "None of its hooks runs" : company.count === 1 ? "One of its hooks runs" : `${company.count} of its hooks run`;
  return `Omega does not know everything in the hooks of the company's settings (${company.file}), and left this out: ${lifecycleHookErrorSummary(errors)}. ${others}.`;
}

/** What a person reads about a hook that failed: whose it is, which one, how, and that the chat went on. */
function hookFailureLine(hook: ParsedLifecycleHook, outcome: LifecycleHookExecutionOutcome): string {
  const matcher = hook.matchers.join("|");
  const how = outcome.timedOut ? `stopped after ${hook.timeoutMs} ms`
    : outcome.exitCode !== undefined ? `exit code ${outcome.exitCode}` : "it could not be run to its end";
  return `A check ${hook.managed === true ? "that your company set" : "of this project"} failed (${hook.event}`
    + `${matcher === "" || matcher === "*" ? "" : ` for ${JSON.stringify(matcher)}`}, ${how}). The chat went on without it.`;
}

/**
 * Build an audit observer that writes {@link lifecycleHookConfigWarning} once per distinct set of
 * config errors (hook audits fire on every tool call and turn end), the company's once, and each failure of a hook once.
 */
export function createLifecycleHookConfigWarner(
  write: (line: string) => void,
  writeFailure: (line: string) => void = write
): (audit: Pick<LifecycleHookAuditRecord, "skipped" | "errors" | "company" | "didNotRun">, failures?: readonly string[]) => void {
  let lastKey: string | undefined;
  const saidOfCompany = new Set<string>();
  const told = new Set<string>();
  return (audit, failures = []) => {
    const { didNotRun } = audit;
    const whose = didNotRun?.of === "company" ? "the company's settings" : "this project (.omega/hooks.json)";
    const missed = didNotRun === undefined ? undefined
      : didNotRun.onlyFirstLine === true ? `Of a hook of ${whose} only the first line ran: ${lifecycleHookErrorSummary([didNotRun.command])}. On Windows, write these lines into a script file and let the hook start that.`
      : `A hook of ${whose} did not run, and the step went on without it: ${lifecycleHookErrorSummary([didNotRun.command])} (${lifecycleHookErrorSummary([didNotRun.why])}).`;
    for (const line of [companyHooksWarning(audit.company), missed]) {
      if (line === undefined || saidOfCompany.has(line)) continue;
      saidOfCompany.add(line);
      write(line);
    }
    for (const line of failures) {
      if (told.has(line)) continue;
      told.add(line);
      writeFailure(line);
    }
    const warning = lifecycleHookConfigWarning(audit);
    if (warning === undefined) return;
    const key = `${audit.skipped ?? "partial"}\u0000${(audit.errors ?? []).join("\u0000")}`;
    if (key === lastKey) return;
    lastKey = key;
    write(warning);
  };
}

// Imported last (hoisted) so the lines above keep their numbers.
import { parseJsonText } from "../json-file.js"; import { readPlainTextSync } from "../plain-file.js";
import { hasNoProgram } from "./cmd-line.js";
import { askWhileGuardsAreMissing } from "./directory-trust.js";
import { digestOf, reviewFolderThings, type FolderReview, type FolderThing } from "./folder-things.js";
import { filesThatRun, startsUnseen } from "./hook-files.js";
import { pathOutside } from "../own-programs.js";
import { asLine, endWithAllItStarted, inOneLineForCmd, isNoPlaceForLine } from "./windows-line.js";

// It asks at once, so it stands behind the imports.
askWhileGuardsAreMissing((workspaceRoot, env) => reviewFolderHooks({ workspaceRoot, env }).missing.length === 0);
import { waitsForFile } from "./in-the-copy.js"; // last, so that the cited lines keep their numbers

/**
 * The hooks of the person's own plugins, after those of the project. Only in a folder that is trusted, and only the ones that
 * the person said yes to (plugin-hooks.ts); company settings that turn hooks off, or allow only their own, end before this.
 */
function withPluginHooks(own: LoadWorkspaceHooksResult, env: NodeJS.ProcessEnv): LoadWorkspaceHooksResult {
  const plugins = pluginHooksInForce(env).flatMap(({ config }) => parseLifecycleHooksConfig(config).hooksByEvent ?? []);
  if (plugins.length === 0) return own;
  const merged = plugins.reduce((all, one) => mergeParsedHookMaps(all.hooksByEvent, one), mergeParsedHookMaps(own.hooksByEvent, undefined));
  if (merged.totalHooks === own.totalHooks) return own;
  // A mistake in the project's file takes nothing away from these.
  const { skipped: _skipped, ...rest } = own;
  return { ...rest, ...(own.ok ? {} : { partial: true }), ...merged };
}
import { pluginHooksInForce } from "../plugin-hooks.js";
