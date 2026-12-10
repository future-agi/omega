/**
 * What an exported name of an API report stands for, and the declaration it reaches wherever that
 * declaration lives. lib/api-diff.mjs uses this when a name changes form between two commits, so a
 * move cannot hide a changed signature.
 *
 * A report exports a name in one of four forms (a binding):
 *
 *   declaration  its own exported declaration: `export function createThing(...)`
 *   local        an alias of a declaration of the same report: `function createThing_2(...)` and
 *                `export { createThing_2 as createThing }` (API Extractor writes this when two
 *                declarations share a name), or `function a(...)` and `export { a }`
 *   forward      a re-export from another module: `import { agent } from '@omega/core'` and
 *                `export { agent }`, or `export { agent } from '@omega/core'`
 *   star         reached through `export * from '...'` only
 *
 * A side is a Map reportKey -> { report } of every report at one commit (lib/stability.mjs
 * `reportKey`); a forward resolves into the report of the shipped entry point it names on the same
 * side, and a module that is not a shipped entry point cannot be resolved.
 */

import { reportKey, resolveSpecifier } from "./stability.mjs";

const IDENTIFIER = /[A-Za-z_$][\w$]*/g;

/** The explicit binding of `name` in `report`, or null when the report does not name it. */
export function bindingOf(report, name) {
  if (report.declarations.get(name)?.exported) return { form: "declaration", local: name };
  const forwarded = report.reexports.get(name);
  if (!forwarded) return null;
  return forwarded.from === null ? { form: "local", local: forwarded.local } : { form: "forward", local: forwarded.local, from: forwarded.from };
}

/** How a binding reads in a finding's detail. */
export function describeBinding(name, binding) {
  if (binding.form === "declaration") return "declared here";
  if (binding.form === "local") return binding.local === name ? "a declaration exported by name" : `an alias of ${binding.local}`;
  if (binding.form === "star") return `reached through export * from ${binding.from}`;
  return `re-exported from ${binding.from}${binding.local === name ? "" : ` as ${binding.local}`}`;
}

/**
 * Whether two bindings of one name reach the same thing without needing a resolution: the same
 * declaration of this report (which the declaration-by-declaration comparison already covers), or
 * the same name of the same module (whose own report shows any change to it).
 */
export function sameTarget(before, after, was, is) {
  const inReport = (binding) => binding.form === "declaration" || binding.form === "local";
  if (inReport(was) && inReport(is)) return was.local === is.local && before.declarations.has(was.local) && after.declarations.has(is.local);
  return was.form === "forward" && is.form === "forward" && was.from === is.from && was.local === is.local;
}

/**
 * The declaration `name` reaches in the report `key` of `side`: { key, declaration }, following
 * aliases, forwards into other shipped entry points and `export *`, or null when it cannot be found.
 */
export function resolveExport(side, key, name, seen = new Set()) {
  const report = side?.get(key)?.report;
  if (!report || seen.has(`${key}#${name}`)) return null;
  seen.add(`${key}#${name}`);
  const binding = bindingOf(report, name);
  if (binding) return resolveBinding(side, key, report, binding, seen);
  for (const from of report.starExports) {
    const target = resolveSpecifier(from, new Set(side.keys()));
    const found = target ? resolveExport(side, reportKey(target.package, target.entry), name, seen) : null;
    if (found) return found;
  }
  return null;
}

/**
 * The declaration a binding of `report` reaches. Without a side (one report compared on its own),
 * only the bindings inside the report resolve.
 */
export function resolveBinding(side, key, report, binding, seen = new Set()) {
  if (binding.form === "declaration" || binding.form === "local") {
    const declaration = report.declarations.get(binding.local);
    return declaration ? { key, declaration } : null;
  }
  if (!side) return null;
  const target = resolveSpecifier(binding.from, new Set(side.keys()));
  return target ? resolveExport(side, reportKey(target.package, target.entry), binding.local, seen) : null;
}

/** The binding of a name that `report` exports only through `export *`, or null. */
export function starBinding(side, key, report, name) {
  if (!side || report.starExports.length === 0) return null;
  for (const from of report.starExports) {
    const target = resolveSpecifier(from, new Set(side.keys()));
    if (target && resolveExport(side, reportKey(target.package, target.entry), name)) return { form: "star", local: name, from };
  }
  return null;
}

/** A declaration's code with comments, `export` and `declare` dropped: what it is, wherever it lives. */
function plainText(declaration) {
  const code = declaration.code
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .map((line) => (/^\S/.test(line) ? line.replace(/^(?:export\s+)?(?:declare\s+)?/, "") : line))
    .join("\n");
  return `${[...declaration.tags].filter((tag) => tag !== "@deprecated").sort().join(" ")}\n${code}`;
}

/**
 * What a name in a declaration's text stands for in its report: a declaration of the report, an
 * export of another shipped entry point it imports, `{ external }` for an import from anything else,
 * or null when the report binds no such name (a member name, a global such as `Promise`).
 */
function resolveToken(side, key, report, token) {
  const local = report.declarations.get(token);
  if (local) return { key, declaration: local };
  const imported = report.imports.get(token);
  if (!imported) return null;
  const target = resolveSpecifier(imported.from, new Set(side.keys()));
  const found = target ? resolveExport(side, reportKey(target.package, target.entry), imported.name) : null;
  return found ?? { external: `${imported.name} from ${imported.from}` };
}

/**
 * Whether a declaration that moved between reports names the same types after the move: `from` and
 * `to` are { key, declaration } on the `before` and `after` sides. Two declarations that read the
 * same can still differ in a type they name (a forgotten export that moved with them, with a member
 * changed on the way). Every name the two texts share that both reports bind is followed to its
 * declaration and compared, recursively; a name only one report binds is not a type reference on
 * the other side (a member name, a global), so it is not one to compare. Returns null when they
 * match, else the path of names to the first difference.
 */
export function referencedDifference(before, from, after, to) {
  const seen = new Set();
  const walk = (b, a, path, own) => {
    const id = `${b.key}#${b.declaration.name}|${a.key}#${a.declaration.name}`;
    if (seen.has(id)) return null;
    seen.add(id);
    if (!own && plainText(b.declaration) !== plainText(a.declaration)) return path;
    const skip = new Set([b.declaration.name, a.declaration.name]);
    const tokens = new Set([...(b.declaration.code.match(IDENTIFIER) ?? []), ...(a.declaration.code.match(IDENTIFIER) ?? [])]);
    for (const token of [...tokens].sort()) {
      if (skip.has(token)) continue;
      const was = resolveToken(before, b.key, before.get(b.key).report, token);
      const is = resolveToken(after, a.key, after.get(a.key).report, token);
      if (!was || !is) continue;
      const next = path ? `${path}.${token}` : token;
      if (was.external || is.external) {
        if (was.external !== is.external) return next;
        continue;
      }
      const difference = walk(was, is, next, false);
      if (difference) return difference;
    }
    return null;
  };
  // The moved declaration's own text is compared by the caller, under its exported name.
  return walk(from, to, "", true);
}
