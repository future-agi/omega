// Where the project's own code imports something: one concern. Node names the file it could not load, not the line that asked
// for it, and says nothing about a decorator but "Invalid or unexpected token". The project's files are read as text, from
// the entry's module along its relative imports, never outside the project or in node_modules, and only a file, a line and
// the specifier as written leave here.

import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

/** Bounds of the walk: a load error is worth a look, not a scan of a large project. */
const MAX_FILES = 200;
const MAX_FILE_BYTES = 1_000_000;

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(["'])([^"'\n]+)\1/g;
/** `@name` where a decorator can stand: at the start of a line, or after a bracket, comma or semicolon. */
const DECORATOR = /(?:^|[({,;])[ \t]*(@[A-Za-z_$][\w$.]*)/gm;

export interface ProjectLine {
  /** Relative to the project, as "./src/agent.ts:3". */
  readonly at: string;
  /** What stands there: an import's specifier as written, or a decorator's name with its "@". */
  readonly text: string;
}

interface SourceText {
  readonly file: string;
  readonly text: string;
}

/** The file inside the project with its links resolved, or undefined for one outside it, in node_modules, or too large. */
function sourceOf(file: string, root: string): SourceText | undefined {
  try {
    const real = realpathSync(file);
    const relative = path.relative(realpathSync(root), real);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
    if (relative.split(path.sep).includes("node_modules")) return undefined;
    const stats = statSync(real);
    if (!stats.isFile() || stats.size > MAX_FILE_BYTES) return undefined;
    // Comments keep their line breaks, so a line number stays right: an import in one is no import.
    const text = readFileSync(real, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
      .replace(/^[ \t]*\/\/.*$/gm, "");
    return { file: real, text };
  } catch {
    return undefined;
  }
}

function lineAt(source: SourceText, index: number, root: string): string {
  const line = source.text.slice(0, index).split("\n").length;
  return `./${path.relative(realpathSync(root), source.file).split(path.sep).join("/")}:${line}`;
}

/** The entry's module, then the files it imports by a relative path, nearest first. */
function* projectSources(entry: string, root: string): Generator<SourceText> {
  const seen = new Set<string>();
  const next = [entry];
  while (next.length > 0 && seen.size < MAX_FILES) {
    const source = sourceOf(next.shift()!, root);
    if (source === undefined || seen.has(source.file)) continue;
    seen.add(source.file);
    yield source;
    for (const found of source.text.matchAll(SPECIFIER)) {
      if (/^\.\.?\//.test(found[2]!)) next.push(path.resolve(path.dirname(source.file), found[2]!));
    }
  }
}

/** The first line of `importer` that imports what `matches` accepts. */
export function importIn(
  importer: string,
  root: string,
  matches: (specifier: string) => boolean,
): ProjectLine | undefined {
  const source = sourceOf(importer, root);
  if (source === undefined) return undefined;
  for (const found of source.text.matchAll(SPECIFIER)) {
    if (!matches(found[2]!)) continue;
    return { at: lineAt(source, found.index + found[0].indexOf(found[1]!), root), text: found[2]! };
  }
  return undefined;
}

/** The line that imports `target` (an absolute path), in the entry's module or in a file it reaches. */
export function importOf(entry: string, root: string, target: string): ProjectLine | undefined {
  const real = (file: string) => {
    try {
      return realpathSync(file);
    } catch {
      return file;
    }
  };
  const wanted = real(target);
  for (const source of projectSources(entry, root)) {
    const found = importIn(
      source.file,
      root,
      (specifier) =>
        /^\.\.?\//.test(specifier) &&
        real(path.resolve(path.dirname(source.file), specifier)) === wanted,
    );
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The first decorator in the entry's module or in a file it reaches. */
export function decoratorIn(entry: string, root: string): ProjectLine | undefined {
  for (const source of projectSources(entry, root)) {
    const found = DECORATOR.exec(source.text);
    DECORATOR.lastIndex = 0;
    if (found !== null)
      return { at: lineAt(source, found.index + found[0].indexOf("@"), root), text: found[1]! };
  }
  return undefined;
}
