/**
 * tool-output-preview — the ONE place a settled `ToolResult` becomes what the transcript shows.
 *
 * Extracted from live-controller so the rule has a testable seam and exactly one owner. It produces
 * TWO strings per tool result:
 *
 *   - `output` — the card BODY: human-readable prose, always. Never Omega's own wire envelope.
 *   - `raw`    — the untouched pretty receipt, kept for `/verbose` so evidence is hidden, never destroyed.
 *
 * ORDER OF OPERATIONS matters and is the whole point of this module. The previous implementation
 * pretty-printed the structured content and then BYTE-SLICED it at 4000 chars. Every downstream
 * presenter recovered structure with `JSON.parse`, so the slice made all of them throw and bail —
 * a `memory_status` receipt (8.4 KB pretty) rendered as a wall of raw JSON. Summarising happens on the
 * STRUCTURED VALUE here, before any cap, so a cap can never break a parser again.
 */

import { formatTuiToolNotRun } from "./turn-error-copy.js";
import type { JsonObject, ToolResult } from "@omega/core";
import { ownField } from "../../own-fields.js";
import { NO_INTERACTIVE_CHANNEL_REFUSAL } from "../approval-decline-copy.js"; import { toolAllowlistRefusal } from "../tool-allowlist-refusal.js";
import { safeTuiDetailText, safeTuiError, safeTuiText } from "./error-safety.js";
import { toolResultBody, toolCardBody, isOmegaWireEnvelope } from "./tool-card-body.js";
import { taskTreeResultPresentation } from "./task-tree-result-presentation.js";

/** Bound the retained human-readable source. The compact card applies its own 4,000-character fold. */
const OUTPUT_MAX_CHARS = 64_000;
/**
 * Cap for the `/verbose` receipt. Deliberately far above a realistic status receipt (~8.4 KB pretty for
 * `memory_status`) so the raw evidence stays PARSEABLE for the verbose/status-board presenters.
 */
const RAW_MAX_CHARS = 64_000;
const BOUNDED_JSON_BUDGET = RAW_MAX_CHARS - 1_024;
const BOUNDED_JSON_MAX_DEPTH = 8;
const BOUNDED_JSON_MAX_PROPERTIES = 128;
const BOUNDED_JSON_MAX_ARRAY_ITEMS = 128;
const BOUNDED_JSON_MAX_STRING_CHARS = 60_000;
const BOUNDED_JSON_TRUNCATION = "…(truncated)";

type JsonPreviewMark = { readonly parts: number; readonly chars: number };

/** A writer that refuses to build anything beyond the raw receipt budget. */
class BoundedJsonWriter {
  private readonly parts: string[] = [];
  private chars = 0;

  public constructor(private readonly maxChars: number) {}

  public mark(): JsonPreviewMark {
    return { parts: this.parts.length, chars: this.chars };
  }

  public rollback(mark: JsonPreviewMark): void {
    this.parts.length = mark.parts;
    this.chars = mark.chars;
  }

  public append(text: string): boolean {
    if (this.chars + text.length > this.maxChars) return false;
    this.parts.push(text);
    this.chars += text.length;
    return true;
  }

  public text(): string {
    return this.parts.join("");
  }
}

function boundedJsonText(value: string, maxChars = BOUNDED_JSON_MAX_STRING_CHARS): string {
  return value.length > maxChars ? `${value.slice(0, maxChars)}${BOUNDED_JSON_TRUNCATION}` : value;
}

function jsonIndent(depth: number): string {
  return " ".repeat(depth * 2);
}

function isOmittedJsonProperty(value: unknown): boolean {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

/**
 * Pretty-print structured content without first materialising the complete JSON document. Large strings,
 * arrays, objects, and deep/cyclic branches are replaced while the writer is still under the raw budget.
 */
function writeBoundedJsonValue(
  writer: BoundedJsonWriter,
  value: unknown,
  depth: number,
  active: WeakSet<object>,
  arrayElement = false,
): boolean {
  if (value === null) return writer.append("null");
  if (typeof value === "string") return writer.append(JSON.stringify(boundedJsonText(value)));
  if (typeof value === "number") return writer.append(Number.isFinite(value) ? String(value) : "null");
  if (typeof value === "boolean") return writer.append(value ? "true" : "false");
  if (typeof value === "bigint") return writer.append(JSON.stringify(boundedJsonText(String(value))));
  if (isOmittedJsonProperty(value)) return arrayElement ? writer.append("null") : false;
  if (depth >= BOUNDED_JSON_MAX_DEPTH) return writer.append(JSON.stringify(BOUNDED_JSON_TRUNCATION));

  const object = value as object;
  if (active.has(object)) return writer.append(JSON.stringify("[Circular]"));
  active.add(object);
  try {
    if (Array.isArray(value)) {
      const mark = writer.mark();
      if (!writer.append("[")) return false;
      let count = 0;
      let truncated = false;
      for (let index = 0; index < value.length; index += 1) {
        if (count >= BOUNDED_JSON_MAX_ARRAY_ITEMS) {
          truncated = true;
          break;
        }
        const itemMark = writer.mark();
        const prefix = count === 0 ? `\n${jsonIndent(depth + 1)}` : `,\n${jsonIndent(depth + 1)}`;
        if (!writer.append(prefix) || !writeBoundedJsonValue(writer, value[index], depth + 1, active, true)) {
          writer.rollback(itemMark);
          truncated = true;
          break;
        }
        count += 1;
      }
      if (truncated) {
        const markerMark = writer.mark();
        const prefix = count === 0 ? `\n${jsonIndent(depth + 1)}` : `,\n${jsonIndent(depth + 1)}`;
        if (writer.append(prefix) && writer.append(JSON.stringify(BOUNDED_JSON_TRUNCATION))) {
          count += 1;
        } else {
          writer.rollback(markerMark);
        }
      }
      if (!writer.append(count > 0 ? `\n${jsonIndent(depth)}]` : "]")) {
        writer.rollback(mark);
        return false;
      }
      return true;
    }

    const mark = writer.mark();
    if (!writer.append("{")) return false;
    const record = value as Record<string, unknown>;
    let count = 0;
    let truncated = false;
    for (const key in record) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
      if (count >= BOUNDED_JSON_MAX_PROPERTIES) {
        truncated = true;
        break;
      }
      const propertyValue = record[key];
      if (isOmittedJsonProperty(propertyValue)) continue;
      const propertyMark = writer.mark();
      const prefix = count === 0 ? `\n${jsonIndent(depth + 1)}` : `,\n${jsonIndent(depth + 1)}`;
      const propertyKey = JSON.stringify(boundedJsonText(key, 512));
      if (
        !writer.append(prefix)
        || !writer.append(`${propertyKey}: `)
        || !writeBoundedJsonValue(writer, propertyValue, depth + 1, active)
      ) {
        writer.rollback(propertyMark);
        truncated = true;
        break;
      }
      count += 1;
    }
    if (truncated) {
      const markerMark = writer.mark();
      const prefix = count === 0 ? `\n${jsonIndent(depth + 1)}` : `,\n${jsonIndent(depth + 1)}`;
      if (
        writer.append(prefix)
        && writer.append(`${JSON.stringify("…")}: ${JSON.stringify(BOUNDED_JSON_TRUNCATION)}`)
      ) {
        count += 1;
      } else {
        writer.rollback(markerMark);
      }
    }
    if (!writer.append(count > 0 ? `\n${jsonIndent(depth)}}` : "}")) {
      writer.rollback(mark);
      return false;
    }
    return true;
  } finally {
    active.delete(object);
  }
}

function boundedPrettyJson(value: unknown): string {
  const writer = new BoundedJsonWriter(BOUNDED_JSON_BUDGET);
  if (!writeBoundedJsonValue(writer, value, 0, new WeakSet<object>())) {
    return JSON.stringify({ "…": BOUNDED_JSON_TRUNCATION });
  }
  return writer.text();
}

export interface ToolOutputPreview {
  /** The card body — human-readable, never a raw JSON envelope. */
  readonly output: string;
  /** The full pretty receipt for `/verbose`. Absent when `output` already IS the raw text. */
  readonly raw?: string;
}

function cap(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}\n…(truncated)` : value;
}

/** A unified-diff string an edit tool stashed in `result.content.evidence.diff` (UI-G5), if present. */
export function evidenceDiff(content: unknown): string | undefined {
  if (typeof content !== "object" || content === null) { return undefined; }
  const ev = (content as { evidence?: unknown }).evidence;
  if (typeof ev !== "object" || ev === null) { return undefined; }
  const diff = (ev as { diff?: unknown }).diff;
  return typeof diff === "string" && diff.length > 0 ? diff : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The tool result's presentation for the card (ST2c): error when failed, else a human summary of its
 * content, plus the raw receipt for `/verbose`.
 *
 * An edit tool's unified diff (evidence.diff) is preferred and passed through VERBATIM so the card
 * renders a clean diff (UI-G5/ST12) and `filesTouchedInDiffs` can still read `tool.output` as a diff.
 */
export function previewToolResult(result: ToolResult, summary?: string): ToolOutputPreview {
  if (result.ok === false && result.metadata?.toolWithdrawn === true && result.error === "tool withdrawn") {
    return { output: `Tool ${safeTuiText(result.name)}: tool withdrawn. Check /mcp or /tools before retrying.` };
  }
  if (result.ok === false && typeof result.error === "string" && result.error.length > 0) {
    // Core uses runtimeToolDenied for both deniedTools and allowlist exclusions. The reason distinguishes them.
    if (result.metadata != null && ownField(result.metadata, "runtimeToolDenied") === true && result.error.endsWith(" (not in its runtime tool allowlist).")) {
      const notInSession = toolAllowlistRefusal(result.name, result.error);
      const name = safeTuiDetailText(result.name), detail = safeTuiDetailText(result.error);
      return { output: [
        `Tool ${name} was not allowed in this run — the runtime tool allowlist excluded it.${notInSession === undefined ? "" : ` [${notInSession.code}]`} [TUI-TOOL-008]`,
        notInSession === undefined ? detail : `${notInSession.cause} (${detail})`,
        notInSession !== undefined && result.name === "load_skill" ? `Next: ${notInSession.next}` : `Type /tools to see the session's tool inventory, then ask for the task using a tool this run permits.${notInSession === undefined ? "" : ` Next: ${notInSession.next}`}`
      ].join("\n") };
    }
    // The CAUSE is in hand and must be rendered. Dropping it left every failed tool reading
    // "Tool X couldn't complete. [TUI-TOOL-001] Check the connection and configuration, then retry." — the
    // same eleven words whether the selector was wrong, the site served a CAPTCHA, or the browser had died.
    // The model already receives `result.error` verbatim on the tool result, so withholding it from the
    // transcript only blinded the operator and every offline analysis of a run. `safeTuiError` applies the
    // same redaction + one-line cap to the cause that this module applies to all other external text.
    // GATE-CT-009 — a decline and a skip are not failures; they get their own card and their own
    // next step. Everything else keeps the failure card byte-identical.
    const notRun = formatTuiToolNotRun(result.name, result.error, result.content);
    if (notRun !== undefined) {
      return { output: notRun };
    }
    if (result.error.startsWith(NO_INTERACTIVE_CHANNEL_REFUSAL) && isJsonObject(result.content) && ownField(result.content, "approval") === "rejected") {
      return { output: safeTuiText(result.error) };
    }
    return { output: safeTuiError("TUI-TOOL-001", `Tool ${result.name}`, result.error) };
  }
  const content = result.content;
  if (content === undefined || content === null) { return { output: "" }; }
  const diff = evidenceDiff(content);
  if (diff !== undefined) {
    return { output: cap(safeTuiText(diff), OUTPUT_MAX_CHARS) };
  }
  if (typeof content === "string") {
    // A STRING that is actually an Omega envelope (managed lane, some adapters) used to be capped
    // first. The 4000-char slice broke JSON.parse in every presenter and dumped the wall. Reduce
    // the VALUE before any cap; a markerless JSON DOCUMENT stays verbatim (toolCardBody).
    const trimmed = content.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        const asCard = toolCardBody(content, summary);
        if (asCard.condensed || isOmegaWireEnvelope(content)) {
          // Named presenters (memory_status board, stdout, …) live on toolResultBody. Using the
          // string-card outline here turned a managed-lane status receipt into `ok: true\nprotocol:`.
          const taskTree = taskTreeResultPresentation(result.name, parsed, result.ok !== false);
          const body = taskTree?.detail ?? toolResultBody(result.name, parsed, summary).text;
          const raw = cap(safeTuiText(content), RAW_MAX_CHARS);
          const output = cap(safeTuiText(body), OUTPUT_MAX_CHARS);
          return { output: output.length > 0 ? output : raw, raw };
        }
      } catch {
        // Invalid JSON — fall through to the plain-string cap.
      }
    }
    return { output: cap(safeTuiText(content), OUTPUT_MAX_CHARS) };
  }
  // STRUCTURED content: summarise the VALUE (no cap in play), then cap the prose.
  const taskTree = taskTreeResultPresentation(result.name, content, result.ok !== false);
  const body = taskTree?.detail ?? toolResultBody(result.name, content, summary).text;
  const rawPretty = (() => {
    try { return boundedPrettyJson(content); } catch { return String(content); }
  })();
  const raw = cap(safeTuiText(rawPretty), RAW_MAX_CHARS);
  const output = cap(safeTuiText(body), OUTPUT_MAX_CHARS);
  // Never emit an empty body when a receipt exists — the raw stays reachable through `/verbose`.
  return { output: output.length > 0 ? output : raw, raw };
}

/** Back-compatible single-string preview (the card body only). */
export function previewToolOutput(result: ToolResult, summary?: string): string {
  return previewToolResult(result, summary).output;
}

/** Exposed for the status-board presenter: is this receipt still parseable structure? */
export function parseReceipt(raw: string): JsonObject | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) { return undefined; }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
