// biome-ignore-all format: the lines stand as they stood in live-controller.ts
/**
 * One line for a tool call or its result on the screen, without the names the runtime keeps for itself.
 */
import { governedShellCommandHint } from "../kill-tree.js";
import { salientToolCallDetail } from "./tool-format.js";
import { browserChallengeDetail, browserTimingDetail } from "./browser-challenge-card.js";
import { CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAMES } from "../candidate-resolution-submission-tool.js";

/** Strip line-based welcome/chrome lines so only a slash command's own output reaches the transcript. */
function cleanSlashOutput(raw: string): string {
  const lines = raw.replace(/\x1b\[[0-9;]*m/g, "").split("\n");
  const kept = lines.filter((line) => {
    const t = line.trim();
    if (t.startsWith("▌ omega") || t.startsWith("status: turn=") || t.startsWith("⏎ send")) {
      return false;
    }
    return true;
  });
  return kept.join("\n").replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "");
}

/**
 * A short, single-line preview of a tool call's arguments for the card header (ST2b + UXC-2). Extracts the
 * SALIENT target (the path written, command run, query searched) so the card reads `Write · api.ts`, not the
 * raw `{"path":"api.ts","content":"…"}` JSON. Falls back to compact JSON for an unrecognized arg shape.
 */
function safeHandoffAgentId(value: unknown): string {
  const candidate = typeof value === "string" ? value.trim() : "";
  return /^[a-z0-9](?:[a-z0-9_.-]{0,79})$/iu.test(candidate)
    ? candidate
    : "another-agent";
}

function normalizedRuntimeControlText(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .toLowerCase();
}

/** How many lines of normalized provider text begin with a `final answer:` label. */
export function countFinalAnswerLabels(normalizedText: string): number {
  return [...normalizedText.matchAll(/(?:^|\n)[^\S\n]*final\s+answer\s*:/gu)].length;
}

function structuredToolPreviewArgs(args: unknown): Record<string, unknown> | undefined {
  let parsed = args;
  if (typeof args === "string") {
    try { parsed = JSON.parse(args) as unknown; } catch { return undefined; }
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : undefined;
}

function normalizedRuntimeArgumentKey(value: string): string {
  return normalizedRuntimeControlText(value).replace(/[^a-z0-9]/gu, "");
}

const RESERVED_RUNTIME_ARGUMENT_KEYS = new Set([
  "artifactdigests",
  "generationtoken",
  "normalizedselectedcandidate",
  "reasoncode",
  "resultids",
  "selectedcandidate",
]);
const RESERVED_RUNTIME_ARGUMENT_KEY_SENTINEL = "__reservedruntimeargumentkey";

function boundedEditDistanceAtMost(left: string, right: string, limit: number): boolean {
  if (limit < 0 || Math.abs(left.length - right.length) > limit) return false;
  let previous = Array.from({ length: right.length + 1 }, (_entry, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      current[rightIndex] = Math.min(
        current[rightIndex - 1]! + 1,
        previous[rightIndex]! + 1,
        previous[rightIndex - 1]! + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[right.length]! <= limit;
}

/**
 * Reserved receipt keys are an ASCII protocol surface. NFKC handles width variants, while this
 * bounded subsequence comparison catches visual substitutions from another script without a
 * hand-maintained homoglyph table. Ordinary non-reserved Unicode labels remain presentation-safe.
 */
function isReservedRuntimeArgumentKey(value: string): boolean {
  const normalized = normalizedRuntimeControlText(value);
  const asciiSubsequence = normalized.replace(/[^a-z0-9]/gu, "");
  if (RESERVED_RUNTIME_ARGUMENT_KEYS.has(asciiSubsequence)) return true;
  const removedNonAscii = [...normalized].filter((character) => /[^\x00-\x7f]/u.test(character)).length;
  // Do not classify an ordinary non-English label merely because its length resembles a protocol
  // key. Cross-script lookalikes must retain a meaningful ASCII anchor before non-ASCII positions
  // can act as bounded substitution wildcards.
  if (removedNonAscii === 0 || asciiSubsequence.length < 4) return false;
  return [...RESERVED_RUNTIME_ARGUMENT_KEYS].some((reserved) => (
    // Cross-script confusables replace one protocol character with one Unicode code point. Treat
    // non-ASCII positions as wildcards when the normalized key has the exact protocol shape; this
    // remains bounded by the short key length and has no fixed-substitution bypass.
    (() => {
      const shaped = [...normalized.replace(/[_-]/gu, "")];
      const positionallyCompatible = shaped.length === reserved.length
        && shaped.every((character, index) => (
          /[^\x00-\x7f]/u.test(character) || character === reserved[index]
        ));
      return asciiSubsequence.length * 3 >= reserved.length && (
        positionallyCompatible
        || (removedNonAscii <= 4
          && Math.abs(shaped.length - reserved.length) <= removedNonAscii
          && boundedEditDistanceAtMost(asciiSubsequence, reserved, removedNonAscii))
      );
    })()
  ));
}

function textContainsReservedRuntimeArgumentKey(value: string): boolean {
  const normalized = normalizedRuntimeControlText(value);
  const keyPattern = /(?:^|[^\p{L}\p{N}_-])["']?([\p{L}\p{N}_-]{1,96})["']?\s*:/gmu;
  return [...normalized.matchAll(keyPattern)].some((matched) => (
    isReservedRuntimeArgumentKey(matched[1] ?? "")
  ));
}

function runtimeArgumentKeys(value: unknown): {
  readonly keys: ReadonlySet<string>;
  readonly exhaustive: boolean;
} {
  const keys = new Set<string>();
  const seen = new WeakSet<object>();
  let visited = 0;
  let exhaustive = true;
  const visit = (entry: unknown, depth: number): void => {
    if (typeof entry !== "object" || entry === null) return;
    if (depth > 8 || visited >= 256) {
      exhaustive = false;
      return;
    }
    if (seen.has(entry)) return;
    seen.add(entry);
    visited += 1;
    if (Array.isArray(entry)) {
      for (const child of entry) visit(child, depth + 1);
      return;
    }
    for (const [key, child] of Object.entries(entry as Record<string, unknown>)) {
      keys.add(normalizedRuntimeArgumentKey(key));
      if (isReservedRuntimeArgumentKey(key)) keys.add(RESERVED_RUNTIME_ARGUMENT_KEY_SENTINEL);
      visit(child, depth + 1);
    }
  };
  visit(value, 0);
  return { keys, exhaustive };
}

export function safeTuiToolCallPreview(toolName: string, args: unknown, max?: number): string {
  const normalizedToolName = normalizedRuntimeControlText(toolName).trim();
  if (CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAMES.some((name) => (
    normalizedToolName === normalizedRuntimeControlText(name)
  ))) {
    // The typed payload contains the proposed terminal candidate and its complete support receipt.
    // That runtime-only authority must never be copied into a live tool-card header.
    return "typed candidate-resolution receipt";
  }
  const body = structuredToolPreviewArgs(args);
  if (normalizedToolName === "omega_handoff") {
    // The free-form reason is model-authored control data for the target agent, not trusted UI
    // prose. A live tool card identifies only the bounded destination and cannot render answer
    // markers, terminal instructions, or multiline text smuggled through `reason`.
    return safeHandoffAgentId(body?.agent ?? body?.toAgentId);
  }
  const argumentKeyScan = runtimeArgumentKeys(body);
  if (!argumentKeyScan.exhaustive) return "tool arguments hidden";
  const argumentKeys = argumentKeyScan.keys;
  if (argumentKeys.has(RESERVED_RUNTIME_ARGUMENT_KEY_SENTINEL)) {
    // A denied typo/lookalike is still rendered as a tool card before admission settles. Keep the
    // payload opaque by schema shape as well as by canonical tool name, so Unicode confusables or
    // ordinary misspellings cannot turn the preview fallback into a capability/answer side channel.
    return "typed candidate-resolution receipt";
  }
  if (argumentKeys.has("reason")) {
    // Handoff-shaped control remains private even when a malformed or confusable tool name fails
    // the allowlist. The bounded destination is the only safe useful preview.
    return safeHandoffAgentId(body?.agent ?? body?.toAgentId);
  }
  if (/[^\x20-\x7e]/u.test(toolName)) {
    // Runtime tool identifiers are ASCII protocol names. An unrecognized non-ASCII lookalike gets
    // no raw-argument fallback, since visual similarity must not grant a presentation channel.
    return "tool arguments hidden";
  }
  return salientToolCallDetail(toolName, args, max);
}

const previewToolArgs = safeTuiToolCallPreview;

/** The preview without its limit of length. A command keeps its own spaces and line ends. */
function wholeToolCall(toolName: string, args: unknown): string {
  const whole = previewToolArgs(toolName, args, Number.MAX_SAFE_INTEGER);
  const command = governedShellCommandHint(toolName, args)?.trim();
  return command?.replace(/\s+/gu, " ") === whole ? command : whole;
}

function browserToolResultDetail(name: string, callDetail: string | undefined, content: unknown): string | undefined {
  const decorated = browserChallengeDetail(callDetail, content);
  if (!name.startsWith("browser_")) return decorated;
  const timing = browserTimingDetail(content);
  if (timing === undefined) return decorated;
  return decorated === undefined ? timing : `${decorated} · ${timing}`;
}

// D — tool presentation lives in ONE module (`tool-output-preview.ts`): it summarises the STRUCTURED
// result before any cap, so a byte-slice can never again break every downstream presenter and dump the
// raw envelope at the user. `raw` carries the full receipt for `/verbose`.

/** Content string from a MemoryStore.search result (shape-defensive across result variants). */
function memoryResultContent(r: unknown): string {
  if (typeof r === "object" && r !== null) {
    const rec = (r as { record?: { content?: unknown } }).record;
    if (rec !== undefined && typeof rec.content === "string") { return rec.content; }
    const c = (r as { content?: unknown }).content;
    if (typeof c === "string") { return c; }
  }
  return "";
}

/** The record id of a memory search-result (nested `.record.id` or flat `.id`) — for verifiable deletion. */
function memoryResultId(r: unknown): string | undefined {
  if (typeof r === "object" && r !== null) {
    const rec = (r as { record?: { id?: unknown } }).record;
    if (rec !== undefined && typeof rec.id === "string") return rec.id;
    const id = (r as { id?: unknown }).id;
    if (typeof id === "string") return id;
  }
  return undefined;
}

interface TurnRecalledPlaybook {
  readonly recordId: string;
  readonly name: string;
}

/** True only for DELIBERATE facts (the `remember` tool tags "user-fact") — filters out accumulated conversation
 *  noise (old prompts) so the recalled soft-prior block stays clean + short, not a dump of unrelated history. */
function memoryResultIsUserFact(r: unknown): boolean {
  const obj = (typeof r === "object" && r !== null) ? r as { record?: { tags?: unknown }; tags?: unknown } : undefined;
  const tags = obj?.record?.tags ?? obj?.tags;
  return Array.isArray(tags) && tags.includes("user-fact");
}

/** The NAME of the retrieval law that ranked a hit, when the store reported one. Undefined for a
 *  store that predates the field or a caller that asked for `retrieval.strategy: "off"` — in which
 *  case the surface says nothing rather than guessing, because a wrong explanation is worse than
 *  none. Structurally typed for the same reason as the helpers above: this file reads the chat store
 *  through a duck-typed seam, not through the core's concrete result class. */
function memoryResultStrategyName(r: unknown): string | undefined {
  const obj = (typeof r === "object" && r !== null) ? r as { strategy?: { strategy?: unknown } } : undefined;
  const name = obj?.strategy?.strategy;
  return typeof name === "string" && name.length > 0 ? name : undefined;
}

export {
  cleanSlashOutput, safeHandoffAgentId, normalizedRuntimeControlText, textContainsReservedRuntimeArgumentKey, previewToolArgs, wholeToolCall,
  browserToolResultDetail, memoryResultContent, type TurnRecalledPlaybook, memoryResultIsUserFact, memoryResultStrategyName,
};
