// Yarn 1's yarn.lock, as a deploy needs it: one concern. Yarn 1 does not record the project's own specs in
// a root entry; it keys every entry by the `name@spec` patterns that resolved to it (`"a@^1.0.0", a@^1.2.0:`),
// so the project matches its lockfile when every dependency spec in package.json is one of those patterns.
// Pruning removes the entries of the runtime-provided packages; what only they needed stays, and a frozen
// install leaves it unused. A Yarn 2+ (Berry) lockfile is refused: it installs through Plug'n'Play by default,
// which the runtime's module resolution cannot read.

import { LockfileFormatError } from "./lock-npm.js";

export const YARN_BERRY_FIX = "npm install --package-lock-only";

/** Whether the text is Yarn 2+'s format (it opens with a `__metadata:` block). */
export function isYarnBerryLock(text: string): boolean {
  return /^__metadata:\s*$/m.test(text);
}

function assertClassic(text: string, file: string): void {
  if (isYarnBerryLock(text)) {
    throw new LockfileFormatError(`${file} was written by Yarn 2 or later, whose Plug'n'Play installs the deploy runtime cannot load; ` +
      `a deploy installs Yarn 1, npm and pnpm lockfiles. Run \`${YARN_BERRY_FIX}\` and remove ${file}.`);
  }
  if (!/^# yarn lockfile v1\s*$/m.test(text)) throw new LockfileFormatError(`${file} is not a Yarn 1 lockfile (it has no "# yarn lockfile v1" line).`);
}

/** The patterns of one entry's header line (`"a@^1", a@^1.2:` gives a@^1 and a@^1.2), or undefined for any other line. */
export function entryPatterns(line: string): string[] | undefined {
  if (line.startsWith(" ") || line.startsWith("#") || !line.trimEnd().endsWith(":")) return undefined;
  const header = line.trimEnd().slice(0, -1);
  return header.split(/,\s*/).map((item) => item.trim().replace(/^"(.*)"$/, "$1")).filter((item) => item !== "");
}

/** The package a `name@spec` pattern names (`@scope/a@^1` is `@scope/a`). */
export function patternName(pattern: string): string {
  const at = pattern.indexOf("@", pattern.startsWith("@") ? 1 : 0);
  return at < 0 ? pattern : pattern.slice(0, at);
}

/** Every `name@spec` pattern the lockfile has an entry for. */
export function readYarnLockPatterns(text: string, file = "yarn.lock"): ReadonlySet<string> {
  assertClassic(text, file);
  const patterns = new Set<string>();
  for (const line of text.split("\n")) for (const pattern of entryPatterns(line.replace(/\r$/, "")) ?? []) patterns.add(pattern);
  return patterns;
}

/**
 * The lockfile without the entries whose patterns name a package `drop` names. An entry is a header line and
 * the indented lines under it; the blank line after a removed entry goes with it.
 */
export function pruneYarnLock(text: string, drop: (name: string) => boolean, file = "yarn.lock"): string {
  assertClassic(text, file);
  const lines = text.split("\n");
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const patterns = entryPatterns(line.replace(/\r$/, ""));
    if (patterns !== undefined) skipping = patterns.length > 0 && patterns.every((pattern) => drop(patternName(pattern)));
    else if (skipping && line.trim() === "") { skipping = false; continue; }
    else if (!line.startsWith(" ") && line.trim() !== "") skipping = false;
    if (!skipping) kept.push(line);
  }
  return kept.join("\n");
}
