// pnpm-lock.yaml, as a deploy needs it: one concern. The dependency specs the lockfile recorded for the
// project itself (the root importer), and the same lockfile without the runtime-provided packages' root
// entries. Lockfile versions 6 and 9 (pnpm 8, 9 and 10). It is read line by line: the root importer is block
// YAML whose shape pnpm fixes (`name:` then `specifier:` and `version:` one level deeper), so no YAML library
// is needed. The dropped packages' own entries in the packages and snapshots maps go too (a file: link there
// names a directory the build does not have); what only they needed stays, and a frozen install installs only
// what the importers reach, so it is never fetched.

import { DEPENDENCY_FIELDS } from "./package-manifest.js";
import { LockfileFormatError, type RootSpecs } from "./lock-npm.js";
import { formatParseReason } from "@omega/studio";

interface Region { readonly from: number; readonly to: number; readonly indent: number }

const indentOf = (line: string) => line.length - line.trimStart().length;
const isBlank = (line: string) => line.trim() === "" || line.trimStart().startsWith("#");

/** The lockfileVersion, as text (`9.0`, `6.0`). */
export function pnpmLockVersion(text: string, file = "pnpm-lock.yaml"): string {
  const match = /^lockfileVersion:\s*['"]?([0-9.]+)['"]?\s*$/m.exec(text);
  if (match === null) throw new LockfileFormatError(`${file} has no lockfileVersion.`);
  return match[1]!;
}

function supported(text: string, file: string): string[] {
  const version = pnpmLockVersion(text, file);
  if (Number.parseFloat(version) < 6) {
    // Only a short version number (pnpm writes 5.4, 6.0, 9.0) is shown: any longer digit run is the file's text.
    const shown = /^[0-9]{1,2}(?:\.[0-9]{1,2})?$/.test(version) ? `is lockfileVersion ${version}` : "has a lockfileVersion older than 6.0";
    throw new LockfileFormatError(`${file} ${shown}, written by pnpm 7 or older; run \`pnpm install\` with pnpm 8 or later to update it.`);
  }
  return text.split("\n").map((line) => line.replace(/\r$/, ""));
}

/** A key at the start of a block-YAML line (plain, 'single' or "double" quoted) and what follows its colon. */
export function yamlKey(line: string): { readonly key: string; readonly rest: string } | undefined {
  const text = line.trimStart();
  if (text.startsWith("'")) {
    let at = 1;
    let key = "";
    while (at < text.length) {
      if (text[at] === "'" && text[at + 1] === "'") { key += "'"; at += 2; continue; }
      if (text[at] === "'") break;
      key += text[at];
      at += 1;
    }
    return text[at + 1] === ":" ? { key, rest: text.slice(at + 2) } : undefined;
  }
  if (text.startsWith("\"")) {
    const match = /^"((?:[^"\\]|\\.)*)":(.*)$/.exec(text);
    if (match === null) return undefined;
    try { return { key: JSON.parse(`"${match[1]}"`) as string, rest: match[2]! }; } catch { return undefined; }
  }
  const match = /^([^:\s][^:]*?):(?:\s(.*)|$)/.exec(text);
  return match === null ? undefined : { key: match[1]!, rest: match[2] ?? "" };
}

/** A block-YAML scalar value as pnpm writes one. */
export function yamlScalar(value: string): string {
  const text = value.trim();
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) return text.slice(1, -1).replace(/''/g, "'");
  if (text.startsWith("\"") && text.endsWith("\"") && text.length >= 2) {
    try { return JSON.parse(text) as string; } catch { return text.slice(1, -1); }
  }
  return text;
}

/** The end (exclusive) of the block the line at `at` opens: its deeper-indented lines, trailing blanks left out. */
function blockEnd(lines: readonly string[], at: number, limit = lines.length): number {
  const base = indentOf(lines[at]!);
  let end = at + 1;
  while (end < limit && (isBlank(lines[end]!) || indentOf(lines[end]!) > base)) end += 1;
  while (end > at + 1 && isBlank(lines[end - 1]!)) end -= 1;
  return end;
}

/** The line in [from, to) holding `key` at exactly `indent`, or -1. */
function findKey(lines: readonly string[], key: string, indent: number, from: number, to: number): number {
  for (let at = from; at < to; at += 1) {
    const line = lines[at]!;
    if (isBlank(line) || indentOf(line) !== indent) continue;
    if (yamlKey(line)?.key === key) return at;
  }
  return -1;
}

/** Where the project's own dependency fields are: under importers['.'] (always in 9, in 6 for a workspace), else at the top. */
function rootRegion(lines: readonly string[], file: string): Region {
  const importers = findKey(lines, "importers", 0, 0, lines.length);
  if (importers < 0) return { from: 0, to: lines.length, indent: 0 };
  const end = blockEnd(lines, importers);
  const self = lines.slice(importers + 1, end).findIndex((line) => !isBlank(line) && indentOf(line) === 2 && yamlKey(line)?.key === ".");
  if (self < 0) throw new LockfileFormatError(`${file} has no importer for the project itself (importers['.']).`);
  const at = importers + 1 + self;
  return { from: at + 1, to: blockEnd(lines, at, end), indent: 4 };
}

interface FieldEntry { readonly name: string; readonly spec: string | undefined; readonly from: number; readonly to: number }

function fieldEntries(lines: readonly string[], region: Region, field: string): { readonly header: number; readonly entries: FieldEntry[] } | undefined {
  const header = findKey(lines, field, region.indent, region.from, region.to);
  if (header < 0) return undefined;
  const end = blockEnd(lines, header, region.to);
  const entries: FieldEntry[] = [];
  for (let at = header + 1; at < end; at += 1) {
    const line = lines[at]!;
    if (isBlank(line) || indentOf(line) !== region.indent + 2) continue;
    const parsed = yamlKey(line);
    if (parsed === undefined) continue;
    const to = blockEnd(lines, at, end);
    let spec: string | undefined;
    const inline = /^\s*\{.*\bspecifier:\s*([^,}]+)/.exec(parsed.rest);
    if (inline !== null) spec = yamlScalar(inline[1]!);
    else {
      const specifier = findKey(lines, "specifier", region.indent + 4, at + 1, to);
      if (specifier >= 0) spec = yamlScalar(yamlKey(lines[specifier]!)!.rest);
    }
    entries.push({ name: parsed.key, spec, from: at, to });
  }
  return { header, entries };
}

export function readPnpmLockRoot(text: string, file = "pnpm-lock.yaml"): RootSpecs {
  const lines = supported(text, file);
  const region = rootRegion(lines, file);
  const specs: RootSpecs = {};
  for (const field of DEPENDENCY_FIELDS) {
    const found = fieldEntries(lines, region, field);
    if (found === undefined) continue;
    const recorded: Record<string, string> = {};
    for (const entry of found.entries) {
      if (entry.spec === undefined) {
        // The entry's name is the file's text: the error names the field and where the entry is, never the name.
        const spot = { line: entry.from + 1, column: indentOf(lines[entry.from]!) + 1 };
        throw new LockfileFormatError(`${file} records an entry under ${field} without a specifier: ${formatParseReason("YAML", "missing specifier", spot)}.`);
      }
      recorded[entry.name] = entry.spec;
    }
    specs[field] = recorded;
  }
  return specs;
}

/**
 * The lockfile without the root importer's entries for the packages `drop` names, and without the top-level
 * `overrides` whose key `dropOverride` names (pnpm compares them with package.json's). A map left empty goes too.
 */
export function prunePnpmLock(
  text: string, drop: (name: string) => boolean, file = "pnpm-lock.yaml", dropOverride: (key: string) => boolean = drop
): string {
  const lines = supported(text, file);
  const region = rootRegion(lines, file);
  const removed = new Set<number>();
  const overrides = findKey(lines, "overrides", 0, 0, lines.length);
  if (overrides >= 0) {
    const end = blockEnd(lines, overrides);
    const entries = lines.slice(overrides + 1, end).map((line, at) => ({ line, at: overrides + 1 + at }))
      .filter((item) => !isBlank(item.line) && indentOf(item.line) === 2);
    const dropped = entries.filter((item) => dropOverride(yamlKey(item.line)?.key ?? ""));
    for (const item of dropped) for (let at = item.at; at < blockEnd(lines, item.at, end); at += 1) removed.add(at);
    if (dropped.length > 0 && dropped.length === entries.length) {
      for (let at = overrides; at < end; at += 1) removed.add(at);
      if (end < lines.length && lines[end]!.trim() === "") removed.add(end);
    }
  }
  for (const field of DEPENDENCY_FIELDS) {
    const found = fieldEntries(lines, region, field);
    if (found === undefined) continue;
    const dropped = found.entries.filter((entry) => drop(entry.name));
    for (const entry of dropped) for (let at = entry.from; at < entry.to; at += 1) removed.add(at);
    if (dropped.length > 0 && dropped.length === found.entries.length) {
      const end = blockEnd(lines, found.header, region.to);
      for (let at = found.header; at < end; at += 1) removed.add(at);
    }
  }
  for (const map of ["packages", "snapshots"]) {
    const header = findKey(lines, map, 0, 0, lines.length);
    if (header < 0) continue;
    const end = blockEnd(lines, header);
    for (let at = header + 1; at < end; at += 1) {
      const line = lines[at]!;
      if (isBlank(line) || indentOf(line) !== 2) continue;
      const entryEnd = blockEnd(lines, at, end);
      if (!drop(entryPackageName(yamlKey(line)?.key ?? "", lines.slice(at + 1, entryEnd)))) continue;
      for (let index = at; index < entryEnd; index += 1) removed.add(index);
      // The blank line that separates it from the next entry goes with it.
      if (entryEnd < end && lines[entryEnd]!.trim() === "") removed.add(entryEnd);
    }
  }
  return lines.filter((_, at) => !removed.has(at)).join("\n");
}

/**
 * The package a packages/snapshots key names: `zod@3.25.76`, `/zod@3.25.76` (lockfile 6) and
 * `'@omega/core@file:../core'` name theirs; a lockfile 6 `file:` key names it in the entry's `name:` line.
 */
export function entryPackageName(key: string, body: readonly string[]): string {
  const bare = key.replace(/^\//, "");
  if (bare.startsWith("file:") || bare.startsWith("link:")) {
    const named = body.map((line) => yamlKey(line)).find((item) => item?.key === "name");
    return named === undefined ? "" : yamlScalar(named.rest);
  }
  const at = bare.indexOf("@", bare.startsWith("@") ? 1 : 0);
  return at < 0 ? bare : bare.slice(0, at);
}
