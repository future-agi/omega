import { ownField } from "../../own-fields.js";
import type { TuiToolState } from "./types.js";

type SettledToolState = Extract<TuiToolState, "ok" | "failed">;

export interface StructuredToolResultStatus {
  readonly name: string;
  readonly ok: boolean;
  readonly content: unknown;
}

export interface PresentedToolStatus {
  readonly name: string;
  readonly state: TuiToolState;
  readonly summary?: string;
  readonly output?: string;
  readonly raw?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizedToolLeaf(name: string): string {
  const normalized = name.trim().toLowerCase();
  const namespaced = normalized.split(/__|:/u).at(-1) ?? normalized;
  return namespaced.replace(/[.-]+/gu, "_");
}

function isShellTool(name: string): boolean {
  const leaf = normalizedToolLeaf(name);
  return /^(?:terminal_exec|shell|bash|run_command|exec|sh)$/u.test(leaf);
}

/** fetch_url (core fetch-url-tool.ts) reports a failed transfer as status `curl exit N`; other tools only quote it. */
function isFetchTool(name: string): boolean {
  const leaf = normalizedToolLeaf(name);
  return /^(?:fetch_url|web_fetch)$/u.test(leaf);
}

function numericExitCode(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^-?\d+$/u.test(value.trim())) return Number(value);
  return undefined;
}

function matchedExitCode(text: string, pattern: RegExp): number | undefined {
  const match = pattern.exec(text);
  return match === null ? undefined : numericExitCode(match[1]);
}

function textProvesNonzeroExit(name: string, text: string): boolean {
  if (isFetchTool(name)) {
    const curlExit = matchedExitCode(text, /\bcurl\s+exit(?:\s+code)?\s*[:=]?\s*(-?\d+)\b/iu);
    if (curlExit !== undefined) return curlExit !== 0;
  }
  if (!isShellTool(name)) return false;
  const processExit = matchedExitCode(text, /\bexit(?:ed)?(?:\s+(?:with\s+)?code)?\s*[:=]?\s*(-?\d+)\b/iu);
  return processExit !== undefined && processExit !== 0;
}

/**
 * True when a failed result still reports that it wrote: core edit_file returns `ok: false` after
 * writing on a readback mismatch, a failed formatter (`editApplied`) and a partly applied multi-file patch.
 */
function contentReportsWrite(content: Record<string, unknown>): boolean {
  if (ownField(content, "editApplied") === true || ownField(content, "failedWriteMayHaveChanged") === true) return true;
  const verification = ownField(content, "verification");
  if (isRecord(verification) && ownField(verification, "status") === "mismatch") return true;
  const committed = ownField(content, "committed");
  return Array.isArray(committed) && committed.length > 0;
}

/**
 * True when a result the runtime settled as ok reports its own failure in its content
 * (`{ ok: false, error }`, e.g. an edit whose oldString was not found) and shows no write happened.
 */
export function contentReportsFailure(content: unknown): boolean {
  return isRecord(content) && ownField(content, "ok") === false && !contentReportsWrite(content);
}

/** Lookup refusals a memory tool returns as `ok: false` with a `reason`: a declined query, not a crash. */
const REFUSED_LOOKUP_REASONS: ReadonlySet<string> = new Set(["query_too_broad", "empty_query", "which_memory"]);

/**
 * True for a session_search or recall answer that refused the lookup (too broad or empty query), and for a forget that asks
 * which memory is meant.
 * Matches by tool leaf and named reason only, so other tools' `ok: false` stays a failure.
 */
export function isRefusedLookup(name: string, content: unknown): boolean {
  if (!isRecord(content) || content.ok !== false) return false;
  if (!/^(?:session_search|recall|forget)$/u.test(normalizedToolLeaf(name))) return false;
  return typeof content.reason === "string" && REFUSED_LOOKUP_REASONS.has(content.reason);
}

/**
 * Whether a step of the command could not write where it wanted to (`scratchWriteRefused` of core's shell tools). The line can end
 * with 0 all the same, when its last step worked.
 */
const wasKeptFromWriting = (content: Record<string, unknown>): boolean =>
  Object.hasOwn(content, "scratchWriteRefused") && isRecord(content.scratchWriteRefused);

/**
 * Every agent of this call is done. Whether their answers hold a text that the model asked for is a matter for the model: the row
 * below the message box says `5 of 5 done`, so the card says no failure.
 */
function areAllDone(content: Record<string, unknown>): boolean {
  const agents = Object.hasOwn(content, "agents") ? content.agents : undefined;
  if (!isRecord(agents)) return false;
  const { worked, tasks, done, couldNotDoAllOfIt } = agents;
  return typeof done === "number" && done > 0 && done === tasks && done === worked && couldNotDoAllOfIt === undefined;
}

function structuredContentState(name: string, content: unknown): SettledToolState | undefined {
  if (!isRecord(content)) {
    return typeof content === "string" && textProvesNonzeroExit(name, content) ? "failed" : undefined;
  }
  if (content.ok === false) return isRefusedLookup(name, content) || areAllDone(content) ? "ok" : "failed";
  const structured = ownField(content, "structuredContent");
  if (isRecord(structured)) {
    const structuredStatus = ownField(structured, "status");
    if (structuredStatus === "auth_required" || structuredStatus === "approval_required") return "failed";
  }

  if (isShellTool(name)) {
    for (const key of ["exitCode", "exit_code", "code", "status"] as const) {
      const code = numericExitCode(Object.hasOwn(content, key) ? content[key] : undefined);
      if (code !== undefined) return code !== 0 || wasKeptFromWriting(content) ? "failed" : "ok";
    }
  }

  const status = Object.hasOwn(content, "status") && typeof content.status === "string" ? content.status : undefined;
  if (status !== undefined && textProvesNonzeroExit(name, status)) return "failed";

  if (!isShellTool(name)) {
    // Operation success outranks quoted page/file bytes; explicit failures above still win.
    if (content.ok === true) return "ok";
    // personal-tools file_read returns path/content, not an ok flag, on a successful read.
    if (/^(?:file_read|read_file)$/u.test(normalizedToolLeaf(name))
      && typeof content.path === "string" && typeof content.content === "string") return "ok";
  }
  return undefined;
}

function parseJsonObject(text: string): unknown | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

/** A call that has not started yet: queued, or held on an approval card nobody has answered. It is neither running nor settled. */
export function isPendingToolState(state: TuiToolState): state is "queued" | "awaiting-approval" {
  return state === "queued" || state === "awaiting-approval";
}

/** Derive the status shown by the TUI from runtime success plus the tool payload's semantic outcome. */
export function deriveToolResultState(result: StructuredToolResultStatus): SettledToolState {
  if (result.ok !== true) return "failed";
  return structuredContentState(result.name, result.content) ?? "ok";
}

/** Prefer receipt status; keep the prose fallback for persisted/synthetic cards without one. */
export function deriveTuiToolState(tool: PresentedToolStatus): TuiToolState {
  if (tool.state !== "ok") return tool.state;
  if (tool.raw !== undefined) {
    // Human stdout (and its summary excerpt) can quote exit codes, even beyond the compact fold.
    // Only a recognized receipt outcome is authoritative; malformed/unknown receipts still fall back.
    const receiptState = structuredContentState(tool.name, parseJsonObject(tool.raw));
    if (receiptState !== undefined) return receiptState;
  }
  if (tool.summary !== undefined) {
    if (/^fail(?:ed|ure)?\b/iu.test(tool.summary.trim())) return "failed";
    if (textProvesNonzeroExit(tool.name, tool.summary)) return "failed";
  }
  if (tool.output === undefined) return "ok";
  const parsed = parseJsonObject(tool.output);
  if (parsed !== undefined) {
    return structuredContentState(tool.name, parsed) ?? "ok";
  }
  return textProvesNonzeroExit(tool.name, tool.output) ? "failed" : "ok";
}

/**
 * The exit code on a command's card when it is not 0. Undefined for a card that has none, and for one that is not the command's own
 * word: it ran out of time, it was ended, it could not write where it wanted to.
 */
export function exitCodeOnCard(tool: Omit<PresentedToolStatus, "state">): number | undefined {
  if (!isShellTool(tool.name)) return undefined;
  const [, code] = /^exit ([1-9]\d*)(?: · |$)/u.exec(tool.summary ?? "") ?? [];
  if (code === undefined || / · (?:timed out|killed by \w+)$/u.test(tool.summary!)) return undefined;
  return tool.raw?.includes('"scratchWriteRefused"') === true ? undefined : Number(code);
}
