// How an answer reads (STUDIO-10X §6.4 item 5, calm rule 12): one concern, pure. An output is shown as what it says,
// never as a runtime record:
//   - a string is text (markdown);
//   - an object with an `answer`, `text`, `content`, `message` or `output` string shows that string, and its other plain
//     fields as a quiet key list under it; a `content` that holds a JSON object is parsed and shown as fields;
//   - an agent step's record (`agentId`, `content`, `toolResults`, ...) shows its content only: its ids, tool results,
//     learning and memory counts are the runtime's, read in Raw;
//   - a tool step's result record shows what the tool returned;
//   - a list of chat messages shows the last assistant message;
//   - content parts that send a file (text parts, and file, image, audio or video parts) show their text and one file
//     each: its name, decoded size and how to open it, not its base64 data;
//   - any other object is a key/value card (two levels, then Show all), and anything else its JSON.
// Nothing here shortens a value: wrapping and "Show all" are the view's (calm rule 15).

import { decidedSentence } from "./decided-sentence.js";
import { formatBytes } from "./SafeText.js";
import { isRecord } from "../util/shared-guards.js";

export type AnswerField = { readonly key: string; readonly value: unknown };

/**
 * A file an answer carries: a `file`, `image`, `audio` or `video` content part (@omega/core's BinaryPart: base64 `data`
 * or a `url`, `mimeType`, `filename`), read for showing. Its data is kept for Open and Download only.
 */
export interface AnswerFile {
  readonly type: "file" | "image" | "audio" | "video";
  /** Its name without characters that change how it reads unseen; undefined when the part names none. */
  readonly name: string | undefined;
  readonly mimeType: string | undefined;
  /** Its size in bytes, decoded from its data; undefined for a file by URL or data that is not base64. */
  readonly bytes: number | undefined;
  /** That size in words ("17 bytes", "2.4 KB"), when it is known. */
  readonly size: string | undefined;
  /** Its base64 data (no `data:` prefix, no spaces), when that is valid base64. */
  readonly data?: string;
  /** Its URL, for a file given by an http or https URL. */
  readonly url?: string;
  /** It carries data that is not base64. */
  readonly unreadable: boolean;
}

export type AnswerShape =
  | { readonly kind: "empty" }
  | { readonly kind: "text"; readonly text: string; readonly fields: readonly AnswerField[]; readonly files?: readonly AnswerFile[] }
  | { readonly kind: "fields"; readonly fields: readonly AnswerField[] }
  | { readonly kind: "json"; readonly value: unknown };

/** Keys whose string is the answer, in the order they are looked for. */
export const ANSWER_KEYS = ["answer", "text", "content", "message", "output"] as const;

/** Keys a runtime record carries that are never part of an answer (calm rules 9 and 12). */
export const RUNTIME_KEYS: ReadonlySet<string> = new Set([
  "id", "agentId", "sessionId", "traceId", "runId", "threadId", "runtimeRunId", "runtimeTraceId", "toolResults", "toolResult",
  "learningItems", "memoriesWritten", "metadata", "usage", "callId", "checkpointId", "approvalId", "resumeKey"
]);


/** A string that holds a JSON object, parsed; undefined for any other string. */
export function parsedObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    const value = JSON.parse(trimmed) as unknown;
    return isRecord(value) ? value : undefined;
  } catch { return undefined; }
}

/** A runtime record of a person's step: a node id with an approval or wait kind, or with the key that resumes it. */
export function isPersonStep(record: Record<string, unknown>): boolean {
  if (typeof record.nodeId !== "string") return false;
  return record.kind === "approval" || record.kind === "wait" || typeof record.resumeKey === "string" || typeof record.approvalId === "string";
}

/**
 * A person's decision as the runtime records it (`{ kind: "approval", nodeId, approvalId, approved, reason, input }`, or a
 * wait's `{ kind: "wait", nodeId, resumeKey, resumed, value }`): its ids and kind are the runtime's, so it reads as the
 * decision itself in plain labels (Approved: yes, Reason, Answer).
 */
function decisionFields(record: Record<string, unknown>): AnswerField[] | undefined {
  const own = (key: string): unknown => (Object.hasOwn(record, key) ? record[key] : undefined);
  const kind = own("kind"), approved = own("approved"), reason = own("reason"), value = own("value");
  if (!isPersonStep(record)) return undefined;
  const fields: AnswerField[] = [];
  if (typeof approved === "boolean") fields.push({ key: "Approved", value: approved ? "yes" : "no" });
  if (typeof reason === "string" && reason.trim() !== "") fields.push({ key: "Reason", value: reason });
  if (kind !== "approval" && value !== undefined && value !== null) fields.push({ key: "Answer", value });
  return fields;
}

/** The plain fields of a record: not runtime keys, not the answer key itself, not undefined. */
function plainFields(record: Record<string, unknown>, except: string | undefined): AnswerField[] {
  return Object.entries(record)
    .filter(([key, value]) => key !== except && !RUNTIME_KEYS.has(key) && value !== undefined && value !== null)
    .map(([key, value]) => ({ key, value }));
}

/** The last assistant message of a list of chat messages, if the value is one. */
function lastAssistant(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length === 0 || !value.every((item) => isRecord(item) && typeof item.role === "string")) return undefined;
  const last = [...value].reverse().find((item) => (item as Record<string, unknown>).role === "assistant") as Record<string, unknown> | undefined;
  return typeof last?.content === "string" ? last.content : undefined;
}

type BinaryPart = Record<string, unknown> & { readonly type: AnswerFile["type"] };
const BINARY_TYPES: ReadonlySet<unknown> = new Set(["file", "image", "audio", "video"]);
const isBinaryPart = (part: unknown): part is BinaryPart =>
  isRecord(part) && BINARY_TYPES.has(part.type) && (typeof part.data === "string" || typeof part.url === "string");
const isTextPart = (part: unknown): part is { readonly type: "text"; readonly text: string } =>
  isRecord(part) && part.type === "text" && typeof part.text === "string";

/** The decoded size of base64 data, or undefined when it is not base64. */
export function base64Bytes(data: string): number | undefined {
  const body = data.replace(/=+$/, "");
  if (data.length - body.length > 2 || body.length % 4 === 1 || !/^[A-Za-z0-9+/]*$/.test(body)) return undefined;
  return Math.floor((body.length * 3) / 4);
}

/** One binary content part as a file to show (a file by URL opens only for http and https). */
function answerFile(part: BinaryPart): AnswerFile {
  const name = typeof part.filename === "string" ? part.filename.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "").trim() : "";
  const data = typeof part.data === "string" ? part.data.replace(/\s+/g, "") : undefined;
  const url = data === undefined && /^https?:\/\//i.test(String(part.url)) ? String(part.url) : undefined;
  const bytes = data === undefined ? undefined : base64Bytes(data);
  return {
    type: part.type, name: name || undefined, mimeType: typeof part.mimeType === "string" ? part.mimeType : undefined, bytes,
    size: bytes === undefined ? undefined : fileSize(bytes), ...(bytes === undefined || data === undefined ? {} : { data }), ...(url === undefined ? {} : { url }),
    unreadable: data !== undefined && bytes === undefined
  };
}

/** Content parts that send a file: text parts and at least one file part, nothing else; undefined for any other value. */
function fileParts(output: unknown): AnswerShape | undefined {
  if (!Array.isArray(output) || !output.some(isBinaryPart) || !output.every((part) => isBinaryPart(part) || isTextPart(part))) return undefined;
  const text = output.filter(isTextPart).map((part) => part.text).join("\n\n");
  return { kind: "text", text, fields: [], files: output.filter(isBinaryPart).map(answerFile) };
}

/** "17 bytes", "2.4 KB", "1.2 MB". */
export function fileSize(bytes: number): string {
  return formatBytes(bytes, bytes === 1 ? "byte" : "bytes");
}

/** A file as one line of text (Copy answer): its name and size. */
export function fileLine(file: AnswerFile): string {
  return `File: ${file.name ?? "Unnamed file"}${file.size === undefined ? "" : ` (${file.size})`}`;
}

export function answerShape(output: unknown): AnswerShape {
  if (output === undefined || output === null || output === "") return { kind: "empty" };
  if (typeof output === "string") {
    const parsed = parsedObject(output);
    return parsed === undefined ? { kind: "text", text: output, fields: [] } : answerShape(parsed);
  }
  const messages = lastAssistant(output);
  if (messages !== undefined) return { kind: "text", text: messages, fields: [] };
  const files = fileParts(output);
  if (files !== undefined) return files;
  if (Array.isArray(output) && output.length > 0 && output.every(isTextPart)) {
    return { kind: "text", text: output.map((part) => part.text).join("\n\n"), fields: [] };
  }
  if (!isRecord(output)) return { kind: "json", value: output };
  // A decided step reads as a sentence (what was chosen or answered), with its labelled fields under it.
  const decided = decidedSentence(output);
  if (decided !== undefined) return { kind: "text", text: decided, fields: decisionFields(output) ?? [] };
  // A tool step's result record ({ id, name, ok, content, metadata }) reads as what the tool returned.
  if (typeof output.name === "string" && typeof output.ok === "boolean" && "content" in output) return answerShape(output.content);
  const decisionOnly = decisionFields(output);
  if (decisionOnly !== undefined) return decisionOnly.length === 0 ? { kind: "empty" } : { kind: "fields", fields: decisionOnly };
  for (const key of ANSWER_KEYS) {
    const value = output[key];
    if (typeof value !== "string") continue;
    const parsed = parsedObject(value);
    if (parsed !== undefined) return { kind: "fields", fields: [...plainFields(parsed, undefined), ...plainFields(output, key)] };
    return value.trim() === "" ? { kind: "empty" } : { kind: "text", text: value, fields: plainFields(output, key) };
  }
  const fields = plainFields(output, undefined);
  return fields.length === 0 ? { kind: "empty" } : { kind: "fields", fields };
}

/** A field value as one line of text: strings as they are, everything else as compact JSON. */
export function fieldText(value: unknown): string {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}

/** An answer as plain text (Copy answer, the decision card's quote). */
export function answerText(shape: AnswerShape): string {
  switch (shape.kind) {
    case "empty": return "";
    case "text": return [...(shape.text === "" && shape.files !== undefined ? [] : [shape.text]),
      ...shape.fields.map((field) => `${field.key}: ${fieldText(field.value)}`), ...(shape.files ?? []).map(fileLine)].join("\n");
    case "fields": return shape.fields.map((field) => `${field.key}: ${fieldText(field.value)}`).join("\n");
    case "json": return fieldText(shape.value);
  }
}
