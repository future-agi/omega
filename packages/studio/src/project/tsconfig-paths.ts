// The path aliases of a tsconfig.json: one concern. TypeScript and bundlers read `compilerOptions.paths`; Node does not, and
// takes "@/lib/greeting.ts" for a package "@/lib". A load error can then say what the name is, and the relative import that
// works. Read only for that message: nothing here changes what is loaded.

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { insideProject } from "./import-site.js";

const MAX_BYTES = 1_000_000;
/** How many `extends` are followed. */
const MAX_EXTENDS = 5;
const EXTENSIONS = ["", ".ts", ".mts", ".js", ".mjs", ".cts", ".cjs", "/index.ts", "/index.js"];

export interface PathAlias {
  /** The file of the project it stands for, when it is there. */
  readonly file: string | undefined;
  /** Whether it leads out of the project, from where Studio loads nothing. */
  readonly outside: boolean;
}

/** JSON with comments and trailing commas, as a tsconfig.json may hold; a string keeps what it says. */
export function parseJsonWithComments(text: string): unknown {
  const kept = text.replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (part) =>
    part.startsWith('"') ? part : " ",
  );
  return JSON.parse(
    kept.replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, (part) => (part === "," ? "" : part)),
  );
}

const own = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;

/** The `paths` in force for a tsconfig.json (its own, else those it extends) and the folder they start from. */
function pathsOf(
  file: string,
  left: number,
): { readonly paths: object; readonly base: string } | undefined {
  let config: unknown;
  try {
    if (statSync(file).size > MAX_BYTES) return undefined;
    config = parseJsonWithComments(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
  const options = own(config, "compilerOptions");
  const paths = own(options, "paths");
  const baseUrl = own(options, "baseUrl");
  if (paths !== null && typeof paths === "object") {
    return {
      paths,
      base: path.resolve(path.dirname(file), typeof baseUrl === "string" ? baseUrl : "."),
    };
  }
  const parent = own(config, "extends");
  if (left === 0 || typeof parent !== "string" || !/^\.\.?\//.test(parent)) return undefined;
  const parentFile = path.resolve(path.dirname(file), parent);
  return pathsOf(parentFile.endsWith(".json") ? parentFile : `${parentFile}.json`, left - 1);
}

/** What stands for the `*` of `pattern` in `specifier`; undefined when it does not match. */
function starOf(pattern: string, specifier: string): string | undefined {
  const at = pattern.indexOf("*");
  if (at < 0) return pattern === specifier ? "" : undefined;
  const [before, after] = [pattern.slice(0, at), pattern.slice(at + 1)];
  return specifier.length >= before.length + after.length &&
    specifier.startsWith(before) &&
    specifier.endsWith(after)
    ? specifier.slice(before.length, specifier.length - after.length)
    : undefined;
}

/** The alias of the nearest tsconfig.json (from the importer's folder up to the project's root) that `specifier` uses. */
export function pathAliasOf(
  specifier: string,
  importer: string,
  root: string,
): PathAlias | undefined {
  for (let folder = path.dirname(importer); ; folder = path.dirname(folder)) {
    const relative = path.relative(root, folder);
    if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
    const file = path.join(folder, "tsconfig.json");
    if (existsSync(file)) {
      const found = pathsOf(file, MAX_EXTENDS);
      if (found === undefined) return undefined;
      for (const [pattern, targets] of Object.entries(found.paths)) {
        const star = starOf(pattern, specifier);
        if (star === undefined) continue;
        const files = (Array.isArray(targets) ? targets : [])
          .filter((target): target is string => typeof target === "string")
          .flatMap((target) =>
            EXTENSIONS.map(
              (extension) =>
                `${path.resolve(
                  found.base,
                  target.replaceAll("*", () => star),
                )}${extension}`,
            ),
          );
        const there = files.find(
          (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
        );
        const target = there === undefined ? files[0] : realpathSync(there);
        const outside = target !== undefined && !insideProject(target, root);
        return { file: outside ? undefined : there, outside };
      }
      return undefined;
    }
    if (relative === "") return undefined;
  }
}
