// The dotenv file a langgraph.json `env` string names, read the way LangGraph's own server reads it:
// `langgraph_api.cli.run_server` calls python-dotenv's `DotEnv(dotenv_path=env).dict()` (langgraph-api 0.18.3,
// python-dotenv 1.x). This reader follows that parser: optional `export `, single- and double-quoted values that may
// span lines, backslash escapes inside quotes, `#` comments (a bare `#` only after whitespace in an unquoted value),
// a key with no `=` (no value, so it sets nothing), and `${NAME}` / `${NAME:-default}` expansion. A line python-dotenv
// cannot parse is skipped, as it does.
// One limit: `${NAME}` resolves from names set earlier in the same file only. python-dotenv would also read Omega's own
// process environment there, and a host variable must not flow into a project's graph through a reference.
// Errors name the file, a key or a line number, never a value.

import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { withinRoot } from "../worker/installed-runtime.js";

/** The largest dotenv file read; a stock `.env` is a few lines. */
export const LANGGRAPH_DOTENV_MAX_BYTES = 64 * 1024;
/** The longest value after `${NAME}` expansion, the same cap the inline env map has. */
export const LANGGRAPH_DOTENV_MAX_VALUE_CHARS = 65536;
/** The most distinct variables one file may set, the bridge's own limit. */
export const LANGGRAPH_DOTENV_MAX_VARIABLES = 100;

const WS = /[^\S\r\n]*/y;
const MULTILINE_WS = /\s*/y;
const EXPORT = /(?:export[^\S\r\n]+)?/y;
const PLAIN_KEY = /[^=#\s]+/y;
const SINGLE_QUOTED = /'((?:\\'|[^'])*)'/y;
const DOUBLE_QUOTED = /"((?:\\"|[^"])*)"/y;
const EQUALS = /[^\S\r\n]*=[^\S\r\n]*/y;
const UNQUOTED = /[^\r\n]*/y;
const COMMENT = /(?:[^\S\r\n]*#[^\r\n]*)?/y;
const END_OF_LINE = /[^\S\r\n]*(?:\r\n|\n|\r|$)/y;
const REST_OF_LINE = /[^\r\n]*(?:\r\n|\n|\r)?/y;
const LINE_ENDS = /\r\n|\n|\r/g;

const unescape = (text: string, quote: "'" | '"'): string => {
  const known = quote === "'" ? /\\([\\'])/g : /\\([\\'"abfnrtv])/g;
  const map: Record<string, string> = { a: "\u0007", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
  return text.replace(known, (_all, ch: string) => Object.hasOwn(map, ch) ? map[ch]! : ch);
};

interface Binding { readonly key: string; readonly value: string | undefined; readonly line: number }

/** python-dotenv's parse_stream: one binding per well-formed line; a malformed line yields nothing. */
function bindings(text: string): Binding[] {
  const out: Binding[] = [];
  let at = 0;
  // The 1-based line at the cursor, counted from the text each read consumes (CR, CRLF and LF each end one line).
  let line = 1;
  // Reads one sticky pattern at the cursor, or returns undefined without moving.
  const read = (pattern: RegExp): RegExpExecArray | undefined => {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (found === null) return undefined;
    at += found[0].length;
    line += found[0].match(LINE_ENDS)?.length ?? 0;
    return found;
  };
  while (at < text.length) {
    read(MULTILINE_WS);
    if (at >= text.length) break;
    const start = at;
    const mark = line;
    let key: string | undefined;
    let value: string | undefined;
    let failed = false;
    read(EXPORT);
    if (text[at] === "#") key = undefined;
    else {
      const quoted = read(SINGLE_QUOTED);
      const plain = quoted === undefined ? read(PLAIN_KEY) : undefined;
      if (quoted !== undefined) key = quoted[1]!;
      else if (plain !== undefined) key = plain[0];
      else failed = true;
    }
    if (!failed) {
      read(WS);
      if (text[at] === "=") {
        read(EQUALS);
        // A value that opens with a quote must close it; python-dotenv treats the line as malformed otherwise.
        if (text[at] === "'" || text[at] === '"') {
          const quote = text[at] as "'" | '"';
          const quoted = read(quote === "'" ? SINGLE_QUOTED : DOUBLE_QUOTED);
          if (quoted === undefined) failed = true;
          else value = unescape(quoted[1]!, quote);
        } else value = read(UNQUOTED)![0].replace(/\s+#.*/, "").trimEnd();
      }
      read(COMMENT);
      if (read(END_OF_LINE) === undefined) failed = true;
    }
    if (failed) { at = Math.max(start, at); read(REST_OF_LINE); }
    else if (key !== undefined) out.push({ key, value, line: mark });
  }
  return out;
}

const REFERENCE = /\$\{([^}:]*)(?::-([^}]*))?\}/g;

/**
 * The bindings of a dotenv file's text, in the order of each key's last assignment. Keys with no value are left out.
 * Expansion is bounded as it happens and the variable limit is checked as each key is added, so a hostile file is
 * refused by line without ever building the oversized value. Errors never carry a value.
 */
export function parseLangGraphDotenv(text: string): Array<{ readonly key: string; readonly value: string; readonly line: number }> {
  const resolved = new Map<string, string>();
  const order = new Map<string, { readonly key: string; readonly value: string; readonly line: number }>();
  for (const binding of bindings(text)) {
    if (binding.value === undefined) continue;
    const tooLong = (): Error => new Error(`LangGraph env file line ${binding.line} expands past ${LANGGRAPH_DOTENV_MAX_VALUE_CHARS} characters.`);
    const parts: string[] = [];
    let length = 0;
    const add = (piece: string): void => {
      length += piece.length;
      if (length > LANGGRAPH_DOTENV_MAX_VALUE_CHARS) throw tooLong();
      parts.push(piece);
    };
    let from = 0;
    for (const match of binding.value.matchAll(REFERENCE)) {
      add(binding.value.slice(from, match.index));
      add(resolved.get(match[1]!) ?? match[2] ?? "");
      from = match.index + match[0].length;
    }
    add(binding.value.slice(from));
    const value = parts.join("");
    resolved.set(binding.key, value);
    order.delete(binding.key);
    order.set(binding.key, { key: binding.key, value, line: binding.line });
    if (order.size > LANGGRAPH_DOTENV_MAX_VARIABLES) throw new Error(`LangGraph env file sets more than ${LANGGRAPH_DOTENV_MAX_VARIABLES} variables.`);
  }
  return [...order.values()];
}

/**
 * Reads the text of the project-relative env file `setting` names, for the config file `subject` names (`langgraph.json env`,
 * `omega.studio.json env`). It must be a regular file inside the project `root` (a real path), reached without a symbolic link
 * at any component, and no larger than the cap; a missing file is refused by name. Errors name the file and not a value.
 */
// C0, DEL, C1 and the bidi controls (fi-security P3): a setting holding one is shown JSON-quoted with each as \uXXXX, so a
// crafted name can neither forge a log line nor reorder the text around it.
const SETTING_CONTROL = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
function shownSetting(setting: string): string {
  if (!SETTING_CONTROL.test(setting)) return setting;
  return [...JSON.stringify(setting)].map((char) => SETTING_CONTROL.test(char) ? `\\u${char.codePointAt(0)!.toString(16).padStart(4, "0")}` : char).join("");
}

export function readConfinedEnvFileText(root: string, setting: string, subject: string): string {
  const shown = shownSetting(setting);
  const label = shown.length > 80 ? `${shown.slice(0, 77)}...` : shown;
  if (setting === "" || setting.includes("\u0000")) throw new Error(`${subject} must name a dotenv file inside the project.`);
  // The same path rules as the Python registry: no absolute path, no `..` segment, no backslash.
  if (path.isAbsolute(setting) || setting.includes("\\") || setting.split("/").includes("..")) throw new Error(`${subject} file ${label} must stay inside the project.`);
  const file = path.resolve(root, setting);
  if (!withinRoot(root, file) || file === root) throw new Error(`${subject} file ${label} must stay inside the project.`);
  let info;
  try { info = lstatSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      // Templates ship the example and leave the file itself to the person.
      const example = /^[\w./-]+$/.test(setting) && existsSync(`${file}.example`) ? ` Copy the example first: cp ${setting}.example ${setting}` : "";
      throw new Error(`${subject} file ${label} does not exist.${example}`);
    }
    throw new Error(`${subject} file ${label} could not be read.`);
  }
  let real: string;
  try { real = realpathSync(file); } catch { throw new Error(`${subject} file ${label} could not be read.`); }
  if (!info.isFile() || real !== file) throw new Error(`${subject} file ${label} must be a regular file inside the project without symbolic links.`);
  if (info.size > LANGGRAPH_DOTENV_MAX_BYTES) throw new Error(`${subject} file ${label} is larger than ${LANGGRAPH_DOTENV_MAX_BYTES} bytes.`);
  // Open without following a link and without blocking, then check the opened file itself and read at most cap + 1
  // bytes: a path swapped after the checks above cannot block on a pipe or stream past the cap.
  const prefix = `${subject} file`;
  let text: string;
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) throw new Error(`${subject} file ${label} must be a regular file inside the project without symbolic links.`);
    const buffer = Buffer.alloc(LANGGRAPH_DOTENV_MAX_BYTES + 1);
    let filled = 0;
    while (filled < buffer.length) {
      const count = readSync(fd, buffer, filled, buffer.length - filled, null);
      if (count === 0) break;
      filled += count;
    }
    if (filled > LANGGRAPH_DOTENV_MAX_BYTES) throw new Error(`${subject} file ${label} is larger than ${LANGGRAPH_DOTENV_MAX_BYTES} bytes.`);
    text = decodeProjectText(buffer.subarray(0, filled));
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(prefix)) throw error;
    throw new Error(`${subject} file ${label} could not be read.`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (text.includes("\u0000")) throw new Error(`${subject} file ${label} contains a NUL byte.`);
  return text;
}

/**
 * Reads the project-relative dotenv file a Python langgraph.json names. It must be a regular file inside the
 * project, reached without a symbolic link, and no larger than the cap; a missing file is refused by name.
 */
export function readLangGraphDotenv(root: string, setting: string): Array<{ readonly key: string; readonly value: string; readonly line: number }> {
  return parseLangGraphDotenv(readConfinedEnvFileText(root, setting, "langgraph.json env"));
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { decodeProjectText } from "./project-text.js";
