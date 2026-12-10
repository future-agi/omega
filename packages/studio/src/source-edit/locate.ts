// Where a node's own code is, read from the project's files without running them: one concern. The entry's module
// declares the step (`toolStep("check", checkOrder, …)`, any `<kind>Step("<id>", …)` helper, or a plain `{ id: "<id>",
// … }` node). A tool or agent step's second argument names its tool or agent: its declaration is found in the same
// file, or in the file it is imported from by a relative path (one hop), resolved as omega dev's loaders resolve it: the
// name as written when it names a source file (or a `.js` name written for its `.ts` file), else the name with each
// source extension, then its folder's `index` file (`./tools`, `./lib`). Nothing else is followed: no package import,
// no re-export chain, no `import()`. What cannot be found (or is not code, such as `./data.json`) is said as it is: the
// step itself, else the whole module. The files are opened only through `read`, which the routes give the
// project-only guard (guard.ts); a file it refuses for where it is (outside the project, a link) refuses the request.

import path from "node:path";
import type { StudioSourceKind, StudioSourceRange } from "@omega/studio-protocol";
import { matchBracket, statementEnd, tokenize, type Token } from "./scan.js";

export interface StudioLocatedSource {
  /** The absolute file the node's code is in (the guard checked it as it was read). */
  readonly file: string;
  readonly content: string;
  readonly kind: StudioSourceKind;
  readonly symbol: string | null;
  readonly range: StudioSourceRange | null;
}

export interface StudioLocateInput {
  /** The entry's module file (absolute). */
  readonly module: string;
  readonly nodeId: string;
  /** The node's kind in the graph (`tool`, `agent`, …). */
  readonly nodeKind: string;
  /** Reads a file the locator wants, or throws (outside the project, not a source file). */
  readonly read: (file: string) => Promise<string>;
}

/** Extensions tried, in order, for a relative import written without one (or with `.js` for a `.ts` file). */
const RESOLVE = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx"];
const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

export async function locateNodeSource(input: StudioLocateInput): Promise<StudioLocatedSource> {
  const content = await input.read(input.module);
  const tokens = tokenize(content);
  const step = findStep(tokens, input.nodeId);
  if (step === undefined) return { file: input.module, content, kind: "module", symbol: null, range: null };
  const stepRange = rangeOf(content, tokens[step.first]!.start, tokens[step.last]!.end);
  const kind: StudioSourceKind | undefined = input.nodeKind === "tool" ? "tool" : input.nodeKind === "agent" ? "agent" : undefined;
  if (kind === undefined || step.symbol === undefined) return { file: input.module, content, kind: "step", symbol: null, range: stepRange };
  const here = findDeclaration(tokens, step.symbol);
  if (here !== undefined) return { file: input.module, content, kind, symbol: step.symbol, range: rangeOf(content, here.start, here.end) };
  const imported = findImport(tokens, step.symbol);
  if (imported !== undefined) {
    const target = await resolveImport(input, imported.from);
    if (target !== undefined) {
      const declared = findDeclaration(tokenize(target.content), imported.name);
      if (declared !== undefined) {
        return { file: target.file, content: target.content, kind, symbol: imported.name, range: rangeOf(target.content, declared.start, declared.end) };
      }
    }
  }
  return { file: input.module, content, kind: "step", symbol: null, range: stepRange };
}

interface StepFound {
  readonly first: number;
  readonly last: number;
  /** The tool or agent the step names by a plain name (its second argument), if it does. */
  readonly symbol?: string;
}

/** `xxxStep("<id>", …)` (first), else a node object `{ id: "<id>", … }`. */
function findStep(tokens: readonly Token[], nodeId: string): StepFound | undefined {
  for (let index = 0; index + 2 < tokens.length; index += 1) {
    const [name, open, id] = [tokens[index]!, tokens[index + 1]!, tokens[index + 2]!];
    if (name.kind !== "name" || !/Step$/.test(name.text) || open.text !== "(" || id.kind !== "string" || id.text !== nodeId) continue;
    const close = matchBracket(tokens, index + 1);
    if (close < 0) continue;
    const comma = tokens[index + 3];
    const arg = tokens[index + 4];
    const after = tokens[index + 5];
    const plain = comma?.text === "," && arg?.kind === "name" && (after?.text === "," || after?.text === ")");
    return { first: index, last: close, ...(plain ? { symbol: arg.text } : {}) };
  }
  for (let index = 1; index + 2 < tokens.length; index += 1) {
    const [key, colon, id] = [tokens[index]!, tokens[index + 1]!, tokens[index + 2]!];
    if (key.text !== "id" || colon.text !== ":" || id.kind !== "string" || id.text !== nodeId) continue;
    const open = enclosingBrace(tokens, index);
    if (open < 0) continue;
    const close = matchBracket(tokens, open);
    if (close > index) return { first: open, last: close };
  }
  return undefined;
}

/** The `{` of the object literal a token sits in directly. */
function enclosingBrace(tokens: readonly Token[], at: number): number {
  let depth = 0;
  for (let index = at - 1; index >= 0; index -= 1) {
    const text = tokens[index]!.kind === "punct" ? tokens[index]!.text : "";
    if (text === "}" || text === ")" || text === "]") depth += 1;
    else if (text === "{" || text === "(" || text === "[") {
      if (depth === 0) return text === "{" ? index : -1;
      depth -= 1;
    }
  }
  return -1;
}

/** `[export] const|let|var <name> = …` or `[export] [async] function <name>(…) {…}`: its offsets, from `export` on. */
function findDeclaration(tokens: readonly Token[], name: string): { readonly start: number; readonly end: number } | undefined {
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    const token = tokens[index]!;
    const begin = (at: number) => {
      let first = at;
      if (tokens[first - 1]?.text === "async") first -= 1;
      if (tokens[first - 1]?.text === "export") first -= 1;
      return tokens[first]!.start;
    };
    if ((token.text === "const" || token.text === "let" || token.text === "var") && token.kind === "name" && tokens[index + 1]!.text === name) {
      let equals = index + 2;
      if (tokens[equals]?.text === ":") equals = skipTypeAnnotation(tokens, equals);
      if (tokens[equals]?.text !== "=") continue;
      const last = statementEnd(tokens, equals);
      if (last < 0) continue;
      return { start: begin(index), end: tokens[last]!.end };
    }
    if (token.text === "function" && token.kind === "name" && tokens[index + 1]!.text === name) {
      const body = tokens.findIndex((item, at) => at > index && item.text === "{" && tokens[at - 1]?.text !== "=" && depthBalanced(tokens, index + 2, at));
      if (body < 0) continue;
      const close = matchBracket(tokens, body);
      if (close < 0) continue;
      return { start: begin(index), end: tokens[close]!.end };
    }
  }
  return undefined;
}

/** A `const x: T = …` annotation: the index of its `=` (brackets in the type are skipped whole). */
function skipTypeAnnotation(tokens: readonly Token[], colon: number): number {
  for (let index = colon + 1; index < tokens.length; index += 1) {
    const text = tokens[index]!.text;
    if (tokens[index]!.kind === "punct" && (text === "(" || text === "[" || text === "{")) { index = matchBracket(tokens, index); if (index < 0) return -1; continue; }
    if (text === "=" || text === ";") return index;
  }
  return -1;
}

/** Parentheses between `from` and `to` are balanced (so a `{` at `to` is the function body, not a parameter default). */
function depthBalanced(tokens: readonly Token[], from: number, to: number): boolean {
  let depth = 0;
  for (let index = from; index < to; index += 1) {
    if (tokens[index]!.text === "(") depth += 1;
    if (tokens[index]!.text === ")") depth -= 1;
  }
  return depth === 0;
}

/** `import { a, b as <local> } from "<from>"`: the name the other file exports, and where from. */
function findImport(tokens: readonly Token[], local: string): { readonly name: string; readonly from: string } | undefined {
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index]!.text !== "import" || tokens[index]!.kind !== "name") continue;
    let open = index + 1;
    if (tokens[open]?.text === "type") continue;
    if (tokens[open]?.kind === "name" && tokens[open + 1]?.text === ",") open += 2;
    if (tokens[open]?.text !== "{") continue;
    const close = matchBracket(tokens, open);
    if (close < 0 || tokens[close + 1]?.text !== "from" || tokens[close + 2]?.kind !== "string") continue;
    const from = tokens[close + 2]!.text;
    for (let at = open + 1; at < close; at += 1) {
      const name = tokens[at]!;
      if (name.kind !== "name" || name.text === "type") continue;
      const alias = tokens[at + 1]?.text === "as" ? tokens[at + 2] : undefined;
      if ((alias?.text ?? name.text) === local) return { name: name.text, from };
      if (alias !== undefined) at += 2;
    }
  }
  return undefined;
}

/** The file a relative import names, read through the guard; undefined for a package import or a file that is not there. */
async function resolveImport(input: StudioLocateInput, from: string): Promise<{ readonly file: string; readonly content: string } | undefined> {
  if (!from.startsWith("./") && !from.startsWith("../")) return undefined;
  for (const file of importCandidates(path.resolve(path.dirname(input.module), from))) {
    try { return { file, content: await input.read(file) }; }
    catch (error) {
      if (isNotThere(error)) continue;
      throw error;
    }
  }
  return undefined;
}

/** The files a relative import may be, in the order the loaders try them (exported for its tests). */
export function importCandidates(base: string): string[] {
  if (SOURCE.test(base)) {
    // `./tools.js` written for `tools.ts` (TypeScript's ESM form): the name as written first, then its TypeScript twins.
    const stem = base.replace(/\.(m|c)?js$/, "");
    return [...new Set([base, ...(stem === base ? [] : RESOLVE.map((extension) => stem + extension))])];
  }
  // No source extension (`./tools`, `./lib`, `./tools.config`, `./data.json`): the name with each extension, then its folder's index.
  return [...RESOLVE.map((extension) => base + extension), ...RESOLVE.map((extension) => path.join(base, `index${extension}`))];
}

/** Not there, or not a source file: the next candidate is tried (a refusal for where a file is, is not). */
function isNotThere(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR" || code === "source_not_editable";
}

/** Offsets and 1-based lines of `[start, end)`. */
export function rangeOf(content: string, start: number, end: number): StudioSourceRange {
  const lineAt = (offset: number) => { let line = 1; for (let index = 0; index < offset; index += 1) if (content.charCodeAt(index) === 10) line += 1; return line; };
  return { start, end, startLine: lineAt(start), endLine: lineAt(end) };
}
