// Load errors that Node words badly, in words that name the file, the line and a way out: one concern. A file of a kind
// Studio does not load (unsupported-source.ts), a path alias of tsconfig.json that Node takes for a package, and a decorator,
// of which Node says only "Invalid or unexpected token". Any other error is left to module-errors.ts.

import { realpathSync } from "node:fs";
import path from "node:path";
import type { StudioEntryLoadError } from "@omega/studio-protocol";
import { decoratorIn, importIn, importOf } from "./import-site.js";
import { pathAliasOf } from "./tsconfig-paths.js";
import { UnsupportedSourceFile } from "./unsupported-source.js";

interface FailedEntry {
  readonly id: string;
  readonly module: string;
  readonly root: string;
}

const shownFile = (root: string, file: string): string =>
  `./${path.relative(realpathSync(root), file).split(path.sep).join("/")}`;

/** Which line asks for the file, and what to do. */
function unsupportedSourceError(file: string, entry: FailedEntry): StudioEntryLoadError {
  const extension = path.extname(file);
  const kind = extension === "" ? "file without an extension" : `${extension} file`;
  const site = importOf(path.resolve(entry.root, entry.module), entry.root, file);
  const shown = shownFile(entry.root, file);
  return {
    code: "module_failed",
    message:
      site === undefined
        ? `Entry "${entry.id}": ${shown} is a ${kind}, which Studio does not load.`
        : `Entry "${entry.id}": ${site.at} imports ${shown}, and Studio does not load a ${kind}.`,
    hint: /^\.[jt]sx$/i.test(extension)
      ? "Move the code the entry needs into a .ts or .js file, or build this file to JavaScript and import the built file."
      : "Studio loads .js, .mjs, .cjs, .ts, .mts and .cts modules, and .json. Read other files as data in your code.",
  };
}

/** "Cannot find package '@/lib'" for an import that a tsconfig.json calls a path: there is no such package to install. */
function pathAliasError(message: string, entry: FailedEntry): StudioEntryLoadError | undefined {
  const found = message.match(/Cannot find package '([^']+)' imported from (.+)$/m);
  if (found === null || !path.isAbsolute(found[2]!)) return undefined;
  const [pkg, root, importer] = [found[1]!, realpathSync(entry.root), realpathSync(found[2]!)];
  const site = importIn(
    importer,
    root,
    (specifier) => specifier === pkg || specifier.startsWith(`${pkg}/`),
  );
  const alias = site === undefined ? undefined : pathAliasOf(site.text, importer, root);
  if (site === undefined || alias === undefined) return undefined;
  const relative =
    alias.file === undefined
      ? undefined
      : path.relative(path.dirname(importer), alias.file).split(path.sep).join("/");
  const direct =
    relative === undefined
      ? "Import the file by its relative path"
      : `Import "${relative.startsWith("../") ? "" : "./"}${relative}"`;
  return {
    code: "module_failed",
    message: `Entry "${entry.id}": ${site.at} imports "${site.text}", a path of tsconfig.json ("${alias.pattern}"). Studio runs the code with Node, which does not read these paths.`,
    hint: `${direct}, or name the folder under "imports" in package.json, which Node reads.`,
  };
}

function decoratorError(entry: FailedEntry): StudioEntryLoadError | undefined {
  const decorator = decoratorIn(path.resolve(entry.root, entry.module), entry.root);
  if (decorator === undefined) return undefined;
  return {
    code: "module_failed",
    message: `Entry "${entry.id}": ${decorator.at} uses the decorator ${decorator.text}, which Node cannot run.`,
    hint: "Call the function yourself instead of decorating with it, or build the file to JavaScript and name the built file.",
  };
}

/** The error in these words, or undefined for any other. A file that cannot be read to look is no reason to lose the error. */
export function namedLoadError(
  error: unknown,
  entry: FailedEntry,
): StudioEntryLoadError | undefined {
  try {
    if (error instanceof UnsupportedSourceFile) return unsupportedSourceError(error.file, entry);
    if (!(error instanceof Error)) return undefined;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND")
      return pathAliasError(error.message, entry);
    if (error.name === "SyntaxError" && error.message === "Invalid or unexpected token")
      return decoratorError(entry);
  } catch {
    /* the plain words stand */
  }
  return undefined;
}
