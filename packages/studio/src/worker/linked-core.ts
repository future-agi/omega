// What omega dev says when a project's Omega core is a link that Studio does not load: one concern. The refusal itself is
// module-scope.ts's, one sentence for every reason; this reads the project's folder afterwards, and only when the copy there is
// a link out of the project it names that link, its version and the ways that work. Nothing of it is imported or run.
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { PUBLISHED_CORE } from "../module-scope.js";
import { regExpTest } from "../own-fields.js";
import { readProjectJson } from "../project/project-text.js";

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const SHELL_SAFE = /^[\w./@+-]+$/u;

/** The refusal for a project whose published core is a link out of it, or undefined: then the general sentence stands. `version`: this omega's. */
export function linkedCoreRefusal(folder: string, version: string): string | undefined {
  try {
    const root = realpathSync(folder),
      slot = path.join(root, "node_modules", ...PUBLISHED_CORE.split("/"));
    if (lstatSync(slot, { throwIfNoEntry: false })?.isSymbolicLink() !== true) return undefined;
    const target = realpathSync(slot),
      way = path.relative(root, target).split(path.sep).join("/");
    // pnpm keeps each package as a link into its own store: that is no core which somebody linked.
    if (!way.startsWith("../") || way.includes("/.pnpm/")) return undefined;
    const found = readProjectJson(path.join(target, "package.json")) as {
      readonly version?: unknown;
    };
    const linked =
      Object.hasOwn(found, "version") &&
      typeof found.version === "string" &&
      regExpTest(VERSION, found.version)
        ? ` ${found.version}`
        : "";
    return (
      `Studio refused this project's own Omega core${linked}: node_modules/${PUBLISHED_CORE} is a link to a folder outside the project, and Studio loads a project's core only from a real folder in it. ` +
      `Install the published one with npm install ${PUBLISHED_CORE}@${version}, or put a copy of the linked one in its place with npm install --install-links ${regExpTest(SHELL_SAFE, way) ? way : "<its folder>"}.`
    );
  } catch {
    return undefined;
  }
}
