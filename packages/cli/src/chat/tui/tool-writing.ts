/**
 * What the model writes while it writes a call: a whole file can take minutes, and nobody sees any of it before the call is
 * complete. The JSON of the call is read once, as it comes, and only the path is kept: a file of a megabyte costs no more
 * memory than one of ten lines.
 */
import type { ModelProvider, ModelRequest, ToolCallDelta } from "@omega/core";
import { isFileWriterTool } from "./tool-diff-evidence.js";
import type { TuiToolWriting } from "./types.js";

/** Fields of a call that name its file. */
const PATH_FIELDS: ReadonlySet<string> = new Set([
  "path",
  "file_path",
  "filePath",
  "filename",
  "file",
]);
const PATH_CHARS = 1_000;
const ESCAPES: ReadonlyMap<string, string> = new Map([
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["b", "\b"],
  ["f", "\f"],
]);

/** Reads the pieces of the calls of one answer, in their order. */
export function createToolWritingReader(id = 0): (delta: ToolCallDelta) => TuiToolWriting {
  let index: number | undefined;
  let name = "";
  let file: string | undefined;
  let chars = 0;
  /** Where the next character stands: in a text, behind a backslash, in the four digits of `\u0041`. */
  let inText = false;
  let escaped = false;
  let digits: string | undefined;
  /** What is open around it, true for an object, and the field whose value comes. */
  let around: boolean[] = [];
  let isField = false;
  let field = "";
  let word = "";

  const put = (text: string): void => {
    const isPath = around.length === 1 && PATH_FIELDS.has(field);
    if (isField || isPath) word = (word + text).slice(0, PATH_CHARS);
    // The second half of a sign that JSON writes as two is not a second character.
    else if (!/^[\udc00-\udfff]$/u.test(text)) chars += 1;
  };
  const inside = (char: string): void => {
    if (digits !== undefined) {
      digits += char;
      if (digits.length < 4) return;
      put(String.fromCharCode(Number.parseInt(digits, 16) || 0));
      digits = undefined;
    } else if (escaped) {
      escaped = false;
      if (char === "u") digits = "";
      else put(ESCAPES.get(char) ?? char);
    } else if (char === "\\") escaped = true;
    else if (char === '"') {
      inText = false;
      if (isField) field = word;
      else if (around.length === 1 && PATH_FIELDS.has(field)) file = word;
    } else put(char);
  };
  const outside = (char: string): void => {
    if (char === '"') {
      inText = true;
      word = "";
    } else if (char === "{" || char === "[") {
      around.push(char === "{");
      isField = char === "{";
    } else if (char === "}" || char === "]") {
      around.pop();
      isField = false;
    } else if (char === ",") isField = around.at(-1) === true;
    else if (char === ":") isField = false;
  };

  return (delta) => {
    if (delta.index !== index) {
      index = delta.index;
      id += 1;
      name = field = word = "";
      file = digits = undefined;
      chars = 0;
      inText = escaped = isField = false;
      around = [];
    }
    name = delta.name ?? name;
    for (const char of delta.argumentsDelta) (inText ? inside : outside)(char);
    return {
      id,
      name,
      chars,
      ...(file !== undefined && isFileWriterTool(name) ? { file } : {}),
    };
  };
}

/** Numbers for the calls of a program: another one for another call. */
let answers = 0;

/**
 * Hears what a provider sends for the requests that `listens` picks. It is heard here and not from the runtime, because the
 * runtime holds an answer back until it is checked, and the screen would call that silence. The events pass unchanged.
 */
export function hearToolWriting(
  leaf: ModelProvider,
  options: {
    readonly listens: (request: ModelRequest) => boolean;
    readonly writes: (writing: TuiToolWriting | undefined) => void;
    /** Anything came at all. */
    readonly alive: () => void;
  },
): void {
  const { stream } = leaf;
  if (stream === undefined) return;
  leaf.stream = async function* (request) {
    if (!options.listens(request)) return yield* stream.call(leaf, request);
    const read = createToolWritingReader((answers += 1) * 1_000);
    options.writes(undefined);
    for await (const event of stream.call(leaf, request)) {
      if (event.kind !== "model.stream.started") options.alive();
      if (event.kind === "model.stream.tool_call_delta" && event.toolCallDelta !== undefined)
        options.writes(read(event.toolCallDelta));
      yield event;
    }
  };
}
