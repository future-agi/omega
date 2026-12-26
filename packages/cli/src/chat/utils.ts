import type { JsonObject, JsonValue, ModelStreamEvent, RunOutput } from "@omega/core";
import { ownField } from "../own-fields.js";
import type { ChatCommandIo } from "./types.js";

export function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index >= 0) {
    const value = args[index + 1];
    return value !== undefined && !value.startsWith("--") ? value : undefined;
  }
  const inline = args.find((arg) => arg.startsWith(`${flag}=`));
  const inlineValue = inline?.slice(flag.length + 1);
  return inlineValue !== undefined && !inlineValue.startsWith("--") ? inlineValue : undefined;
}

export function numericValueAfter(args: readonly string[], flag: string): number | undefined {
  const raw = valueAfter(args, flag);
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

export function writeOut(io: ChatCommandIo, value: string): void {
  // The first screen of a chat that still starts takes it above its box (first-screen.ts puts itself there).
  const screen =
    io.stdout === undefined
      ? (ownField(globalThis, Symbol.for("omega.chat.first-screen")) as
          | { readonly say: (text: string) => void }
          | undefined)
      : undefined;
  if (screen !== undefined) screen.say(value);
  else (io.stdout ?? process.stdout).write(value);
}

/**
 * {@link writeOut} for output that holds text of an agent, a model or a project's file and none of Omega's own colors: the terminal gets it
 * without control characters. A JSON record, which starts with a brace, escapes them itself and stays as it is.
 */
export function writePlainOut(io: ChatCommandIo, value: string): void {
  writeOut(io, value.startsWith("{") ? value : sanitizeExternalTerminalText(value));
}

/**
 * What Omega says beside an answer of the line chat: a helper that ended, work that an earlier chat left behind, a hook that
 * did not run. Such a line comes when it is ready, so it could fall behind the last word of an answer, in the same row. Here
 * all of them wait for the end of the answer. Where a script reads the answer (a pipe, `-p`, `--json`), they go to stderr.
 */
export interface BesideAnswer {
  /** Said at once while nothing is answered, otherwise after the answer, on rows of its own. */
  readonly say: (text: string) => void;
  /** From here on the screen belongs to the answer. */
  readonly begins: () => void;
  readonly ended: () => void;
}

/** `isRead`: a person reads this chat on a screen. */
export function createBesideAnswer(io: ChatCommandIo, isRead: boolean): BesideAnswer {
  const asRows = (text: string): string => (text.endsWith("\n") ? text : `${text}\n`);
  const toStderr = (text: string): void => void (io.stderr ?? process.stderr).write(asRows(text));
  const write = (text: string): void => (isRead ? writeOut(io, asRows(text)) : toStderr(text));
  const held: string[] = [];
  /** Omega can end in the middle of an answer. What waits must not be lost then: it can say where a helper's work lies. */
  const sayAtExit = (): void => held.splice(0).forEach(toStderr);
  let isAnswering = false;
  return {
    say: (text) => {
      if (!isRead || !isAnswering) return write(text);
      if (held.push(text) === 1) process.once("exit", sayAtExit);
    },
    begins: () => {
      isAnswering = true;
    },
    ended: () => {
      isAnswering = false;
      process.off("exit", sayAtExit);
      held.splice(0).forEach(write);
    },
  };
}

export function contentToText(content: ModelStreamEvent["content"] | RunOutput["content"]): string {
  if (content === undefined) {
    return "";
  }
  if (typeof content === "string") {
    return content;
  }
  return content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

export function commandLineFromArgs(args: JsonObject, preserveWhitespace = false): string {
  const command = stringArg(args, "command") ?? "";
  const list = args.args;
  const tail = Array.isArray(list) ? list.filter((value): value is string => typeof value === "string") : [];
  const raw = [command, ...tail].join(" ");
  return preserveWhitespace ? raw : raw.trim();
}

export function stringArg(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" ? value : undefined;
}

export function isJsonObject(value: JsonValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function numberField(content: JsonObject, key: string): number | undefined {
  const value = content[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function stringField(content: JsonObject, key: string): string | undefined {
  const value = content[key];
  return typeof value === "string" ? value : undefined;
}

/** The file's content after a `file_write`: the content, or for `mode: "append"` the current text plus it. */
export function fileWriteResult(args: unknown, current: string | null): string {
  const content = ownField(args, "content");
  const text = typeof content === "string" ? content : "";
  return ownField(args, "mode") === "append" ? (current ?? "") + text : text;
}

/** A file's text, and its bytes when they are not that text in UTF-8. */
export function textAndBytes(bytes: Uint8Array): { readonly text: string; readonly bytes?: Uint8Array } {
  const text = Buffer.from(bytes).toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) ? { text } : { text, bytes };
}

export function countLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

export function excerptLines(text: string | undefined, max: number): string {
  if (!text) {
    return "";
  }
  const lines = text.split("\n").filter((line) => line.length > 0);
  if (lines.length <= max) {
    return lines.join("\n");
  }
  return [...lines.slice(0, max), `…  (${lines.length - max} lines hidden — /verbose to expand)`].join("\n");
}

/** At most `maxChars` units of `value`, with an ellipsis when cut. An emoji, a flag or an accented letter is never cut in half. */
export function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const characters = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const end = characters.segment(value.slice(0, maxChars + 1)).containing(maxChars)?.index ?? maxChars;
  return `${value.slice(0, end)}…`;
}

export function requiredStringArg(input: JsonObject, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Expected non-empty string field: ${key}`);
  }
  return value;
}

export function optionalStringArg(input: JsonObject, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function optionalNumberArg(input: JsonObject, key: string): number | undefined {
  const value = input[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function boundedHits(value: number | undefined): number {
  const fallback = 200;
  if (value === undefined) {
    return fallback;
  }
  const parsed = Math.trunc(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.max(1, Math.min(parsed, 1000));
}

export function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function deriveCognitionSignal(input: string): { readonly novelty: number; readonly risk: "low" | "medium" | "high" | "irreversible" } {
  const lower = input.toLowerCase();
  const exploratory = /\?|create|build|design|plan|new |novel|unknown|never|explore/.test(lower);
  const long = input.length > 80;
  const novelty = exploratory || long ? 0.75 : 0.3;
  const risky = /\bforce\b|rm\b|delete\b|drop\b|destroy\b|wipe\b|overwrite\b|truncate\b/.test(lower);
  const risk = risky ? "high" : "low";
  return { novelty, risk };
}
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
