// Import failures as named load errors. A package the module imports but the project has not installed
// becomes one `missing_dependency` error that names the package and says how to install it, rather than a
// resolver stack trace.

import { existsSync } from "node:fs";
import path from "node:path";
import type { StudioEntryLoadError } from "@omega/studio-protocol";

const OMEGA_CORE_PACKAGES = new Set(["@future-agi/omega-core", "@omega/core"]);

export function importLoadError(error: unknown, entry: { readonly id: string; readonly module: string; readonly root: string }): StudioEntryLoadError {
  if (error instanceof StudioLoadTooLong) return tooLongLoadError(error, entry);
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const message = error instanceof Error ? error.message : String(error), named = namedLoadError(error, entry); if (named !== undefined) return named;
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
    const pkg = message.match(/Cannot find package '([^']+)'/)?.[1];
    if (pkg !== undefined) {
      const hint = installHint(pkg, OMEGA_CORE_PACKAGES.has(pkg)
        ? ", or in an Omega source checkout scaffold with `omega init` (or link `@omega/core` to the checkout's `packages/core`)"
        : "");
      return {
        code: "missing_dependency",
        message: `Entry "${entry.id}" needs the package "${pkg}", which is not installed in this project (imported from ${entry.module}).`,
        hint
      };
    }
    const file = message.match(/Cannot find module '([^']+)'/)?.[1];
    if (file !== undefined) {
      const shown = path.isAbsolute(file) ? `./${path.relative(entry.root, file).split(path.sep).join("/")}` : file;
      const source = path.isAbsolute(file) ? typeScriptSourceOf(file) : undefined;
      if (source !== undefined) {
        // tsc's NodeNext style (`./tools.js` for tools.ts) works under tsx, not under Node's type stripping, which
        // omega dev runs TypeScript with: the file the import names really is missing, its source is not.
        const sourceShown = `${shown.slice(0, shown.length - path.extname(file).length)}${path.extname(source)}`;
        return {
          code: "module_failed",
          message: `Entry "${entry.id}": ${entry.module} imports ${shown}, which does not exist; its TypeScript source ${sourceShown} does. omega dev runs TypeScript with Node's type stripping, which does not map a ${path.extname(file)} import to the ${path.extname(source)} file.`,
          hint: `Import ${sourceShown} instead of ${shown} (TypeScript allows it with "allowImportingTsExtensions" and "noEmit" or "rewriteRelativeImportExtensions"), then save the file or restart omega dev.`
        };
      }
      return {
        code: "module_failed",
        message: `Entry "${entry.id}": ${entry.module} imports ${shown}, which does not exist.`,
        hint: "Fix the import path in that module."
      };
    }
  }
  // Node reports invalid JSON as a SyntaxError whose message starts with the file's absolute path and quotes the start of
  // its content. This message can reach crash telemetry, so name the file relative to the project and leave the content out.
  if (error instanceof Error && error.name === "SyntaxError") {
    const file = message.match(/^(.+\.json): /)?.[1];
    if (file !== undefined) {
      const relative = path.relative(entry.root, file);
      const inside = path.isAbsolute(file) && relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
      const shown = inside ? `./${relative.split(path.sep).join("/")}` : path.basename(file);
      return {
        code: "module_failed",
        message: `Entry "${entry.id}": ${entry.module} loads ${shown}, which is not valid JSON.`,
        hint: `Fix the JSON in ${shown}, then save or restart omega dev.`
      };
    }
  }
  return {
    code: "module_failed",
    message: `Entry "${entry.id}": importing ${entry.module} failed: ${error instanceof Error ? `${error.name}: ` : ""}${reasonOf(message)}`,
    hint: null
  };
}

/** How many of a list of reasons a load error gives in full; the rest are counted. */
const REASONS_SHOWN = 5;
/** The longest list of reasons a load error gives, each of them whole: a cut could leave a part of an env value that the mask no longer knows. */
const REASONS_MAX_LENGTH = 1_000;

/**
 * The first lines that announce the reasons of a wrong definition. The core throws a plain Error, so these words are what
 * tells its check from an error of the project's own code, whose further lines can hold anything.
 */
const DEFINITION_CHECKS: ReadonlySet<string> = new Set([
  "Invalid workflow definition:", "Invalid AgentWorkflow:", "Invalid AgentSpec:", "Invalid AgentBlueprint:", "Agent contract blocked:"
]);
/** One reason of such a check: where in the definition, then what is wrong there. */
const DEFINITION_REASON = /^\$[^\s:]*: \S/;

/**
 * An error's message as one line: its first. One of Omega's own checks of a definition ("Invalid workflow definition:", then
 * one reason on each line, as "$.edges[2].target: …") gives its reasons on that line too: they say where to look, and the
 * terminal and the page show one line. No further line of any other error is shown: it may quote the project's code or a value.
 */
export function reasonOf(message: string): string {
  const [first = "", ...rest] = message.split("\n").map((line) => line.trim());
  const reasons = DEFINITION_CHECKS.has(first) ? rest.filter((line) => DEFINITION_REASON.test(line)) : [];
  if (reasons.length === 0) return first;
  let shown = "", count = 0;
  for (const reason of reasons.slice(0, REASONS_SHOWN)) {
    if (shown.length + 1 + reason.length > REASONS_MAX_LENGTH) break;
    shown = `${shown} ${reason}`; count += 1;
  }
  const more = reasons.length - count;
  if (count === 0) return `${first} ${more} reason${more === 1 ? "" : "s"}, too long to show.`;
  return `${first}${shown}${more > 0 ? ` (and ${more} more)` : ""}`;
}

/**
 * The TypeScript file a missing `.js`/`.mjs`/`.cjs` import stands for, when exactly that source exists beside it.
 * Only the extensions the protected worker loads: it refuses `.tsx` (SOURCE_FORMAT_UNSUPPORTED), and Node does not
 * strip types under node_modules, so pointing at either would trade this error for a worse one.
 */
const TYPESCRIPT_SOURCES: Readonly<Record<string, readonly string[]>> = { ".js": [".ts"], ".mjs": [".mts"], ".cjs": [".cts"] };

function typeScriptSourceOf(missing: string): string | undefined {
  if (missing.split(/[\\/]/).includes("node_modules")) return undefined;
  const extension = path.extname(missing);
  const stem = missing.slice(0, missing.length - extension.length);
  return (TYPESCRIPT_SOURCES[extension] ?? []).map((candidate) => `${stem}${candidate}`).find((candidate) => existsSync(candidate));
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { namedLoadError } from "./entry-errors.js";
import { installHint } from "./install-name.js";
import { StudioLoadTooLong, tooLongLoadError } from "./load-limit.js";
