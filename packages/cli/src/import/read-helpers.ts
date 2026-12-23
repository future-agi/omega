/**
 * LOCAL-AGENT IMPORT — shared read/normalize helpers for the per-agent readers.
 *
 * All reads go through the injected {@link ScanFs} port (read-only, never throws). These helpers keep
 * each reader small and single-concern: JSON parsing that tolerates junk, and instruction-file
 * normalization that mirrors `chat/project-instructions.ts` (normalized newlines, trimmed, non-empty).
 */
import path from "node:path";
import type { ScanFs } from "./scan-fs.js";
import type { ImportedInstruction } from "./types.js";

/**
 * Read a settings file the way the editors that own it do: `//` and `/* *\/` comments and a comma before a closing
 * bracket are allowed. Both are blanked in place, so a position in the result is a position in the file.
 */
export function parseSettingsJson(raw: string): unknown {
  let text = "";
  let comma = -1;
  for (let i = 0; i < raw.length; ) {
    const c = raw[i]!;
    let end = i + 1;
    let blank = false;
    if (c === '"') {
      while (end < raw.length && raw[end] !== '"' && raw[end] !== "\n") end += raw[end] === "\\" ? 2 : 1;
      end += 1;
    } else if (c === "/" && raw[i + 1] === "/") {
      while (end < raw.length && raw[end] !== "\n") end += 1;
      blank = true;
    } else if (c === "/" && raw[i + 1] === "*") {
      const close = raw.indexOf("*/", i + 2);
      end = close < 0 ? raw.length : close + 2;
      blank = true;
    }
    const piece = raw.slice(i, end);
    if ((c === "}" || c === "]") && comma >= 0) text = `${text.slice(0, comma)} ${text.slice(comma + 1)}`;
    if (c === ",") comma = text.length;
    else if (!blank && piece.trim() !== "") comma = -1;
    text += blank ? piece.replace(/[^\r\n]/g, " ") : piece;
    i = end;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new SettingsJsonError(text, firstJsonFault(text));
  }
}

/** Says where a settings file stops being JSON; never quotes the file, which can hold keys. */
export class SettingsJsonError extends Error {
  constructor(text: string, at: number) {
    const before = text.slice(0, at).split("\n");
    super(`not valid JSON at line ${before.length}, column ${before[before.length - 1]!.length + 1}`);
    this.name = "SettingsJsonError";
  }
}

/** Offset of the first character that no JSON document can have there. */
function firstJsonFault(text: string): number {
  let at = 0;
  const space = (): void => { while (/[ \t\r\n]/.test(text[at] ?? "")) at += 1; };
  const token = (pattern: RegExp): boolean => {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (found === null) return false;
    at += found[0].length;
    return true;
  };
  const string = (): boolean => token(/"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y);
  const value = (): boolean => {
    space();
    const open = text[at];
    if (open !== "{" && open !== "[") return string() || token(/(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?![\w.])/y);
    const close = open === "{" ? "}" : "]";
    at += 1;
    space();
    if (text[at] === close) { at += 1; return true; }
    for (;;) {
      space();
      if (open === "{") {
        if (!string()) return false;
        space();
        if (text[at] !== ":") return false;
        at += 1;
      }
      if (!value()) return false;
      space();
      if (text[at] === close) { at += 1; return true; }
      if (text[at] !== ",") return false;
      at += 1;
    }
  };
  if (value()) space();
  return at;
}

/** Parse a JSON file through the port: undefined when missing, and undefined plus one line in `warnings` when broken. */
export function readJsonFile(fs: ScanFs, filePath: string, warnings: string[] = []): unknown {
  const raw = fs.readFile(filePath);
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  try {
    return parseSettingsJson(raw);
  } catch (error) {
    warnings.push(`${filePath} was not read: ${error instanceof SettingsJsonError ? error.message : "not valid JSON"}. Correct it, then import again.`);
    return undefined;
  }
}

/** Trim + normalize newlines; mirrors project-instructions.ts so imported blocks read identically. */
export function normalizeInstructionText(value: string): string {
  return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

/**
 * Read one instruction file into a normalized `ImportedInstruction`, or undefined when missing/empty.
 * `sourcePath` is the label recorded for the reversible block (kept relative to the config home when
 * possible so a receipt reads cleanly).
 */
export function readInstructionFile(
  fs: ScanFs,
  absPath: string,
  sourcePath: string
): ImportedInstruction | undefined {
  const raw = fs.readFile(absPath);
  if (raw === undefined) {
    return undefined;
  }
  const content = normalizeInstructionText(raw);
  if (content.length === 0) {
    return undefined;
  }
  return {
    name: sourcePath.replace(/[/\\]/g, "-"),
    sourcePath,
    content,
    chars: content.length
  };
}

/** Count `*.md` custom-subagent definition files in a directory (e.g. `~/.claude/agents`). */
export function countAgentDefinitionFiles(fs: ScanFs, dir: string): number {
  if (!fs.isDirectory(dir)) {
    return 0;
  }
  let count = 0;
  for (const name of fs.readDir(dir)) {
    if (name.toLowerCase().endsWith(".md") && fs.isFile(path.join(dir, name))) {
      count += 1;
    }
  }
  return count;
}
