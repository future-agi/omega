// Import failures as named load errors. A package the module imports but the project has not installed
// becomes one `missing_dependency` error that names the package and says how to install it, rather than a
// resolver stack trace.

import { existsSync } from "node:fs";
import path from "node:path";
import type { StudioEntryLoadError } from "@omega/studio-protocol";

const OMEGA_CORE_PACKAGES = new Set(["@future-agi/omega-core", "@omega/core"]);

export function importLoadError(error: unknown, entry: { readonly id: string; readonly module: string; readonly root: string }): StudioEntryLoadError {
  const code = textOf(error, "code");
  const message = textOf(error, "message"), named = namedLoadError(error, entry); if (named !== undefined) return named;
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
    const pkg = message.match(/Cannot find package '([\w@./~#-]{1,200})'/)?.[1];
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
    const file = message.match(/Cannot find module '([\p{L}\p{N}\p{M} _./\\:@~#+$()[\]-]{1,1000})'/u)?.[1];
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
          hint: `Import ${sourceShown} instead of ${shown} (TypeScript allows it with "allowImportingTsExtensions" and "noEmit" or "rewriteRelativeImportExtensions"), then restart omega dev.`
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
  if (error instanceof Error && textOf(error, "name") === "SyntaxError") {
    const file = message.match(/^([\p{L}\p{N}\p{M} _./\\:@~#+$()[\]-]{1,1000}\.json): /u)?.[1];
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
  const own = definitionReason(error);
  const { said, hint } = own === undefined ? thrownReason(error, entry.root, entry.module) : { said: `${kindOf(error)}: ${own}`, hint: null };
  return { code: "module_failed", message: `Entry "${entry.id}": importing ${entry.module} failed: ${said}`, hint };
}

/** Why an entry's module, which was imported, is no entry: an error of our own by name, else as in {@link reasonOf}. */
export function entryLoadError(error: unknown, entry: { readonly id: string; readonly module: string; readonly root: string }): StudioEntryLoadError {
  if (error instanceof StudioEntryLoadFailure) return error.loadError;
  const { said, hint } = reasonOf(error, entry.root);
  return { code: "module_failed", message: `Entry "${entry.id}": ${entry.module} could not be loaded: ${said}`, hint };
}

/**
 * Why a definition of the project is refused, or why its code stopped, wherever that is said: the words of Omega's own check,
 * and of any other error its kind, its place and one step, never its text (thrown-error.ts).
 */
export function reasonOf(error: unknown, root: string | undefined): ThrownReason {
  const own = definitionReason(error);
  return own === undefined ? thrownReason(error, root) : { said: own, hint: null };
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
/** A check that says all in its one line. */
const DEFINITION_SENTENCES: ReadonlySet<string> = new Set(["defineWorkflow requires at least one step."]);
/** One reason of such a check: where in the definition, then what is wrong there. */
const DEFINITION_REASON = /^\$[^\s:]*: \S/;

/**
 * What one of Omega's own checks says of a definition, in one line: they name a field, what may stand there, and names and ids of
 * the definition. "Invalid workflow definition:" and the others give one reason on each further line ("$.edges[2].target: …");
 * a line that is no reason is left out: it may quote a value. Undefined for every other error.
 */
export function definitionReason(error: unknown): string | undefined {
  if (textOf(error, "name") === "InvalidAskPolicyError") return askPolicyReason(error);
  const [first = "", ...rest] = textOf(error, "message").split("\n").map((line) => line.trim());
  if (DEFINITION_SENTENCES.has(first)) return first;
  if (!DEFINITION_CHECKS.has(first)) return undefined;
  const reasons = rest.filter((line) => DEFINITION_REASON.test(line));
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

/** The core's sentence on a wrong `askPolicy`, written here again: a project can throw an error of that name with any text. */
function askPolicyReason(error: unknown): string {
  const id = textOf(error, "agentId");
  const whose = /^[A-Za-z0-9._:-]{1,200}$/.test(id) ? `Agent "${id}": askPolicy` : "An agent's askPolicy";
  return `${whose} must be an object or left out. Leave it out to take asks from any agent of the workspace, or set askPolicy: { from: "none" } to take none.`;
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
import { StudioEntryLoadFailure } from "./kinds/kind.js";
import { kindOf, textOf, thrownReason, type ThrownReason } from "./thrown-error.js";
