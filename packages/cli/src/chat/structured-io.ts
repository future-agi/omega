import { parseJsonText, readTextFileSync } from "../json-file.js";
import path from "node:path";
import { cutForDisplay } from "../display-cut.js";
import { maskKnownValues } from "../environment-variable-name.js";
import { schemaErrorsOf1x } from "./output-schema-1x.js";
import { type OutputJsonSchema, compileOutputSchema, namedSchemaErrors } from "./output-schema.js";
import { printableLine } from "./terminal-text-sanitizer.js";

export type ChatInputFormat = "text" | "jsonl";

function own(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function readFlagValue(
  args: readonly string[],
  flag: string,
): { readonly present: boolean; readonly value?: string } {
  let present = false;
  let value: string | undefined;
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === flag) {
      present = true;
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        value = next;
        i += 1;
      } else {
        value = undefined;
      }
    } else if (token.startsWith(prefix)) {
      present = true;
      value = token.slice(prefix.length);
    }
  }
  return { present, ...(value !== undefined ? { value } : {}) };
}

export function parseChatInputFormatFlag(args: readonly string[]): {
  readonly format: ChatInputFormat;
  readonly error?: string;
} {
  const found = readFlagValue(args, "--input-format");
  if (!found.present) return { format: "text" };
  const normalized = found.value?.trim().toLowerCase();
  if (normalized === "text" || normalized === "jsonl") {
    return { format: normalized };
  }
  return {
    format: "text",
    error: `omega chat did not start: --input-format must be "text" or "jsonl" (received ${JSON.stringify(found.value ?? "")}).`,
  };
}

type ParsedJsonlLine =
  | { readonly ok: true; readonly text: string; readonly speaker?: string }
  | { readonly ok: false; readonly error: string };

/** What stderr says once when a line has another speaker's role: its text still goes out as what the user says next. */
export function jsonlSpeakerLine(lineNumber: number, speaker: string): string {
  const role = printableLine(JSON.stringify(cutForDisplay(speaker, 40)));
  return `omega chat: input line ${lineNumber} has the role ${role}, and its text was sent as the user's own, as every line is. Write {"role":"user","content":"..."}. To go on from an earlier conversation, use --session or --continue.\n`;
}

/** Reads one input line. `speaker` is there when the line has a role other than "user". */
export function parseJsonlChatLine(
  rawLine: string,
  lineNumber: number,
): ParsedJsonlLine {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch (err) {
    const detail = err instanceof Error ? err.message : "invalid JSON";
    return { ok: false, error: `Invalid JSONL input on line ${lineNumber}: ${detail}` };
  }
  if (typeof parsed === "string") {
    if (parsed.trim().length === 0) {
      return {
        ok: false,
        error: `Invalid JSONL input on line ${lineNumber}: message text must not be empty.`,
      };
    }
    return { ok: true, text: parsed };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      error: `Invalid JSONL input on line ${lineNumber}: expected a JSON object or string.`,
    };
  }
  const role = own(parsed, "role");
  if (role !== undefined && typeof role !== "string") {
    return {
      ok: false,
      error: `Invalid JSONL input on line ${lineNumber}: role must be a string when present.`,
    };
  }
  const speaker = role === undefined || role.trim().toLowerCase() === "user" ? {} : { speaker: role };
  for (const key of ["content", "input", "prompt", "message", "text"] as const) {
    const value = own(parsed, key);
    if (typeof value === "string") {
      if (value.trim().length === 0) {
        return {
          ok: false,
          error: `Invalid JSONL input on line ${lineNumber}: ${key} must not be empty.`,
        };
      }
      return { ok: true, text: value, ...speaker };
    }
    if (key === "content" && Array.isArray(value)) {
      const parts: string[] = [];
      for (const item of value) {
        const text = own(item, "text");
        if (typeof text === "string") parts.push(text);
        else {
          return {
            ok: false,
            error: `Invalid JSONL input on line ${lineNumber}: content array entries must carry a string text field.`,
          };
        }
      }
      const joined = parts.join("\n");
      if (joined.trim().length === 0) {
        return {
          ok: false,
          error: `Invalid JSONL input on line ${lineNumber}: content blocks must not be empty.`,
        };
      }
      return { ok: true, text: joined, ...speaker };
    }
  }
  return {
    ok: false,
    error: `Invalid JSONL input on line ${lineNumber}: expected a string "content", "input", "prompt", "message", or "text" field.`,
  };
}

export type { OutputJsonSchema } from "./output-schema.js";

export function loadOutputSchemaFlag(
  args: readonly string[],
  baseDir: string,
): {
  readonly schema?: OutputJsonSchema;
  readonly schemaPath?: string;
  readonly error?: string;
  /** What stderr says of the parts that no answer is checked against. */
  readonly notice?: string;
} {
  const found = readFlagValue(args, "--output-schema");
  if (!found.present) return {};
  if (found.value === undefined || found.value.trim().length === 0) {
    return {
      error: "omega chat did not start: --output-schema requires a path to a JSON Schema file.",
    };
  }
  const resolved = path.isAbsolute(found.value) ? found.value : path.resolve(baseDir, found.value);
  let raw: string;
  try {
    raw = readTextFileSync(resolved);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      error: `omega chat did not start: could not read --output-schema file ${resolved} (${detail}).`,
    };
  }
  let parsed: unknown;
  try {
    parsed = parseJsonText(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : "invalid JSON";
    return {
      error: `omega chat did not start: --output-schema file ${resolved} is not valid JSON (${detail}).`,
    };
  }
  if (
    typeof parsed !== "boolean" &&
    (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
  ) {
    return {
      error: `omega chat did not start: --output-schema file ${resolved} must contain a JSON Schema object.`,
    };
  }
  const schema = parsed as OutputJsonSchema;
  const notice = uncheckedSchemaLine(compileOutputSchema(schema).unchecked);
  return { schema, schemaPath: resolved, ...(notice === undefined ? {} : { notice }) };
}

const MOST_NAMED = 5;
function uncheckedSchemaLine(unchecked: readonly string[]): string | undefined {
  if (unchecked.length === 0) return undefined;
  return `omega chat: --output-schema: Omega cannot check ${listed(unchecked)}. The rest of the schema is checked.\n`;
}

/** What stderr says of an answer that is printed although it breaks what 1.9 did not check yet. */
export function brokenSchemaLine(broken: readonly string[]): string {
  return `omega chat: --output-schema: the answer is printed, but it breaks ${listed(broken)}.\n`;
}

function listed(parts: readonly string[]): string {
  const named = parts.slice(0, MOST_NAMED).map((part) => cutForDisplay(printableLine(part), 200));
  const more = parts.length > MOST_NAMED ? `; and ${parts.length - MOST_NAMED} more` : "";
  return `${named.join("; ")}${more}`;
}

export function formatOutputSchemaPromptInstruction(schema: OutputJsonSchema): string {
  return (
    "Output format requirement (--output-schema): reply with ONLY a valid raw JSON value matching this JSON Schema. " +
    "Do not wrap the JSON in markdown code fences or include surrounding prose.\n" +
    JSON.stringify(schema)
  );
}

/** What JSON.parse says of `text`. It quotes a few characters, so it reads the text with known values hidden. */
function jsonProblem(text: string, error: unknown): string {
  const masked = maskKnownValues(text, { isAnswer: true });
  let problem = error;
  if (masked !== text) {
    try {
      JSON.parse(masked);
      problem = undefined;
    } catch (again) {
      problem = again;
    }
  }
  return problem instanceof Error ? problem.message : "invalid JSON";
}

/**
 * What 1.9 refused is refused, also where it misread the schema. `broken` names the rest of what does not fit: the answer
 * counts, and stderr says so.
 */
export function validateJsonAgainstOutputSchema(
  rawText: string,
  schema: OutputJsonSchema,
):
  | { readonly ok: true; readonly value: unknown; readonly broken?: readonly string[] }
  | { readonly ok: false; readonly errors: readonly string[] } {
  const trimmed = rawText.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return { ok: false, errors: [`Output is not valid JSON (${jsonProblem(trimmed, err)}).`] };
  }
  const errors = schemaErrorsOf1x(parsed, schema);
  if (errors.length > 0) return { ok: false, errors };
  const broken = namedSchemaErrors(parsed, schema);
  return broken.length > 0 ? { ok: true, value: parsed, broken } : { ok: true, value: parsed };
}
