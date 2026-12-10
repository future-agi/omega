/**
 * Static pre-scan of an orchestration script. It gives early, precise refusals; it is not the boundary (the realm and
 * the child process are). A small tokenizer skips strings, template text (with nested `${}`), comments and regex
 * literals, then refuses a fixed set of identifiers. Member names (`x.random`) and object keys (`{ Date: 1 }`) are
 * not refused.
 *
 * The shape gate ({@link checkOrchestrationScriptShape}) parses the script with the TypeScript parser, inside the
 * exact text the engine compiles, and refuses a script that closes the engine's wrapper early or does not parse.
 */
import type * as TypeScript from "typescript";
import { ORCHESTRATION_NETWORK_DISABLED_MESSAGE } from "./orchestration-script-outcome.js";

export type OrchestrationScanReason =
  | "import" | "require" | "fs" | "network" | "process" | "global" | "codegen" | "clock" | "timer" | "randomness";

export interface OrchestrationScanFinding {
  readonly token: string;
  readonly reason: OrchestrationScanReason;
  readonly line: number;
  readonly column: number;
  readonly hint: string;
}

export const ORCHESTRATION_SCAN_MAX_FINDINGS = 10;

const REFUSED: ReadonlyMap<string, OrchestrationScanReason> = new Map([
  ["import", "import"],
  ["require", "require"], ["module", "require"], ["exports", "require"],
  ["process", "process"],
  ["globalThis", "global"], ["global", "global"],
  ["eval", "codegen"], ["Function", "codegen"],
  ["Date", "clock"], ["performance", "clock"],
  ["setTimeout", "timer"], ["setInterval", "timer"], ["setImmediate", "timer"], ["queueMicrotask", "timer"],
  ["crypto", "randomness"]
]);

const HINTS: Readonly<Record<OrchestrationScanReason, string>> = {
  import: "Scripts cannot import modules; use agent() to have a sub-agent read or search.",
  require: "Scripts cannot load modules; use agent() to have a sub-agent read or search.",
  fs: "Scripts have no file access; ask a read-only agent to read the file and return what you need.",
  network: ORCHESTRATION_NETWORK_DISABLED_MESSAGE,
  process: "Scripts have no process object; pass values in through args.",
  global: "Use the script globals directly (agent, parallel, pipeline, log, args).",
  codegen: "Scripts cannot turn strings into code.",
  clock: "Scripts have no clock, so a relaunch replays the same history; pass a time in through args if needed.",
  timer: "Scripts have no timers; await agent(), parallel() or pipeline() instead.",
  randomness: "Scripts have no randomness, so a relaunch replays the same history; pass a seed in through args if needed."
};

/** Network module names shared with the interpreter; a leading `node:` is ignored. */
export const ORCHESTRATION_NETWORK_MODULES = Object.freeze([
  "http", "https", "http2", "net", "tls", "dgram", "dns", "dns/promises", "quic", "undici", "node-fetch", "ws"
]);

const NETWORK_SPECIFIERS: ReadonlySet<string> = new Set(ORCHESTRATION_NETWORK_MODULES);
const FS_SPECIFIERS = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises"]);

/** Keywords after which a `/` starts a regex literal rather than a division. */
const REGEX_AFTER_KEYWORDS = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"
]);

type Token =
  | { readonly kind: "ident"; readonly text: string; readonly line: number; readonly column: number }
  | { readonly kind: "string" | "template"; readonly text: string; readonly line: number; readonly column: number }
  | { readonly kind: "punct"; readonly text: string; readonly line: number; readonly column: number }
  | { readonly kind: "other"; readonly text: string; readonly line: number; readonly column: number };

/** The ECMAScript line terminators, including the two Unicode separators. */
export function isOrchestrationLineTerminator(ch: string | undefined): boolean {
  return ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let line = 1;
  let lineStart = 0;
  // One entry per open `${`: the brace depth inside that substitution.
  const templateDepths: number[] = [];
  const advance = (to: number): void => {
    for (let k = index; k < to && k < source.length; k += 1) {
      if (isOrchestrationLineTerminator(source[k])) {
        if (source[k] !== "\n" || source[k - 1] !== "\r") line += 1;
        lineStart = k + 1;
      }
    }
    index = Math.min(to, source.length);
  };
  const push = (kind: Token["kind"], text: string, atLine: number, atColumn: number): void => {
    tokens.push({ kind, text, line: atLine, column: atColumn } as Token);
  };
  const regexAllowed = (): boolean => {
    const previous = tokens.at(-1);
    if (previous === undefined) return true;
    if (previous.kind === "ident") return REGEX_AFTER_KEYWORDS.has(previous.text);
    if (previous.kind === "string" || previous.kind === "template" || previous.kind === "other") return false;
    // After `)`, `]` or `}` treat `/` as division, so the following text is still tokenized.
    return !(previous.text === ")" || previous.text === "]" || previous.text === "}");
  };
  // Reads template text from `index` (just after a backtick or a closing `}` of a substitution).
  const readTemplateText = (): string | undefined => {
    const start = index;
    while (index < source.length) {
      const ch = source[index];
      if (ch === "\\") {
        advance(index + 2);
        continue;
      }
      if (ch === "`") {
        const text = source.slice(start, index);
        advance(index + 1);
        return text;
      }
      if (ch === "$" && source[index + 1] === "{") {
        advance(index + 2);
        templateDepths.push(0);
        return undefined;
      }
      advance(index + 1);
    }
    return undefined;
  };
  while (index < source.length) {
    const ch = source[index]!;
    const column = index - lineStart + 1;
    const startLine = line;
    if (/\s/u.test(ch)) {
      advance(index + 1);
      continue;
    }
    if (ch === "/" && source[index + 1] === "/") {
      let end = index + 2;
      while (end < source.length && !isOrchestrationLineTerminator(source[end])) end += 1;
      advance(end);
      continue;
    }
    if (ch === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      advance(end === -1 ? source.length : end + 2);
      continue;
    }
    if (ch === '"' || ch === "'") {
      let k = index + 1;
      while (k < source.length && source[k] !== ch && source[k] !== "\n" && source[k] !== "\r") {
        if (source[k] === "\\") {
          k += source[k + 1] === "\r" && source[k + 2] === "\n" ? 3 : 2;
          continue;
        }
        k += 1;
      }
      const closed = source[k] === ch;
      push(closed ? "string" : "other", source.slice(index + 1, k), startLine, column);
      advance(closed ? k + 1 : k);
      continue;
    }
    if (ch === "`") {
      advance(index + 1);
      const text = readTemplateText();
      push(text === undefined ? "other" : "template", text ?? "`", startLine, column);
      continue;
    }
    if (ch === "{" && templateDepths.length > 0) {
      templateDepths[templateDepths.length - 1]! += 1;
    }
    if (ch === "}" && templateDepths.length > 0) {
      if (templateDepths[templateDepths.length - 1] === 0) {
        templateDepths.pop();
        advance(index + 1);
        readTemplateText();
        push("other", "`", startLine, column);
        continue;
      }
      templateDepths[templateDepths.length - 1]! -= 1;
    }
    if (ch === "/" && regexAllowed()) {
      let k = index + 1;
      let inClass = false;
      while (k < source.length && source[k] !== "\n") {
        const c = source[k];
        if (c === "\\") {
          k += 2;
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) break;
        k += 1;
      }
      k += 1;
      while (k < source.length && /[A-Za-z]/.test(source[k]!)) k += 1;
      advance(k);
      push("other", "regex", startLine, column);
      continue;
    }
    if (/[A-Za-z_$]/.test(ch) || ch.charCodeAt(0) > 0x7f || (ch === "\\" && source[index + 1] === "u")) {
      // An identifier may spell any character as \uXXXX or \u{...}; the decoded name is what the engine binds.
      let k = index;
      let text = "";
      while (k < source.length) {
        if (source[k] === "\\" && source[k + 1] === "u") {
          const braced = source[k + 2] === "{";
          const end = braced ? source.indexOf("}", k + 3) : k + 6;
          const hex = braced ? (end < 0 ? "" : source.slice(k + 3, end)) : source.slice(k + 2, end);
          const code = /^[0-9A-Fa-f]{1,6}$/.test(hex) && (braced || hex.length === 4) ? Number.parseInt(hex, 16) : Number.NaN;
          if (!(code <= 0x10ffff)) {
            text += "\\";
            k += 1;
            continue;
          }
          text += String.fromCodePoint(code);
          k = braced ? end + 1 : end;
          continue;
        }
        if (k > index && !(/[\w$]/.test(source[k]!) || source.charCodeAt(k) > 0x7f)) break;
        text += source[k];
        k += 1;
      }
      advance(Math.max(k, index + 1));
      push("ident", text, startLine, column);
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(source[index + 1] ?? ""))) {
      let k = index + 1;
      while (k < source.length && /[\w.]/.test(source[k]!)) k += 1;
      advance(k);
      push("other", source.slice(index, k), startLine, column);
      continue;
    }
    if (ch === "?" && source[index + 1] === "." && !/[0-9]/.test(source[index + 2] ?? "")) {
      advance(index + 2);
      push("punct", "?.", startLine, column);
      continue;
    }
    advance(index + 1);
    push("punct", ch, startLine, column);
  }
  return tokens;
}

function isMemberName(tokens: readonly Token[], at: number): boolean {
  const previous = tokens[at - 1];
  if (previous?.kind === "punct" && (previous.text === "." || previous.text === "?.")) return true;
  const next = tokens[at + 1];
  // `{ Date: 1 }` or `, process: 2`: an object key, not the global.
  return previous?.kind === "punct" && (previous.text === "{" || previous.text === ",") && next?.kind === "punct" && next.text === ":";
}

/** Decode escapes that can spell a module name. Control escapes or invalid escapes cannot name these modules. */
function moduleLiteral(raw: string): string {
  return raw.replace(/\\(?:\r\n|x([\da-fA-F]{2})|u([\da-fA-F]{4})|u\{([\da-fA-F]+)\}|[\s\S])/gu,
    (escape: string, hex?: string, unicode?: string, braced?: string) => {
      const code = hex ?? unicode ?? braced;
      if (code !== undefined) {
        const point = Number.parseInt(code, 16);
        return point <= 0x10ffff ? String.fromCodePoint(point) : escape;
      }
      if (isOrchestrationLineTerminator(escape[1])) return "";
      return /^[\dbfnrtvux]/u.test(escape.slice(1)) ? escape : escape.slice(1);
    });
}

/** Finds a literal argument or a static import specifier, not a string inside another expression. */
function specifierAfter(tokens: readonly Token[], at: number, isImport: boolean): string | undefined {
  const punct = (index: number, text: string): boolean => tokens[index]?.kind === "punct" && tokens[index]?.text === text;
  const ident = (index: number, text: string): boolean => tokens[index]?.kind === "ident" && tokens[index]?.text === text;
  let k = at + 1;
  if (!isImport && punct(k, "?.")) k += 1;
  if (punct(k, "(")) {
    const arg = tokens[k + 1];
    return (arg?.kind === "string" || arg?.kind === "template") && (punct(k + 2, ")") || punct(k + 2, ","))
      ? moduleLiteral(arg.text) : undefined;
  }
  if (!isImport) return undefined;
  const first = tokens[k];
  if (first?.kind === "string") return moduleLiteral(first.text); // Side-effect import.
  if (first?.kind === "ident") {
    k += 1; // Default binding.
    if (punct(k, ",")) k += 1;
  }
  if (punct(k, "*") && ident(k + 1, "as") && tokens[k + 2]?.kind === "ident") {
    k += 3;
  } else if (punct(k, "{")) {
    k += 1;
    while (tokens[k]?.kind === "ident" || tokens[k]?.kind === "string" || punct(k, ",")) k += 1;
    if (!punct(k, "}")) return undefined;
    k += 1;
  }
  const specifier = tokens[k + 1];
  return ident(k, "from") && specifier?.kind === "string" ? moduleLiteral(specifier.text) : undefined;
}

/** Refused identifiers in `source`, in source order, at most {@link ORCHESTRATION_SCAN_MAX_FINDINGS}. */
export function scanOrchestrationScript(source: string): readonly OrchestrationScanFinding[] {
  const tokens = tokenize(source);
  const findings: OrchestrationScanFinding[] = [];
  const add = (token: string, reason: OrchestrationScanReason, at: Token): void => {
    if (findings.length < ORCHESTRATION_SCAN_MAX_FINDINGS) findings.push({ token, reason, line: at.line, column: at.column, hint: HINTS[reason] });
  };
  for (let k = 0; k < tokens.length && findings.length < ORCHESTRATION_SCAN_MAX_FINDINGS; k += 1) {
    const token = tokens[k]!;
    if (token.kind !== "ident" || isMemberName(tokens, k)) continue;
    if (token.text === "Math") {
      const dot = tokens[k + 1];
      const name = tokens[k + 2];
      if (dot?.kind === "punct" && (dot.text === "." || dot.text === "?.") && name?.kind === "ident" && name.text === "random") {
        add("Math.random", "randomness", token);
      }
      continue;
    }
    const reason = REFUSED.get(token.text);
    if (reason === undefined) continue;
    if (reason === "import" || token.text === "require") {
      const specifier = specifierAfter(tokens, k, reason === "import");
      if (specifier !== undefined) {
        const moduleReason = NETWORK_SPECIFIERS.has(specifier.replace(/^node:/u, "")) ? "network"
          : FS_SPECIFIERS.has(specifier) ? "fs" : reason;
        add(token.text, moduleReason, token);
        continue;
      }
    }
    add(token.text, reason, token);
  }
  return findings;
}

/** Policy text and the first network finding's location, without copying any script source. */
export function orchestrationNetworkScanError(findings: readonly OrchestrationScanFinding[]): string | undefined {
  const found = findings.find((finding) => finding.reason === "network");
  return found === undefined ? undefined
    : `${ORCHESTRATION_NETWORK_DISABLED_MESSAGE} Detail: ${found.token} at line ${found.line}, column ${found.column}.`;
}

/** The text the engine puts before the script: an async arrow function whose body holds the script. */
export const ORCHESTRATION_SCRIPT_WRAPPER_PREFIX = '(async () => {"use strict";\n';

/** The text the engine puts after the script: it closes the arrow function's body and calls it. */
export const ORCHESTRATION_SCRIPT_WRAPPER_SUFFIX = "\n})()";

/**
 * The bridge call the engine puts around the wrapped script, as the engine source spells it:
 * `head + JSON.stringify(token) + operation + PREFIX + script + SUFFIX + tail`. The gate parses this whole text,
 * because it is the text the engine compiles.
 */
export const ORCHESTRATION_SCRIPT_START_CALL: Readonly<{ head: string; operation: string; tail: string }> = Object.freeze({
  head: '"use strict";__omegaBridge(',
  operation: ',"start",',
  tail: ");"
});

/** Why the shape gate refused a script. */
export type OrchestrationShapeReason = "outside_wrapper" | "syntax" | "parser_unavailable";

/** One refusal from {@link checkOrchestrationScriptShape}. Line and column are 1-based, in the script's own text. */
export interface OrchestrationShapeFinding {
  readonly reason: OrchestrationShapeReason;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

type TypeScriptModule = typeof TypeScript;

type ParserState = { readonly ts: TypeScriptModule } | { readonly error: string };

let parserState: ParserState | undefined;
let parserLoading: Promise<ParserState> | undefined;

function acceptParser(loaded: unknown): ParserState {
  const candidate = loaded as { readonly default?: unknown } | null;
  const ts = (candidate !== null && typeof candidate === "object" && typeof (candidate as Partial<TypeScriptModule>).createSourceFile !== "function"
    ? candidate.default
    : candidate) as Partial<TypeScriptModule> | null | undefined;
  if (ts === null || ts === undefined || typeof ts !== "object" || typeof ts.createSourceFile !== "function" || typeof ts.createProgram !== "function" || typeof ts.forEachChild !== "function") {
    return { error: "the typescript package did not load as a parser" };
  }
  return { ts: ts as TypeScriptModule };
}

/**
 * Loads the `typescript` parser once. The standalone CLI keeps this literal load in a lazy chunk without the
 * TypeScript Node host; the gate supplies its own in-memory compiler host.
 * {@link checkOrchestrationScriptShape} uses the loaded parser; a run awaits this before its gate. A failed load is
 * kept, so the gate refuses every script (fail closed).
 */
export async function loadOrchestrationScriptParser(): Promise<void> {
  if (parserState !== undefined) return;
  parserLoading ??= import("typescript").then(
    (loaded: unknown) => acceptParser(loaded),
    (error: unknown) => ({ error: `the typescript package could not be loaded: ${error instanceof Error ? error.message : String(error)}` })
  );
  parserState = await parserLoading;
}

function loadParser(): ParserState {
  return parserState ?? { error: "the typescript parser is not loaded (loadOrchestrationScriptParser was not awaited)" };
}

/** The token the engine passes is 16 random bytes in hex; any string literal of that form parses the same way. */
const PLACEHOLDER_TOKEN = JSON.stringify("0".repeat(32));
const PARSE_FILE = "/omega-orchestration-script.js";

interface Composed {
  readonly text: string;
  /** Offset of the script's first character in `text`. */
  readonly scriptStart: number;
  /** Offset of the wrapper body's `{` (in the prefix). */
  readonly bodyOpen: number;
  /** Offset just past the wrapper body's `}` (in the suffix). */
  readonly bodyEnd: number;
}

function compose(source: string): Composed {
  const lead = ORCHESTRATION_SCRIPT_START_CALL.head + PLACEHOLDER_TOKEN + ORCHESTRATION_SCRIPT_START_CALL.operation;
  const scriptStart = lead.length + ORCHESTRATION_SCRIPT_WRAPPER_PREFIX.length;
  return {
    text: lead + ORCHESTRATION_SCRIPT_WRAPPER_PREFIX + source + ORCHESTRATION_SCRIPT_WRAPPER_SUFFIX + ORCHESTRATION_SCRIPT_START_CALL.tail,
    scriptStart,
    bodyOpen: lead.length + ORCHESTRATION_SCRIPT_WRAPPER_PREFIX.indexOf("{"),
    bodyEnd: scriptStart + source.length + ORCHESTRATION_SCRIPT_WRAPPER_SUFFIX.indexOf("}") + 1
  };
}

/** Maps an offset in the composed text to a 1-based line and column of the script (clamped to the script's text). */
function scriptPosition(source: string, composed: Composed, offset: number): { readonly line: number; readonly column: number } {
  const at = Math.min(Math.max(offset - composed.scriptStart, 0), source.length);
  let line = 1;
  let lineStart = 0;
  for (let k = 0; k < at; k += 1) {
    const ch = source[k];
    if (ch === "\r" && source[k + 1] === "\n") continue;
    if (isOrchestrationLineTerminator(ch)) {
      line += 1;
      lineStart = k + 1;
    }
  }
  return { line, column: at - lineStart + 1 };
}

/** A one-file program: binding and syntax checks use only the composed script, with no module or library lookup. */
function scriptProgram(ts: TypeScriptModule, sourceFile: TypeScript.SourceFile): TypeScript.Program {
  const host: TypeScript.CompilerHost = {
    getSourceFile: (name) => (name === PARSE_FILE ? sourceFile : undefined),
    getDefaultLibFileName: () => "/lib.d.ts",
    writeFile: () => undefined,
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (name) => name === PARSE_FILE,
    readFile: () => undefined
  };
  return ts.createProgram({
    rootNames: [PARSE_FILE],
    options: { allowJs: true, noLib: true, noResolve: true, noEmit: true, types: [], target: ts.ScriptTarget.Latest },
    host
  });
}

/** The parse errors of `sourceFile`, plus the errors for TypeScript-only syntax in a JavaScript file. */
function syntaxDiagnostics(ts: TypeScriptModule, sourceFile: TypeScript.SourceFile): readonly TypeScript.Diagnostic[] {
  const program = scriptProgram(ts, sourceFile);
  return program.getSyntacticDiagnostics(program.getSourceFile(PARSE_FILE) ?? sourceFile);
}

function isStringStatement(ts: TypeScriptModule, statement: TypeScript.Node | undefined, value: string): statement is TypeScript.ExpressionStatement {
  return statement !== undefined && ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression) && statement.expression.text === value;
}

/** The wrapper's arrow function, found along the exact path the composed text has, or undefined. */
function wrapperArrow(ts: TypeScriptModule, sourceFile: TypeScript.SourceFile): { readonly call: TypeScript.CallExpression; readonly bridge: TypeScript.CallExpression; readonly arrow: TypeScript.ArrowFunction } | undefined {
  const statement = sourceFile.statements[1];
  if (statement === undefined || !ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return undefined;
  const bridge = statement.expression;
  const call = bridge.arguments[2];
  if (call === undefined || !ts.isCallExpression(call) || !ts.isParenthesizedExpression(call.expression)) return undefined;
  const arrow = call.expression.expression;
  if (!ts.isArrowFunction(arrow) || !ts.isBlock(arrow.body)) return undefined;
  return { call, bridge, arrow };
}

/**
 * The first node, other than the wrapper itself, that sits where only the wrapper may be, or undefined when the
 * parsed text has exactly the wrapper's shape.
 */
function shapeMismatch(ts: TypeScriptModule, sourceFile: TypeScript.SourceFile, composed: Composed): TypeScript.Node | undefined {
  const statements = sourceFile.statements;
  if (!isStringStatement(ts, statements[0], "use strict") || statements[0].getStart(sourceFile) !== 0) return statements[0] ?? sourceFile;
  if (statements.length !== 2) return statements[2] ?? statements[1] ?? sourceFile;
  const statement = statements[1]!;
  if (statement.end !== composed.text.length) return statement;
  const found = wrapperArrow(ts, sourceFile);
  if (found === undefined) return statement;
  const { bridge, call, arrow } = found;
  if (!ts.isIdentifier(bridge.expression) || bridge.expression.text !== "__omegaBridge" || bridge.typeArguments !== undefined || bridge.questionDotToken !== undefined) return bridge;
  if (bridge.arguments.length !== 3) return bridge.arguments[3] ?? bridge;
  const [token, operation] = bridge.arguments;
  if (token === undefined || !ts.isStringLiteral(token) || operation === undefined || !ts.isStringLiteral(operation) || operation.text !== "start") return bridge;
  if (call.arguments.length !== 0 || call.typeArguments !== undefined || call.questionDotToken !== undefined) return call;
  const modifiers = arrow.modifiers ?? [];
  if (modifiers.length !== 1 || modifiers[0]!.kind !== ts.SyntaxKind.AsyncKeyword || arrow.parameters.length !== 0 || arrow.typeParameters !== undefined || arrow.type !== undefined) return arrow;
  const body = arrow.body as TypeScript.Block;
  if (body.getStart(sourceFile) !== composed.bodyOpen || body.end !== composed.bodyEnd) return body;
  const directive = body.statements[0];
  if (!isStringStatement(ts, directive, "use strict") || directive.getStart(sourceFile) !== composed.bodyOpen + 1) return directive ?? body;
  return undefined;
}

/**
 * Text the engine (V8, reading a classic script) and the TypeScript parser read differently. `<!--` starts a
 * comment to the rest of the line in a classic script, while TypeScript reads `<`, `!`, `--`; text hidden from the
 * engine could leave the wrapper while the parse shows it inside. JSX is refused too: the engine cannot read it.
 */
function divergentNode(ts: TypeScriptModule, sourceFile: TypeScript.SourceFile): { readonly node: TypeScript.Node; readonly at: number; readonly message: string } | undefined {
  const text = sourceFile.text;
  let found: { node: TypeScript.Node; at: number; message: string } | undefined;
  const visit = (node: TypeScript.Node): void => {
    if (found !== undefined) return;
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
      found = { node, at: node.getStart(sourceFile), message: "JSX is not JavaScript the engine can run" };
      return;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.LessThanToken && text.startsWith("<!--", node.operatorToken.end - 1)) {
      found = { node, at: node.operatorToken.end - 1, message: "`<!--` starts a comment in the engine but not in this check; put a space after `<`" };
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/**
 * Parses `source` inside the exact text the engine compiles (the bridge call around
 * {@link ORCHESTRATION_SCRIPT_WRAPPER_PREFIX} + source + {@link ORCHESTRATION_SCRIPT_WRAPPER_SUFFIX}) and returns why it
 * is refused, or an empty list when the script stays inside the wrapper. Refused: a script that closes the wrapper
 * early and adds code after it (`outside_wrapper`), a script that does not parse or uses syntax the engine cannot
 * run (`syntax`), and every script when the `typescript` package cannot be loaded (`parser_unavailable`). A script the
 * parser cannot finish (it overflows the stack on deep nesting) is refused as `syntax`.
 */
export function checkOrchestrationScriptShape(source: string): readonly OrchestrationShapeFinding[] {
  try {
    return checkShape(source);
  } catch (error) {
    const why = error instanceof RangeError ? "it is nested too deeply" : "the parser stopped on it";
    return [{ reason: "syntax", line: 1, column: 1, message: `the script could not be parsed: ${why}` }];
  }
}

function parseComposedScript(ts: TypeScriptModule, composed: Composed): TypeScript.SourceFile {
  return ts.createSourceFile(PARSE_FILE, composed.text, { languageVersion: ts.ScriptTarget.Latest }, false, ts.ScriptKind.JS);
}

function checkShape(source: string): readonly OrchestrationShapeFinding[] {
  const parser = loadParser();
  if ("error" in parser) return [{ reason: "parser_unavailable", line: 1, column: 1, message: parser.error }];
  const { ts } = parser;
  const composed = compose(source);
  const at = (reason: OrchestrationShapeReason, offset: number, message: string): OrchestrationShapeFinding => ({
    reason, ...scriptPosition(source, composed, offset), message
  });
  const sourceFile = parseComposedScript(ts, composed);

  // A wrapper body that ends before the suffix's `}` was closed by the script; report that `}` even when the text
  // after it does not parse, since that is what the script tried to do.
  const found = wrapperArrow(ts, sourceFile);
  if (found !== undefined && found.arrow.body.getStart(sourceFile) === composed.bodyOpen && found.arrow.body.end < composed.bodyEnd) {
    return [at("outside_wrapper", found.arrow.body.end - 1, "the script closes the wrapper's body here; code after it would run outside the wrapper")];
  }

  const diagnostics = syntaxDiagnostics(ts, sourceFile);
  if (diagnostics.length > 0) {
    return diagnostics.slice(0, ORCHESTRATION_SCAN_MAX_FINDINGS).map((diagnostic) =>
      at("syntax", diagnostic.start ?? composed.text.length, ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")));
  }

  const mismatch = shapeMismatch(ts, sourceFile, composed);
  if (mismatch !== undefined) {
    return [at("outside_wrapper", mismatch.getStart(sourceFile), "the script does not stay inside the wrapper the engine puts around it")];
  }

  const divergent = divergentNode(ts, sourceFile);
  if (divergent !== undefined) return [at(divergent.message.startsWith("JSX") ? "syntax" : "outside_wrapper", divergent.at, divergent.message)];
  return [];
}

/** The interpreter's agent id when options do not supply one. */
const DEFAULT_AGENT = "researcher";

function unparenthesize(ts: TypeScriptModule, expression: TypeScript.Expression): TypeScript.Expression {
  while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
  return expression;
}

function literalText(ts: TypeScriptModule, expression: TypeScript.Expression): string | undefined {
  const value = unparenthesize(ts, expression);
  return ts.isStringLiteralLike(value) ? value.text : undefined;
}

/** Reads the effective agent option when it is static, or undefined for a computed choice. */
function staticAgentId(ts: TypeScriptModule, args: readonly TypeScript.Expression[]): string | undefined {
  const [prompt, options] = args;
  if ((prompt !== undefined && ts.isSpreadElement(prompt)) || (options !== undefined && ts.isSpreadElement(options))) return undefined;
  if (options === undefined) return DEFAULT_AGENT;
  const value = unparenthesize(ts, options);
  if (value.kind === ts.SyntaxKind.NullKeyword) return DEFAULT_AGENT;
  if (!ts.isObjectLiteralExpression(value)) return undefined;

  // A later property wins; a spread or computed key might supply the option instead of an earlier literal.
  let hasExplicitPrototype = false;
  for (let i = value.properties.length - 1; i >= 0; i -= 1) {
    const property = value.properties[i]!;
    if (ts.isSpreadAssignment(property)) return undefined;
    const { name } = property;
    const computed = ts.isComputedPropertyName(name);
    const key = computed ? literalText(ts, name.expression) : name.text;
    if (key === undefined) return undefined;
    if (key === "agent") return ts.isPropertyAssignment(property) ? literalText(ts, property.initializer) : undefined;
    if (key === "__proto__" && !computed && ts.isPropertyAssignment(property)) hasExplicitPrototype = true;
  }
  return hasExplicitPrototype ? undefined : DEFAULT_AGENT;
}

/**
 * Reads literal/default IDs from calls to the unshadowed `agent(…)` identifier, with a flag for computed options.
 * This is not an evaluation or shape check. If parsing or binding fails, there is no reading; the run still owns
 * parse refusals and the dispatch allowlist.
 */
export function readOrchestrationScriptAgents(source: string): { readonly ids: readonly string[]; readonly computed: boolean } | undefined {
  const parser = loadParser();
  if ("error" in parser) return undefined;
  const { ts } = parser;
  const composed = compose(source);
  try {
    const sourceFile = parseComposedScript(ts, composed);
    const wrapper = wrapperArrow(ts, sourceFile);
    if (wrapper === undefined || wrapper.arrow.body.getStart(sourceFile) !== composed.bodyOpen || wrapper.arrow.body.end !== composed.bodyEnd) return undefined;

    let checker: TypeScript.TypeChecker | undefined;
    const ids = new Set<string>();
    let computed = false;
    const pending: TypeScript.Node[] = [wrapper.arrow.body];
    while (pending.length > 0) {
      const node = pending.pop()!;
      if (ts.isCallExpression(node)) {
        const target = unparenthesize(ts, node.expression);
        if (ts.isIdentifier(target) && target.text === "agent") {
          checker ??= scriptProgram(ts, sourceFile).getTypeChecker();
          // The realm's API is a global, not declared in this program. A local symbol may hold any value.
          if (checker.getSymbolAtLocation(target) === undefined) {
            const id = staticAgentId(ts, node.arguments);
            if (id === undefined) computed = true;
            else ids.add(id);
          }
        }
      }
      ts.forEachChild(node, (child) => { pending.push(child); });
    }
    return { ids: [...ids].sort(), computed };
  } catch {
    return undefined;
  }
}

/** Browser-style network globals a script may call. The realm has none of them, so a call fails network_disabled. */
export const ORCHESTRATION_NETWORK_GLOBALS = Object.freeze(["fetch", "XMLHttpRequest", "WebSocket", "EventSource"]);

/** A use of a network global, with its line as the approval card numbers it (lines split on `\n`). */
export interface OrchestrationNetworkUse {
  readonly token: string;
  readonly line: number;
}

const DECLARING_KEYWORDS: ReadonlySet<string> = new Set(["const", "let", "var", "function", "class"]);

/**
 * Uses of {@link ORCHESTRATION_NETWORK_GLOBALS} in `source`, in source order, one per token and line, for the
 * approval card's warning. A reading aid like the agent list, not a boundary: strings, comments, member names,
 * object keys and `typeof` checks do not count, and a name the script declares itself is left out.
 */
export function readOrchestrationNetworkUses(source: string): readonly OrchestrationNetworkUse[] {
  const tokens = tokenize(source);
  const declared = new Set<string>();
  tokens.forEach((token, k) => {
    const previous = tokens[k - 1];
    if (token.kind === "ident" && previous?.kind === "ident" && DECLARING_KEYWORDS.has(previous.text)) declared.add(token.text);
  });
  // The tokenizer also starts a line at `\r`, U+2028 and U+2029; the card splits on `\n` only.
  const lineStarts = [0];
  for (let k = 0; k < source.length; k += 1) {
    if (isOrchestrationLineTerminator(source[k]) && !(source[k] === "\n" && source[k - 1] === "\r")) lineStarts.push(k + 1);
  }
  const cardLine = (line: number, column: number): number => {
    const at = (lineStarts[line - 1] ?? 0) + column - 1;
    let count = 1;
    for (let k = source.indexOf("\n"); k >= 0 && k < at; k = source.indexOf("\n", k + 1)) count += 1;
    return count;
  };
  const uses: OrchestrationNetworkUse[] = [];
  tokens.forEach((token, k) => {
    if (token.kind !== "ident" || !ORCHESTRATION_NETWORK_GLOBALS.includes(token.text) || declared.has(token.text)) return;
    const previous = tokens[k - 1];
    if (isMemberName(tokens, k) || (previous?.kind === "ident" && previous.text === "typeof")) return;
    const line = cardLine(token.line, token.column);
    if (uses.length < ORCHESTRATION_SCAN_MAX_FINDINGS && !uses.some((use) => use.token === token.text && use.line === line)) uses.push({ token: token.text, line });
  });
  return uses;
}

/** How many network uses the card line names before it adds "and more". */
const WARNING_MAX_USES = 3;

/**
 * The approval card's network line for `script`, or undefined when the card can read no network use. Only fixed
 * token names and line numbers appear; no script text is copied.
 */
export function orchestrationNetworkWarningLine(script: string): string | undefined {
  const uses = readOrchestrationNetworkUses(script);
  if (uses.length === 0) return undefined;
  const named = uses.slice(0, WARNING_MAX_USES).map((use) => `${use.token} at line ${use.line}`).join(", ");
  const more = uses.length > WARNING_MAX_USES ? ", and more" : "";
  return `This script uses the network (${named}${more}); it will be refused: scripts run in a sandbox with the network off.`;
}
