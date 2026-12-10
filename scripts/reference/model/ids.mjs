/**
 * Ids and slugs for the reference model (design section 3.4). Pure functions: the extractor computes
 * every slug here and nothing else invents one.
 */

/** Kind order used to decide who keeps the plain name on a slug clash. */
export const KIND_ORDER = ["class", "interface", "type", "enum", "function", "variable", "namespace"];

const kindRank = (kind) => {
  const index = KIND_ORDER.indexOf(kind);
  return index === -1 ? KIND_ORDER.length : index;
};

/** `@omega/core` -> `omega-core`; a Python/PEP 503 name is lower-cased with runs of `-_.` joined by `-`. */
export function packageSlug(name) {
  return name
    .replace(/^@/, "")
    .replace(/\//g, "-")
    .replace(/[_.]+/g, "-")
    .toLowerCase();
}

/** Export subpath to module slug: `.` -> `index`, `./testing` -> `testing`. */
export function moduleSlug(subpath) {
  if (subpath === "." || subpath === "") return "index";
  return subpath.replace(/^\.\//, "");
}

export const packageId = (language, slug) => `${language}:${slug}`;
export const moduleId = (language, pkgSlug, modSlug) => `${language}:${pkgSlug}/${modSlug}`;
export const symbolId = (moduleIdValue, slug) => `${moduleIdValue}/${slug}`;
export const memberId = (symbolIdValue, anchor) => `${symbolIdValue}#${anchor}`;

/** Anchor of a class or interface member; static members get a `static-` prefix. */
export function memberAnchor(name, isStatic = false) {
  const clean = String(name).replace(/[^A-Za-z0-9_$-]+/g, "-").replace(/^-+|-+$/g, "") || "member";
  return isStatic ? `static-${clean}` : clean;
}

/**
 * Assign slugs to the symbols of ONE module. `symbols` is `[{ name, kind }]`; `reserved` holds the
 * first route segment of every child module (so `a/b` the module and `a/b` the symbol cannot both
 * exist). Returns a Map from the symbol object to its slug. Deterministic: the symbol that keeps the
 * plain name is the earliest by (kind order, then name), the rest get `name-<kind>` (then `-2`, `-3`).
 */
export function assignSlugs(symbols, reserved = new Set()) {
  const taken = new Set([...reserved].map((segment) => segment.toLowerCase()));
  const ordered = [...symbols].sort(
    (a, b) => kindRank(a.kind) - kindRank(b.kind) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  const slugs = new Map();
  for (const symbol of ordered) {
    let slug = symbol.name;
    if (taken.has(slug.toLowerCase())) {
      slug = `${symbol.name}-${symbol.kind}`;
      for (let n = 2; taken.has(slug.toLowerCase()); n += 1) slug = `${symbol.name}-${symbol.kind}-${n}`;
    }
    taken.add(slug.toLowerCase());
    slugs.set(symbol, slug);
  }
  return slugs;
}
