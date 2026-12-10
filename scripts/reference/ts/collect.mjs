/**
 * Export enumeration: for every package entry, the compiler's exports of the module, aliases resolved,
 * grouped by declaration, with a canonical module chosen per declaration (design section 3.4).
 */
import path from "node:path";
import ts from "typescript";
import { kindsOf } from "./symbol.mjs";
import { jsDocNodes } from "./tsdoc.mjs";

const PACKAGE_PRIORITY = ["@omega/sdk", "@omega/core", "@omega/memory"];

const norm = (p) => p.split(path.sep).join("/");
const external = (file) => /(^|\/)node_modules\//.test(file) || /\/typescript\/lib\/lib\./.test(file);

export function isInternalDecl(decl) {
  return jsDocNodes(decl).some((d) => (d.tags ?? []).some((t) => t.tagName.text === "internal"));
}

/**
 * Enumerate. Returns `{ entries, edges, diagnostics }`:
 * - `entries`: Map<ts.Symbol, { symbol, name, decls, kind, mergedKinds, declPkg, sites[], canonical }>
 * - `edges`: number of (module, exported name) pairs seen, internal and external ones included.
 */
export function enumerate({ ts: _ts = ts, checker, program, repoRoot, packages }) {
  const diagnostics = [];
  const entries = new Map();
  let edges = 0;
  const pkgOfFile = (file) => {
    const rel = norm(path.resolve(file));
    let best;
    for (const p of packages) {
      const dir = `${norm(p.dir)}/`;
      if (rel.startsWith(dir) && (!best || dir.length > norm(best.dir).length + 1)) best = p;
    }
    return best;
  };
  for (const pkg of packages) {
    for (const entry of pkg.entries) {
      const sf = program.getSourceFile(entry.file);
      const moduleSymbol = sf && checker.getSymbolAtLocation(sf);
      if (!moduleSymbol) {
        diagnostics.push({ code: "no-module-symbol", message: `${entry.importPath} has no module symbol.`, path: entry.importPath });
        continue;
      }
      entry.exportCount = 0;
      for (const exported of checker.getExportsOfModule(moduleSymbol)) {
        edges += 1;
        entry.exportCount += 1;
        let resolved = exported;
        if (exported.flags & ts.SymbolFlags.Alias) {
          try {
            resolved = checker.getAliasedSymbol(exported);
          } catch {
            resolved = undefined;
          }
        }
        const decls = (resolved?.declarations ?? []).filter((d) => !external(d.getSourceFile().fileName));
        if (!resolved || decls.length === 0) {
          diagnostics.push({ code: resolved?.declarations?.length ? "external-reexport" : "unresolved-export", message: `${entry.importPath} exports ${exported.name}, which has no declaration in this repository.`, symbol: exported.name, path: entry.importPath });
          continue;
        }
        if (decls.every(isInternalDecl)) {
          diagnostics.push({ code: "internal-excluded", message: `${exported.name} is tagged @internal.`, symbol: exported.name, path: entry.importPath });
          continue;
        }
        let record = entries.get(resolved);
        if (!record) {
          const [kind, mergedKinds] = kindsOf(decls);
          const declFile = decls[0].getSourceFile().fileName;
          record = { symbol: resolved, name: exported.name, decls, kind, mergedKinds, declFile, declPkg: pkgOfFile(declFile), sites: [] };
          entries.set(resolved, record);
        }
        record.sites.push({ pkg, entry, exportName: exported.name });
      }
    }
  }
  for (const record of entries.values()) chooseCanonical(record, packages, diagnostics);
  return { entries, edges, diagnostics };
}

function segments(from, to) {
  return norm(path.relative(path.dirname(from), to)).split("/").length;
}

/** Apply the canonical rule: declaring package, non-root subpath, nearest entry file, then alphabetical. */
function chooseCanonical(record, packages, diagnostics) {
  const own = record.sites.filter((s) => s.pkg === record.declPkg);
  let pool = own;
  if (pool.length === 0) {
    const rank = (s) => {
      const i = PACKAGE_PRIORITY.indexOf(s.pkg.name);
      return i === -1 ? PACKAGE_PRIORITY.length : i;
    };
    const best = Math.min(...record.sites.map(rank));
    pool = record.sites.filter((s) => rank(s) === best);
    diagnostics.push({ code: "not-exported-by-declaring-package", message: `${record.name} is declared in ${record.declPkg?.name ?? "no package"} but only exported from other packages.`, symbol: record.name });
  }
  const isRoot = (s) => s.entry.subpath === ".";
  pool.sort(
    (a, b) =>
      Number(isRoot(a)) - Number(isRoot(b)) ||
      segments(a.entry.file, record.declFile) - segments(b.entry.file, record.declFile) ||
      (a.entry.importPath < b.entry.importPath ? -1 : a.entry.importPath > b.entry.importPath ? 1 : 0),
  );
  record.canonical = pool[0];
  record.name = pool[0].exportName;
  const names = new Set(record.sites.map((s) => s.exportName));
  if (names.size > 1) diagnostics.push({ code: "renamed-export", message: `${record.name} is exported under several names: ${[...names].sort().join(", ")}.`, symbol: record.name });
}
