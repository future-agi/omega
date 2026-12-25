// Whether a reader's `npm install` brings every module a staged library names.
//
// rewrite-specifiers.mjs maps the @omega names it finds. This check asks the other way round, of the staged files
// and manifests together: is each name one that npm resolves from this package? So a name nobody mapped, a
// dependency nobody declared and a subpath that is not in the other package's `exports` stop the staging, whichever
// way they were forgotten.

import { readFile, readdir } from "node:fs/promises";
import { isBuiltin } from "node:module";
import path from "node:path";
import { isBrowserAsset } from "./held-text-lint.mjs";
import { isSourceFile, loadTypeScript, moduleSpecifiers } from "./rewrite-specifiers.mjs";
import { HELD_PREFIX } from "./runtime-imports.mjs";

/** `@scope/name/sub` -> `["@scope/name", "./sub"]`; undefined for a file, a builtin or an `imports` entry. */
export function packageOf(specifier) {
  if (/^(?:[./#]|[a-z][a-z0-9+.-]*:)/i.test(specifier) || isBuiltin(specifier)) return undefined;
  const parts = specifier.split("/");
  const name = parts.splice(0, specifier.startsWith("@") ? 2 : 1).join("/");
  return [name, parts.length === 0 ? "." : `./${parts.join("/")}`];
}

/** Does `exports` of a manifest give `subpath`? A manifest without the field gives every file. */
export function exportsSubpath(exportsMap, subpath) {
  if (exportsMap === undefined) return true;
  if (typeof exportsMap === "string" || !Object.keys(exportsMap).some((key) => key.startsWith(".")))
    return subpath === ".";
  if (Object.hasOwn(exportsMap, subpath)) return exportsMap[subpath] !== null;
  return Object.entries(exportsMap).some(([key, target]) => {
    const [head, tail] = key.split("*");
    return (
      tail !== undefined &&
      target !== null &&
      subpath.length > head.length + tail.length &&
      subpath.startsWith(head) &&
      subpath.endsWith(tail)
    );
  });
}

/**
 * The problems of the staged libraries, as lines. `packages` is `{ manifest, files }` for each one, with the text of
 * every shipped JavaScript and declaration file by its path. A declaration file may name the types of a package its
 * reader adds on their own; of these only the Omega names are checked.
 */
export function stagedImportProblems(packages, ts = loadTypeScript()) {
  const staged = new Map(packages.map(({ manifest }) => [manifest.name, manifest]));
  const problems = [];
  for (const { manifest, files } of packages) {
    const declared = new Set([
      manifest.name,
      ...["dependencies", "peerDependencies", "optionalDependencies"].flatMap((field) =>
        Object.keys(manifest[field] ?? {}),
      ),
    ]);
    for (const [file, text] of Object.entries(files)) {
      const names = new Set(
        moduleSpecifiers(text, file, ts)
          .filter((entry) => entry.kind === "import")
          .map((entry) => entry.specifier),
      );
      for (const specifier of names) {
        const found = packageOf(specifier);
        if (found === undefined) continue;
        const [name, subpath] = found;
        const say = (why) =>
          problems.push(`${manifest.name}: ${file} imports "${specifier}", ${why}`);
        if (specifier.startsWith(HELD_PREFIX))
          say("a name of the workspace that npm does not have from us");
        else if (!declared.has(name) && (staged.has(name) || !/\.d\.[cm]?ts$/.test(file)))
          say("which its package.json does not name");
        else if (staged.has(name) && !exportsSubpath(staged.get(name).exports, subpath))
          say(`which ${name} does not export`);
      }
    }
  }
  return problems;
}

/** One staged directory as {@link stagedImportProblems} reads it. */
export async function readStaged(stageDir) {
  const files = {};
  for (const entry of await readdir(stageDir, { withFileTypes: true, recursive: true })) {
    const file = path
      .relative(stageDir, path.join(entry.parentPath, entry.name))
      .split(path.sep)
      .join("/");
    if (entry.isFile() && isSourceFile(file) && !isBrowserAsset(file))
      files[file] = await readFile(path.join(stageDir, file), "utf8");
  }
  return {
    manifest: JSON.parse(await readFile(path.join(stageDir, "package.json"), "utf8")),
    files,
  };
}
