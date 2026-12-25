// Whether every file that a shipped file names is shipped too, in the place it is named.
//
// In the checkout a file lies beside the code that asks for it. An installed package holds only what was copied into it, and
// the bundle moves the code. A file that was not copied, or that the moved code looks for in another folder, is then
// missing only at the person's. This reads the finished package: the relative imports of its JavaScript, its
// `new URL("./file", import.meta.url)`, and the imports of its Python packages from themselves.

import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { namedModules } from "../lib/module-specifiers.mjs";
import { loadTypeScript } from "./rewrite-specifiers.mjs";

const { dirname, join } = path.posix;

/** The files `text` names beside itself with `new URL("...", import.meta.url)`. */
function urlsBeside(text, file, ts) {
  if (!text.includes("import.meta.url")) return [];
  const found = [];
  const visit = (node) => {
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "URL"
    ) {
      const [name, base] = node.arguments ?? [];
      if (
        name !== undefined &&
        ts.isStringLiteralLike(name) &&
        base?.getText(source) === "import.meta.url"
      )
        found.push(name.text);
    }
    ts.forEachChild(node, visit);
  };
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  visit(source);
  return found.filter((name) => !/^(?:[a-z][a-z0-9+.-]*:|\/)/iu.test(name));
}

/** Python text with its strings and comments blanked, so that only code can look like an import. */
function pythonCode(text) {
  return text.replace(
    /("""|''')[\s\S]*?\1|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*/gu,
    (part) => part.replace(/[^\n]/gu, " "),
  );
}

const FROM_IMPORT =
  /(?:^|[;:])[ \t]*from[ \t]+(\.*)[ \t]*([A-Za-z_][\w.]*)?[ \t]*\bimport\b[ \t]*(\([^)]*\)|(?:[^\n\\;]|\\\n)*)/gmu;
const PLAIN_IMPORT = /(?:^|[;:])[ \t]*import[ \t]+((?:[^\n\\;]|\\\n)+)/gmu;

/** The imported names in the text behind `import`: `(a, b as c)` gives a and b. */
const importedNames = (text) =>
  text
    .replace(/[()\\\n]/gu, " ")
    .split(",")
    .map((name) => name.trim().split(/\s+/u)[0])
    .filter(Boolean);

/** What the Python file `file` imports from its own package and the package does not hold. */
function missingPython(text, file, files, folders) {
  const isModule = (target) => files.has(`${target}.py`) || folders.has(target);
  const missing = [];
  // The folder that holds the outermost package this file is in: `import omega_bridge.x` is looked for there.
  let root = dirname(file);
  let own;
  while (files.has(join(root, "__init__.py"))) {
    own = path.posix.basename(root);
    root = dirname(root);
  }
  const isOwn = (module) => own !== undefined && module.split(".")[0] === own;
  const code = pythonCode(text);
  for (const [, dots, module = "", names] of code.matchAll(FROM_IMPORT)) {
    if (dots === "" && !isOwn(module)) continue;
    let base = dots === "" ? root : dirname(file);
    for (let up = 1; up < dots.length; up += 1) base = dirname(base);
    const target = join(base, ...module.split(".").filter(Boolean));
    if (!isModule(target) && target !== dirname(file)) {
      missing.push(`from ${dots}${module}`);
      continue;
    }
    if (files.has(`${target}.py`)) continue; // a module: its names are not files
    const init = files.get(join(target, "__init__.py")) ?? "";
    for (const name of importedNames(names)) {
      if (
        name !== "*" &&
        !isModule(join(target, name)) &&
        !new RegExp(`\\b${name}\\b`, "u").test(init)
      )
        missing.push(`from ${dots}${module} import ${name}`);
    }
  }
  for (const [, modules] of code.matchAll(PLAIN_IMPORT)) {
    for (const module of importedNames(modules))
      if (isOwn(module) && !isModule(join(root, ...module.split("."))))
        missing.push(`import ${module}`);
  }
  return missing;
}

/**
 * The files that shipped files name and the package does not hold, as lines `chunks/a.mjs names ./b.mjs`. `files` has the
 * text of every shipped JavaScript and Python file by its path in the package, and any value for the other files.
 */
export function missingFiles(files, ts = loadTypeScript()) {
  const shipped = new Map(Object.entries(files));
  const folders = new Set();
  for (const file of shipped.keys())
    for (let folder = dirname(file); folder !== "."; folder = dirname(folder)) folders.add(folder);
  const lines = [];
  for (const [file, text] of shipped) {
    if (/\.py$/u.test(file)) {
      for (const name of new Set(missingPython(text, file, shipped, folders)))
        lines.push(`${file} names ${name}`);
    } else if (/\.[cm]?js$/u.test(file)) {
      const imports = namedModules(text, file, ts).filter(
        ({ kind, specifier }) => kind === "import" && /^\.\.?(?:\/|$)/u.test(specifier),
      );
      for (const name of new Set([
        ...imports.map(({ specifier }) => specifier),
        ...urlsBeside(text, file, ts),
      ])) {
        const target = join(dirname(file), decodeURI(name.replace(/[?#].*$/u, ""))).replace(
          /\/$/u,
          "",
        );
        if (!shipped.has(target) && !folders.has(target)) lines.push(`${file} names ${name}`);
      }
    }
  }
  return lines;
}

/** The package in `folder` as {@link missingFiles} reads it: of its top level only what `shipped` lists, as npm packs it. */
export async function readPackage(folder, shipped) {
  const files = {};
  for (const entry of await readdir(folder, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const file = path
      .relative(folder, path.join(entry.parentPath, entry.name))
      .split(path.sep)
      .join("/");
    if (shipped !== undefined && !shipped.includes(file.split("/")[0])) continue;
    files[file] = /\.(?:[cm]?js|py)$/u.test(file)
      ? await readFile(path.join(folder, file), "utf8")
      : "";
  }
  return files;
}
