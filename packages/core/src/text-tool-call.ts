/**
 * Tool calls as models really write them: a call sent as answer text, arguments that are not valid JSON, and argument
 * names Omega does not use. One module, because `omega --help` loads each file of this package.
 */
import { ownField } from "./own-fields.js";
import type { JsonObject, JsonValue, ModelResponse, ToolDefinition } from "./types.js";

// A call written as text

/**
 * A tool call that a model wrote as answer text instead of sending it through the provider's tool-call field.
 *
 * Such text is never run: the runtime tells the model what happened and asks it to send the call properly, at most
 * {@link TEXT_TOOL_CALL_RETRIES} times in a row; a proper call starts the count again. A tag alone is not a call, because
 * an answer may well explain `<tool_call>` or `<invoke>`: the text right after it has to hold a call, that is a name with
 * its arguments; `<function=shell></function>` has none. Text in a code fence or a code span is an example. JSON without a tag counts only when it ends the
 * message and names a tool the request offered.
 */

/** How often the runtime asks for the same call again before a proper call arrives. */
export const TEXT_TOOL_CALL_RETRIES = 2;

/** Set by a provider on a reply from which it took tool-call markup out of the answer text. */
export const TEXT_TOOL_CALL_METADATA: JsonObject = { textToolCall: true };

export const TEXT_TOOL_CALL_CORRECTION =
  "Your previous message wrote a tool call as text, so nothing was run. Send the call through the tool-calling " +
  "interface now, with its arguments as one JSON object. If you did not mean to call a tool, reply with your answer in plain words.";

const MAX_JSON_CHARS = 65_536;

/** Tags that stand before a call: JSON, or a name with its arguments. */
const CALL_TAGS = [
  "<tool_call>",
  "<tool_calls>",
  "<function_call>",
  "<function_calls>",
  "<|tool_call|>",
  "<|tool_call_begin|>",
  "[TOOL_CALLS]",
  "<｜tool▁call▁begin｜>",
] as const;

/** What stands between a name and its arguments in the shapes that write the name bare. */
const ARGUMENTS_AFTER_NAME = [
  "{",
  "[ARGS]",
  "<arg_key>",
  "<｜tool▁sep｜>",
  "<|tool_call_argument_begin|>",
] as const;

export function isTextToolCallResponse(response: ModelResponse): boolean {
  const metadata = response.metadata;
  return (
    typeof metadata === "object" && metadata !== null && ownField(metadata, "textToolCall") === true
  );
}

type Names = ReadonlySet<string> | undefined;

/** Whether `value` is a call or a list of calls: a name (one of `offered`, when given) with its arguments. */
function isCall(value: unknown, offered: Names): boolean {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.length > 0 && value.every((item) => isCall(item, offered));
  const call = value as Record<string, unknown>;
  const inner = ownField(call, "function");
  if (inner !== null && typeof inner === "object") return isCall(inner, offered);
  const name = ownField(call, "name") ?? ownField(call, "tool") ?? inner;
  if (typeof name !== "string" || (offered !== undefined && !offered.has(name))) return false;
  const args =
    ownField(call, "arguments") ?? ownField(call, "parameters") ?? ownField(call, "input");
  return typeof args === "string" || (args !== null && typeof args === "object");
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return repairToolArgumentsText(text);
  }
}

/** The object or array `text` starts with, up to its closing bracket; `undefined` when it does not close. */
function leadingJson(text: string): string | undefined {
  let depth = 0;
  let quoted = false;
  const end = Math.min(text.length, MAX_JSON_CHARS);
  for (let at = 0; at < end; at += 1) {
    const char = text[at]!;
    if (quoted) {
      if (char === "\\") at += 1;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) return text.slice(0, at + 1);
    }
  }
  return undefined;
}

function isNameChar(char: string | undefined): boolean {
  if (char === undefined) return false;
  const letter = (char >= "a" && char <= "z") || (char >= "A" && char <= "Z");
  return letter || (char >= "0" && char <= "9") || "_.-:".includes(char);
}

/** Whether the text right after one of {@link CALL_TAGS} is a call. */
function holdsCall(after: string, offered: ReadonlySet<string>): boolean {
  let text = after.trimStart();
  if (text.startsWith("{") || text.startsWith("[")) {
    const json = leadingJson(text);
    if (json !== undefined) return isCall(parsedJson(json), undefined);
    // A call that lost its last bracket is still a call when it names an offered tool.
    const head = text.slice(0, 400).split(/\s+/u).join("");
    return [...offered].some((name) => head.includes(`"name":"${name}"`));
  }
  if (text.startsWith("function<｜tool▁sep｜>")) text = text.slice("function<｜tool▁sep｜>".length);
  let end = 0;
  while (isNameChar(text[end])) end += 1;
  let name = text.slice(0, end);
  if (name.startsWith("functions.")) name = name.slice("functions.".length);
  const counter = name.indexOf(":");
  if (counter >= 0) name = name.slice(0, counter);
  if (!offered.has(name)) return false;
  const rest = text.slice(end).trimStart();
  return rest.startsWith("```json") || ARGUMENTS_AFTER_NAME.some((mark) => rest.startsWith(mark));
}

/** Whether a call opened with its name in the tag (`<function=x>`, `<invoke name="x">`) goes on with its arguments. */
function opensNamedCall(after: string, tagEnd: string, offered: ReadonlySet<string>): boolean {
  const end = after.indexOf(tagEnd);
  if (end <= 0) return false;
  const name = after.slice(0, end).trim();
  const rest = after.slice(end + tagEnd.length).trimStart();
  if (rest.startsWith("<parameter")) return true;
  return offered.has(name) && rest.startsWith("{");
}

/** The start and end of every code fence and code span. */
function codeRanges(text: string): readonly (readonly [number, number])[] {
  const ranges: [number, number][] = [];
  let fence: number | undefined;
  let at = 0;
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("```")) {
      if (fence === undefined) fence = at;
      else {
        ranges.push([fence, at + line.length]);
        fence = undefined;
      }
    } else if (fence === undefined) {
      let open = line.indexOf("`");
      while (open >= 0) {
        const close = line.indexOf("`", open + 1);
        if (close < 0) break;
        ranges.push([at + open, at + close]);
        open = line.indexOf("`", close + 1);
      }
    }
    at += line.length + 1;
  }
  if (fence !== undefined) ranges.push([fence, text.length]);
  return ranges;
}

function hasTaggedCall(text: string, offered: ReadonlySet<string>): boolean {
  const code = codeRanges(text);
  const found = (tag: string, isCallAfter: (after: string) => boolean): boolean => {
    for (let at = text.indexOf(tag); at >= 0; at = text.indexOf(tag, at + tag.length)) {
      const inCode = code.some(([start, end]) => at >= start && at <= end);
      if (!inCode && isCallAfter(text.slice(at + tag.length))) return true;
    }
    return false;
  };
  return (
    CALL_TAGS.some((tag) => found(tag, (after) => holdsCall(after, offered))) ||
    found("<function=", (after) => opensNamedCall(after, ">", offered)) ||
    found('<invoke name="', (after) => opensNamedCall(after, '">', offered))
  );
}

/** The JSON that ends the message: the last code fence, or the text from the first line that opens an object or array. */
function trailingJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.endsWith("```")) {
    const open = trimmed.lastIndexOf("```", trimmed.length - 4);
    const line = open < 0 ? -1 : trimmed.indexOf("\n", open);
    if (line < 0) return undefined;
    const body = trimmed.slice(line + 1, -3);
    return body.length > MAX_JSON_CHARS ? undefined : parsedJson(body.trim());
  }
  if (!trimmed.endsWith("}") && !trimmed.endsWith("]")) return undefined;
  let start = 0;
  for (const line of trimmed.split("\n")) {
    if (line.startsWith("{") || line.startsWith("[")) {
      return trimmed.length - start > MAX_JSON_CHARS ? undefined : parsedJson(trimmed.slice(start));
    }
    start += line.length + 1;
  }
  return undefined;
}

/** DeepSeek's own tags (`<｜DSML｜invoke name="x">`) without their mark, so that they read like the plain ones. */
function withoutMark(text: string): string {
  let plain = text;
  for (const bar of ["｜", "|"]) {
    plain = plain.replaceAll(`<${bar}DSML${bar}`, "<").replaceAll(`</${bar}DSML${bar}`, "</");
  }
  return plain;
}

/** True when `content` holds a call to a tool that was written as text. */
export function isTextToolCall(content: unknown, offeredTools: readonly string[]): boolean {
  if (typeof content !== "string" || offeredTools.length === 0) return false;
  const offered = new Set(offeredTools.flatMap((name) => [name, name.replaceAll(".", "_")]));
  return hasTaggedCall(withoutMark(content), offered) || isCall(trailingJson(content), offered);
}

// Arguments that are not valid JSON

/**
 * One deterministic repair of a tool call's argument text that is not valid JSON.
 *
 * It changes only what has a single reading: a comma before a closing bracket, a typographic quote used as a string
 * delimiter, a raw control character inside a string, a backslash that starts no JSON escape before a letter or a
 * pattern character, and one code fence around the whole text. It never closes a string, an array or an object: text
 * that was cut off stays an error, because running half a command is worse than asking for it again. Anything it is
 * not sure of (a `\'` or `\$`, a quote inside a typographic string) is refused. So is a string that holds a stray
 * backslash beside a `\b`, `\f`, `\n`, `\r` or `\t`: in `\bfoo\d+` and `C:\new\docs` the writer escaped nothing, so the
 * first one is a word boundary or a folder and not the control character JSON would read.
 *
 * The caller checks the result against the tool's own schema and otherwise keeps the original error.
 */
/** Argument text longer than this is not repaired. */
export const TOOL_ARGUMENT_REPAIR_MAX_CHARS = 262_144;

const OPEN_QUOTES = "“„‟";
const CLOSE_QUOTES = "”“‟";
const JSON_ESCAPES = '"\\/bfnrt';
/** The escapes that JSON reads as a control character. */
const CONTROL_ESCAPES = "bfnrt";
/** After a backslash these have no JSON meaning, and the backslash is part of the value (`\d`, `\.`, `\(`). */
const LITERAL_BACKSLASH_BEFORE = ".()[]{}*+?|^-";

function isAsciiLetter(char: string): boolean {
  return (char >= "a" && char <= "z") || (char >= "A" && char <= "Z");
}

function isHex4(text: string): boolean {
  if (text.length !== 4) return false;
  for (const char of text) {
    if (
      !(
        (char >= "0" && char <= "9") ||
        (char >= "a" && char <= "f") ||
        (char >= "A" && char <= "F")
      )
    )
      return false;
  }
  return true;
}

function controlEscape(char: string): string {
  if (char === "\n") return "\\n";
  if (char === "\r") return "\\r";
  if (char === "\t") return "\\t";
  return `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

/** The text inside one code fence that wraps all of it, else the text itself. */
function withoutFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```") || !trimmed.endsWith("```") || trimmed.length < 7) return trimmed;
  const firstLine = trimmed.indexOf("\n");
  if (firstLine < 0) return trimmed;
  const info = trimmed.slice(3, firstLine).trim().toLowerCase();
  if (info !== "" && info !== "json") return trimmed;
  const body = trimmed.slice(firstLine + 1, -3);
  return body.includes("```") ? trimmed : body.trim();
}

/** The repaired text, or `undefined` when the text has a fault that has more than one reading. */
function repairedText(source: string): string | undefined {
  let out = "";
  let at = 0;
  while (at < source.length) {
    const char = source[at]!;
    const typographic = OPEN_QUOTES.includes(char);
    if (char === '"' || typographic) {
      out += '"';
      at += 1;
      let closed = false;
      let strayBackslash = false;
      let controlCharacter = false;
      while (at < source.length) {
        const inner = source[at]!;
        if (typographic ? CLOSE_QUOTES.includes(inner) : inner === '"') {
          closed = true;
          at += 1;
          break;
        }
        if (inner === '"') return undefined;
        if (inner === "\\") {
          const next = source[at + 1];
          if (next === undefined) return undefined;
          if (JSON_ESCAPES.includes(next)) {
            out += inner + next;
            if (CONTROL_ESCAPES.includes(next)) controlCharacter = true;
          } else if (next === "u") {
            if (!isHex4(source.slice(at + 2, at + 6))) return undefined;
            out += "\\u";
          } else if (isAsciiLetter(next) || LITERAL_BACKSLASH_BEFORE.includes(next)) {
            out += `\\\\${next}`;
            strayBackslash = true;
          } else {
            return undefined;
          }
          at += 2;
          continue;
        }
        out += inner < " " ? controlEscape(inner) : inner;
        at += 1;
      }
      if (!closed || (strayBackslash && controlCharacter)) return undefined;
      out += '"';
      continue;
    }
    if (char === ",") {
      let next = at + 1;
      while (next < source.length && " \t\r\n".includes(source[next]!)) next += 1;
      if (source[next] === "}" || source[next] === "]") {
        at += 1;
        continue;
      }
    }
    out += char;
    at += 1;
  }
  return out;
}

/** The JSON object `text` holds after the repair, or `undefined` when there is none. Valid JSON is not repaired. */
export function repairToolArgumentsText(text: string): JsonObject | undefined {
  if (text.length > TOOL_ARGUMENT_REPAIR_MAX_CHARS) return undefined;
  const candidate = repairedText(withoutFence(text));
  if (candidate === undefined) return undefined;
  try {
    const parsed = JSON.parse(candidate) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as JsonObject)
      : undefined;
  } catch {
    return undefined;
  }
}

// Argument names

/**
 * Argument names that models often send for Omega's own tools and that can mean only one thing.
 *
 * A name is mapped only when the tool's schema declares the target and not the name that was sent, and when the call
 * does not hold the target as well. Names whose value could mean two things are not here: `timeout` (seconds or
 * milliseconds), `line` and `lines`, `text` and `data`, `old` and `new`. Those are still refused with the parameter list.
 */
const PATH_NAMES: readonly (readonly [string, string])[] = [
  ["file_path", "path"],
  ["filePath", "path"],
  ["filename", "path"],
  ["absolute_path", "path"],
];
const EDIT_NAMES: readonly (readonly [string, string])[] = [
  ["old_string", "oldString"],
  ["old_str", "oldString"],
  ["new_string", "newString"],
  ["new_str", "newString"],
];

const ALIASES: ReadonlyMap<string, readonly (readonly [string, string])[]> = new Map([
  ["shell", [["cmd", "command"]]],
  ["terminal_exec", [["cmd", "command"]]],
  ["file_read", PATH_NAMES],
  ["view_image", PATH_NAMES],
  ["file_write", [...PATH_NAMES, ["contents", "content"]]],
  ["edit_file", [...PATH_NAMES, ...EDIT_NAMES]],
]);

function schemaProperties(schema: unknown): object | undefined {
  if (schema === null || typeof schema !== "object") return undefined;
  const properties = ownField(schema as Record<string, unknown>, "properties");
  return properties !== null && typeof properties === "object" ? properties : undefined;
}

function renamed(
  args: JsonObject,
  names: readonly (readonly [string, string])[],
  properties: object,
): JsonObject {
  const moves = new Map<string, string>();
  const targets = new Set<string>();
  for (const [from, to] of names) {
    if (
      !Object.hasOwn(args, from) ||
      Object.hasOwn(properties, from) ||
      !Object.hasOwn(properties, to)
    )
      continue;
    // Two names for one argument: which one was meant is not known.
    if (Object.hasOwn(args, to) || targets.has(to)) return args;
    moves.set(from, to);
    targets.add(to);
  }
  if (moves.size === 0) return args;
  return Object.fromEntries(
    Object.entries(args).map(([key, value]) => [moves.get(key) ?? key, value]),
  );
}

/** `args` with the known names replaced by the ones `schema` declares; the same object when nothing changes. */
export function canonicalToolArguments(
  toolName: string,
  args: JsonObject,
  schema: unknown,
): JsonObject {
  const names = ALIASES.get(toolName);
  const properties = names === undefined ? undefined : schemaProperties(schema);
  if (names === undefined || properties === undefined) return args;
  const out = renamed(args, names, properties);
  if (toolName !== "edit_file" || !Object.hasOwn(out, "edits") || !Array.isArray(out.edits))
    return out;
  const edits = ownField(properties as Record<string, unknown>, "edits");
  const items =
    edits !== null && typeof edits === "object"
      ? ownField(edits as Record<string, unknown>, "items")
      : undefined;
  const itemProperties = schemaProperties(items);
  if (itemProperties === undefined) return out;
  let changed = false;
  const mapped = (out.edits as readonly JsonValue[]).map((item): JsonValue => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
    const next = renamed(item as JsonObject, EDIT_NAMES, itemProperties);
    if (next !== item) changed = true;
    return next;
  });
  return changed ? { ...out, edits: mapped } : out;
}

/**
 * `response` with each tool call's arguments under the names its tool declares. The runtime applies it when it accepts
 * the reply, so the approval gate, the middleware, the transcript and the tool all see the same arguments. The same
 * object comes back when nothing changes.
 */
export interface CanonicalToolArgumentsOptions {
  /** Tool names whose original argument keys must reach strict validation unchanged. */
  readonly preserveAliasesFor?: ReadonlySet<string>;
}

export function withCanonicalToolArguments(
  response: ModelResponse,
  toolNamed: (name: string) => Pick<ToolDefinition, "inputSchema"> | undefined,
  options: CanonicalToolArgumentsOptions = {},
): ModelResponse {
  const calls = response.toolCalls;
  if (!Array.isArray(calls) || calls.length === 0) return response;
  let changed = false;
  const next = calls.map((call) => {
    if (
      call.argumentsError !== undefined ||
      !ALIASES.has(call.name) ||
      options.preserveAliasesFor?.has(call.name) === true
    )
      return call;
    const args = canonicalToolArguments(
      call.name,
      call.arguments,
      toolNamed(call.name)?.inputSchema,
    );
    if (args === call.arguments) return call;
    changed = true;
    return { ...call, arguments: args };
  });
  return changed ? { ...response, toolCalls: next } : response;
}
