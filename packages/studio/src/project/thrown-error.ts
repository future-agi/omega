// Why code of the project stopped while Studio loaded it, in words of our own: one concern. The kind of the error, what the system, Node
// or a provider calls the fault, the file and the line in the project, and a missing key by its name. The error's own text is never said:
// it can hold what the project read, and no mask finds every value. A project of another framework is told the same way
// (bridge-runtime-node/src/load-failure.mjs, omega_bridge/_load_errors.py).

import { existsSync, realpathSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { isBoundaryFailure } from "../boundary/contracts.js";
import { jsonParseReason } from "./parse-error.js";

/** A field of what was thrown, which can be anything: a getter that throws gives nothing. A refusal of the worker's boundary is not lost here. */
export function fieldOf(value: unknown, name: string): unknown {
  if (value === null || (typeof value !== "object" && typeof value !== "function"))
    return undefined;
  try {
    return (value as Record<string, unknown>)[name];
  } catch (error) {
    if (isBoundaryFailure(error)) throw error;
    return undefined;
  }
}

/** The same for a text; anything else is none. */
export function textOf(value: unknown, name: string): string {
  const text = fieldOf(value, name);
  return typeof text === "string" ? text : "";
}

/** The name of an error's class. A program can set it to any text, so only what is written like one is taken. */
export function kindOf(error: unknown): string {
  const names = [textOf(error, "name"), textOf(fieldOf(error, "constructor"), "name")];
  return names.find((name) => /^[A-Z$][\w$]{0,70}(?:Error|Exception)$/.test(name)) ?? "Error";
}

const SYSTEM_CODES: ReadonlySet<string> = new Set([
  ...Object.keys(constants.errno),
  "ENOTFOUND",
  "EAI_AGAIN",
]);
const NODE_CODE = /^ERR_[A-Z][A-Z_]{1,59}$/;
const NOT_JSON = /is not valid JSON|in JSON at position|JSON input/;

/** What the system or Node calls the fault (ECONNREFUSED, ERR_INVALID_URL), the status a provider answered with, or what a parser says. */
function codeOf(error: unknown): string | undefined {
  const code = [textOf(error, "code"), textOf(fieldOf(error, "cause"), "code")].find(
    (value) => SYSTEM_CODES.has(value) || NODE_CODE.test(value),
  );
  if (code !== undefined) return code;
  const status = [fieldOf(error, "statusCode"), fieldOf(error, "status")].find(
    (value) => typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599,
  );
  if (status !== undefined) return `status ${String(status)}`;
  if (!(error instanceof SyntaxError)) return undefined;
  if (NOT_JSON.test(textOf(error, "message"))) return jsonParseReason(error);
  return syntaxWords(error) || undefined;
}

/** The words of the parsers' sentences: V8's for JavaScript, those of Node's type stripping for TypeScript. */
const PARSER_WORDS: ReadonlySet<string> = new Set(
  `a abstract access accessor after all allowed already ambient an and angle any appear applied are aren argument arguments array arrow as
  assertion assertions assign assigned assignment async at available await bad be been before between bigint binary block bodies body bound
  bracket brackets break by calls can cannot catch chain character characters class classes clause coalescing code comma computed const constant
  constructor context continue could declaration declarations declare declared decorator decorators default defaults defined delete
  destructuring did digit digits directive disallowed disambiguate does don duplicate each early ecmascript element empty enclosing end enum
  eof equals escape eval exactly exponentiation export exported expr expected expression expressions extends false field final finally first
  for formal found from function functions generator generators get getter group hand has have here hex hexadecimal higher ident identifier if
  illegal immediately implementation implements import in include index initialized initializer input inside instead interface invalid is isn
  iteration jump key keyword label labelled last left legacy let level lexical lexically line list literal literals local logical loop
  malformed may mean member meta method missing mixing mode modifier modifiers module modules more multiple must name named names namespace
  new no non not null nullish number numeric object octal of one only operand operation operator operators option optional or outside parameter
  parameters parens parenthesis parenthesized pattern position postfix precede precedence prefix private property protected prototype public
  readonly reference referenced regular regexp require requires reserved rest return semicolon separator separators sequence sequences set
  setter shorthand side signature simple single spread statement statements static strict string strip super supported surrounding
  switch symbols syntax t tagged target targeting template than the then they this times to token top true try two type typeof types typescript
  unary undefined underscore unexpected unicode unknown unparenthesized unqualified unsupported unterminated use used using valid value var
  variable void was when while will with within without word yield you`.split(/\s+/),
);
const QUOTED = /(["'`])((?:(?!\1).)*)\1/gu;
const LINKED =
  /^The requested module '[\w@./:-]{1,120}' does not provide an export named '[\w$]{1,80}'$/;
/** Whether a parser can have written the text by itself: signs of the language, and words that stand in its sentences. */
const isParserText = (text: string): boolean =>
  (text.match(/[\p{L}\p{N}_$]+/gu) ?? []).every(
    (word) => PARSER_WORDS.has(word.toLowerCase()) || /^\d$/.test(word),
  );

/**
 * The parser's sentence about the source, without a piece of the source. A project can throw a SyntaxError with any text: a sentence with
 * a word that no parser uses is no parser's, and nothing of it is said.
 */
export function syntaxWords(error: unknown): string {
  const [first = ""] = textOf(error, "message").split(/[\n\r\u2028\u2029]/u, 1);
  // Of an import that a module does not give, both names stand in the source as names.
  if (LINKED.test(first)) return first;
  // A quoted piece of the source goes, a sign or a word of the language ('}', 'export') stays.
  const words = first
    .replace(QUOTED, (whole, _quote: string, inside: string) => (isParserText(inside) ? whole : ""))
    .replace(/^(Invalid regular expression).*$/u, "$1")
    .replace(/,? got .*$/u, "")
    .replace(/\s+/gu, " ")
    .replace(/ ([.,;:])/gu, "$1")
    .trim();
  return isParserText(words) && words.length <= 200 ? words : "";
}

/** A path of a file URL as the system writes it: "my%20desk.ts" is "my desk.ts". */
function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

const onDrive = (file: string): boolean => /^[A-Za-z]:[\\/]/u.test(file);

/** `./entries/router.ts:12`, from the first line of the stack that names a file of the project. */
export function sourceLine(error: unknown, root: string): string | undefined {
  let real = root;
  try {
    real = realpathSync(root);
  } catch {
    /* the given root stands */
  }
  for (const line of textOf(error, "stack").split("\n")) {
    const match = line.match(
      /^\s*(?:at (?:.*?\()?|)(file:\/\/)?((?:[A-Za-z]:[\\/]|\/)[^()\n]+?\.(?:c|m)?[jt]sx?):(\d+)/u,
    );
    if (match === null) continue;
    const rawPath = match[1] === undefined ? match[2]! : decoded(match[2]!);
    const sourcePath = /^\/[A-Za-z]:[\\/]/u.test(rawPath) ? rawPath.slice(1) : rawPath;
    for (const base of new Set([root, real])) {
      // A path of another system stands in no stack of this one, only in a text.
      if (onDrive(sourcePath) !== onDrive(base)) continue;
      const pathApi = onDrive(base) ? path.win32 : path;
      const relative = pathApi.relative(base, sourcePath);
      if (relative === "" || relative.startsWith("..") || pathApi.isAbsolute(relative)) continue;
      const shown = relative.split(pathApi.sep).join("/");
      if (shown.includes("node_modules/")) continue;
      // The first lines of a stack are the error's text: only a file that is there is one.
      if (pathApi !== path || existsSync(sourcePath)) return `./${shown}:${match[3]}`;
    }
  }
  return undefined;
}

const KEY = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:KEY|TOKEN)\b/;
/** The key that the project asked for and does not have. */
function askedFor(error: unknown): string | undefined {
  for (let each = error, depth = 0; each instanceof Error && depth < 8; depth += 1) {
    const name = KEY.exec(textOf(each, "message"))?.[0];
    if (name !== undefined && !/^(?:FI_|OMEGA_|PYTHON|NODE_)/.test(name) && !process.env[name])
      return name;
    each = fieldOf(each, "cause");
  }
  return undefined;
}

/** What to do about a fault that Node names by a code alone. */
const STEPS: Readonly<Record<string, string>> = {
  ERR_UNSUPPORTED_DIR_IMPORT:
    'An import names a folder. Name the file in it, for example "./tools/index.ts", and save the file.',
  ERR_IMPORT_ATTRIBUTE_MISSING:
    'Write with { type: "json" } behind the import of a JSON file, and save the file.',
  ERR_PACKAGE_PATH_NOT_EXPORTED:
    "An import names a file that its package does not offer. Correct the import and save the file.",
  // The refusal of an installed omega. Plain Node would only say that the package is missing.
  ERR_OMEGA_HELD_NAME:
    "An import names a package under the @omega npm scope, which belongs to an unrelated third party. Import Omega's published package instead, such as @future-agi/omega-core, and save the file.",
};

/** The command that shows a person the whole error in their own terminal. */
function runIt(module: string): string {
  const strips = (process.features as { readonly typescript?: unknown }).typescript;
  const flag = /\.[mc]?ts$/.test(module) && !strips ? "--experimental-strip-types " : "";
  // In single quotes a shell runs nothing that stands in the name.
  return `node ${flag}${/^[\w./@-]+$/.test(module) ? module : `'${module.replaceAll("'", "'\\''")}'`}`;
}

export interface ThrownReason {
  /** "TypeError: ERR_INVALID_URL (./entries/router.ts:12)". */
  readonly said: string;
  readonly hint: string | null;
}

/** `module`, the file as the project names it, when running it alone shows the same error; without it no command is named. */
export function thrownReason(
  error: unknown,
  root: string | undefined,
  module?: string,
): ThrownReason {
  const code = codeOf(error),
    at = root === undefined ? undefined : sourceLine(error, root),
    name = askedFor(error);
  const said = `${kindOf(error)}${code === undefined ? "" : `: ${code}`}${at === undefined ? "" : ` (${at})`}`;
  const [, file, line] = at === undefined ? [] : (/^(.*):(\d+)$/.exec(at) ?? []);
  if (name !== undefined) {
    const who = file === undefined ? (module ?? "The project") : `${file} line ${line!}`;
    const step = process.env.OMEGA_DEPLOY_NAME
      ? `Give it to the deployment with omega deploy --secret ${name}.`
      : "Set it in the shell where you start omega, and start omega again.";
    return { said, hint: `${who} needs ${name}. ${step}` };
  }
  const known = code === undefined ? undefined : ownStep(code);
  if (known !== undefined) return { said, hint: known };
  const stopped = file === undefined ? "" : `Line ${line!} of ${file} stopped it. `;
  const whole = module === undefined ? "" : `To see the whole error, run \`${runIt(module)}\`. `;
  return stopped === "" && whole === ""
    ? { said, hint: null }
    : { said, hint: `${stopped}${whole}Repair the cause and save the file.` };
}

const ownStep = (code: string): string | undefined =>
  Object.hasOwn(STEPS, code) ? STEPS[code] : undefined;
