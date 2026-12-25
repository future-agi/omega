// Where the project's own code imports something: one concern. Node names the file it could not load, not the line that asked
// for it, and says nothing about a decorator but "Invalid or unexpected token". Only the project's modules are read as text,
// from the entry's module along its relative imports: never a file of another kind (a .json, a .env), one outside the project
// or one in node_modules. What leaves here is a file, a line and, for an import, its specifier as written.

import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

/** Bounds of the walk: a load error is worth a look, not a scan of a large project. */
const MAX_FILES = 200;
const MAX_FILE_BYTES = 1_000_000;

/** The files that hold code Studio loads; nothing else is opened. */
const MODULE = /\.[cm]?[jt]s$/;
/** What Studio loads: those, and data an import names. */
const LOADED = /\.(?:[cm]?[jt]s|json)$/;

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(["'])([^"'\n]+)\1/g;

/** Comments, strings and templates: an "@" in one is text, not code. */
const TEXT =
  /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\[\s\S])*`/g;
/** `@name` where a decorator of a class or a method stands: first on its line, or after a brace or a semicolon. */
const DECORATOR = /(?:^|[;{}])[ \t]*(?:export\s+(?:default\s+)?)?@[A-Za-z_$][\w$.]*/gm;
const NEXT_DECORATOR = /^\s*@[A-Za-z_$][\w$.]*/;
const CLASS = /^\s*(?:(?:export|default|abstract)\s+)*class\b/;
/** A method's name, with its brackets still to come. */
const METHOD =
  /^\s*(?:(?:public|private|protected|static|override|async|get|set)\s+)*\*?\s*#?[A-Za-z_$][\w$]*(?=\s*\()/;
/** What follows a method's brackets: its body, perhaps after a return type. */
const BODY = /^\s*(?::[^;{]*)?\{/;

export interface ImportLine {
  /** Relative to the project, as "./src/agent.ts:3". */
  readonly at: string;
  /** The import's specifier as written. */
  readonly specifier: string;
}

interface SourceText {
  readonly file: string;
  readonly text: string;
}

const blank = (text: string): string => text.replace(/[^\n]/g, " ");

/** Whether `file`, a path with its links resolved, is inside the project. */
export function insideProject(file: string, root: string): boolean {
  const relative = path.relative(realpathSync(root), file);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** The module inside the project with its links resolved, or undefined for any other file and for one too large. */
function sourceOf(file: string, root: string): SourceText | undefined {
  try {
    const real = realpathSync(file);
    if (!MODULE.test(real) || !insideProject(real, root)) return undefined;
    if (path.relative(realpathSync(root), real).split(path.sep).includes("node_modules"))
      return undefined;
    const stats = statSync(real);
    if (!stats.isFile() || stats.size > MAX_FILE_BYTES) return undefined;
    // Comments keep their line breaks, so a line number stays right: an import in one is no import.
    const text = readFileSync(real, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, blank)
      .replace(/^[ \t]*\/\/.*$/gm, blank);
    return { file: real, text };
  } catch {
    return undefined;
  }
}

function lineAt(source: SourceText, index: number, root: string): string {
  const line = source.text.slice(0, index).split("\n").length;
  return `./${path.relative(realpathSync(root), source.file).split(path.sep).join("/")}:${line}`;
}

const relativeImport = (specifier: string): boolean => /^\.\.?\//.test(specifier);

/** The entry's module, then the modules it imports by a relative path, nearest first. */
function* projectSources(entry: string, root: string): Generator<SourceText> {
  const seen = new Set<string>();
  const next = [entry];
  while (next.length > 0 && seen.size < MAX_FILES) {
    const source = sourceOf(next.shift()!, root);
    if (source === undefined || seen.has(source.file)) continue;
    seen.add(source.file);
    yield source;
    for (const found of source.text.matchAll(SPECIFIER)) {
      if (relativeImport(found[2]!)) next.push(path.resolve(path.dirname(source.file), found[2]!));
    }
  }
}

/** The first line of `importer` that imports what `matches` accepts. */
export function importIn(
  importer: string,
  root: string,
  matches: (specifier: string) => boolean,
): ImportLine | undefined {
  const source = sourceOf(importer, root);
  if (source === undefined) return undefined;
  for (const found of source.text.matchAll(SPECIFIER)) {
    if (!matches(found[2]!)) continue;
    return {
      at: lineAt(source, found.index + found[0].indexOf(found[1]!), root),
      specifier: found[2]!,
    };
  }
  return undefined;
}

const realOf = (file: string): string => {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
};

/** The line that imports `target` (an absolute path), in the entry's module or in a module it reaches. */
export function importOf(entry: string, root: string, target: string): ImportLine | undefined {
  const wanted = realOf(target);
  for (const source of projectSources(entry, root)) {
    const found = importIn(
      source.file,
      root,
      (specifier) =>
        relativeImport(specifier) &&
        realOf(path.resolve(path.dirname(source.file), specifier)) === wanted,
    );
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The first file of the project that the entry's module, or one it reaches, imports and that is of a kind Studio does not load. */
export function unsupportedImportOf(entry: string, root: string): string | undefined {
  for (const source of projectSources(entry, root)) {
    for (const found of source.text.matchAll(SPECIFIER)) {
      if (!relativeImport(found[2]!)) continue;
      const file = realOf(path.resolve(path.dirname(source.file), found[2]!));
      if (LOADED.test(file) || !insideProject(file, root)) continue;
      if (statSync(file, { throwIfNoEntry: false })?.isFile() === true) return file;
    }
  }
  return undefined;
}

/** The index after the brackets that start at `index` (past spaces), or `index` when none do. */
function afterBrackets(code: string, index: number): number {
  const start = index + /^\s*/.exec(code.slice(index))![0].length;
  if (code[start] !== "(") return index;
  for (let at = start, depth = 0; at < code.length; at += 1) {
    if (code[at] === "(") depth += 1;
    else if (code[at] === ")") depth -= 1;
    if (depth === 0) return at + 1;
  }
  return index;
}

/** Whether a class or a method follows the decorator that ends at `index`, past its brackets and further decorators. */
function decoratesCode(code: string, index: number): boolean {
  let end = afterBrackets(code, index);
  for (let next = NEXT_DECORATOR.exec(code.slice(end)); next !== null; ) {
    end = afterBrackets(code, end + next[0].length);
    next = NEXT_DECORATOR.exec(code.slice(end));
  }
  if (CLASS.test(code.slice(end))) return true;
  const method = METHOD.exec(code.slice(end));
  return method !== null && BODY.test(code.slice(afterBrackets(code, end + method[0].length)));
}

/** The line of the first decorator of a class or a method, in the entry's module or in a module it reaches. */
export function decoratorIn(entry: string, root: string): string | undefined {
  for (const source of projectSources(entry, root)) {
    const code = source.text.replace(TEXT, blank);
    for (const found of code.matchAll(DECORATOR)) {
      const end = found.index + found[0].length;
      if (decoratesCode(code, end)) return lineAt(source, code.lastIndexOf("@", end - 1), root);
    }
  }
  return undefined;
}
