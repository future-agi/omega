// npm's package-lock.json (and npm-shrinkwrap.json), as a deploy needs it: one concern. Which dependency
// specs the lockfile recorded for the project itself (to tell whether it still matches package.json), and the
// same lockfile without the runtime-provided packages (the dependency stage cannot resolve them: they are
// usually file: links to an Omega checkout on the developer's machine). Lockfile versions 2 and 3 (npm 7+).

import { DEPENDENCY_FIELDS, type DependencyField } from "./package-manifest.js";

export class LockfileFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockfileFormatError";
  }
}

/** What a lockfile recorded for the project's own dependency fields: name -> spec, by field. */
export type RootSpecs = Partial<Record<DependencyField, Readonly<Record<string, string>>>>;

interface NpmLock {
  lockfileVersion?: unknown;
  packages?: Record<string, Record<string, unknown>>;
  dependencies?: Record<string, unknown>;
}

function parse(text: string, file: string): NpmLock {
  let lock: unknown;
  try { lock = JSON.parse(text); } catch { throw new LockfileFormatError(`${file} is not valid JSON.`); }
  if (lock === null || typeof lock !== "object" || Array.isArray(lock)) throw new LockfileFormatError(`${file} is not a JSON object.`);
  const version = (lock as NpmLock).lockfileVersion;
  if (version !== 2 && version !== 3) {
    // Only a small whole number (npm writes 1, 2 or 3) is shown: any other value is the file's text, never echoed.
    const shown = typeof version === "number" && Number.isSafeInteger(version) && version >= 0 && version < 100;
    throw new LockfileFormatError(`${file} ${shown ? `is lockfileVersion ${version}` : "has a lockfileVersion that is not a version number (expected 2 or 3)"}, ` +
      "written by npm 6 or older; run `npm install` with npm 7 or later to update it.");
  }
  const packages = (lock as NpmLock).packages;
  if (packages === undefined || packages === null || typeof packages !== "object" || typeof packages[""] !== "object") {
    throw new LockfileFormatError(`${file} has no entry for the project itself (packages[""]).`);
  }
  return lock as NpmLock;
}

export function readNpmLockRoot(text: string, file = "package-lock.json"): RootSpecs {
  const root = parse(text, file).packages![""]!;
  const specs: RootSpecs = {};
  for (const field of DEPENDENCY_FIELDS) {
    const value = root[field];
    if (value === null || typeof value !== "object") continue;
    specs[field] = Object.fromEntries(Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  }
  return specs;
}

/**
 * The lockfile without the packages `drop` names: gone from the project's own entry, and their installed
 * entries (`node_modules/<name>`, anything under it, and the directory a link entry points at) gone too.
 * Whatever only they needed may stay behind; `npm ci` installs it unused, which is harmless.
 */
export function pruneNpmLock(text: string, drop: (name: string) => boolean, file = "package-lock.json"): string {
  const lock = parse(text, file);
  const packages = lock.packages!;
  const root = packages[""]!;
  for (const field of DEPENDENCY_FIELDS) {
    const value = root[field];
    if (value === null || typeof value !== "object") continue;
    root[field] = Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([name]) => !drop(name)));
  }
  const removed = Object.keys(packages).filter((key) => {
    const match = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(key);
    return match !== null && drop(match[1]!);
  });
  for (const key of removed) {
    const entry = packages[key]!;
    if (entry.link === true && typeof entry.resolved === "string") delete packages[entry.resolved];
    for (const other of Object.keys(packages)) if (other === key || other.startsWith(`${key}/`)) delete packages[other];
  }
  // lockfileVersion 2 also carries npm 6's tree.
  if (lock.dependencies !== undefined && lock.dependencies !== null && typeof lock.dependencies === "object") {
    lock.dependencies = Object.fromEntries(Object.entries(lock.dependencies).filter(([name]) => !drop(name)));
  }
  return `${JSON.stringify(lock, null, 2)}\n`;
}
