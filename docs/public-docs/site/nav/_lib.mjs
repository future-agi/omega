/**
 * @module nav/_lib
 *
 * Helpers for the per-tab NAV modules in this directory.
 */

/** Globs for cookbook recipes `from`..`to` (two-digit numbers): `cookbook/01-*`, `cookbook/02-*`, ... */
export function recipes(from, to) {
  const out = [];
  for (let number = Number(from); number <= Number(to); number += 1) out.push(`cookbook/${String(number).padStart(2, "0")}-*`);
  return out;
}

/** NAV items under `prefix`: a string is a slug (or a glob, `"*"`), a `[slug, label]` pair relabels the page. */
export function under(prefix, entries) {
  return entries.map((entry) => (Array.isArray(entry) ? { page: `${prefix}${entry[0]}`, title: entry[1] } : `${prefix}${entry}`));
}

/** The groups of one tab, each stamped with the tab's name. */
export function tab(name, groups) {
  return groups.map((group) => ({ tab: name, ...group }));
}
