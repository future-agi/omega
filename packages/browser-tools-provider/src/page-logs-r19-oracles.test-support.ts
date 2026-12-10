import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { advanceConsoleValueWait, ConsoleValueWait } from "./page-logs.js";

/**
 * Round 12c: the pinned oracles of the redactor tests. Each oracle is a page-logs source AND every module it imports by a relative path, all loaded from
 * `test/fixtures` and written together to a fresh temporary directory, so `./credential-safe-url.js` and `./own-fields.js` resolve to the oracle's own helpers and
 * never to the ones in `src/`. The sha256 of every fixture source is checked against the constant below before anything is imported: a fixture that drifts (or a
 * test that regenerates one from HEAD) fails the load.
 *
 * - round 10: the redactor head 1e5b3da2. The constants are the blob sums of the round 10 upload (`r10/SHA256SUMS`).
 * - round 11: the round 11 repair head f96e8c66 (page-logs source only; its helpers are byte-equal to the round 10 ones, the same bytes BASE holds).
 * - BASE: the round 12 W3 head 06ff4e81 (tree 70bbef61), the base of round 12c.
 */
export const ORACLE_SHA256 = {
  r10PageLogs: "0059bc78b1fd28e76b687e32dad55bbc12ce47712cd31a30853daf549df7d99a",
  r10CredentialSafeUrl: "d283352a051a094d0241c4eac50880575df0d7d0b3b84cb2424622cb9170e2ef",
  r10OwnFields: "1b38cd482f21eaafacacf3d7b67f4779c8691aeb3b60b27a06b1ccf72d8a8ecc",
  r11PageLogs: "9edd41ae2f731295046349aa405ea7fa8d0c2cebe8b9d750f5d19c6eb7e82bf3",
  basePageLogs: "db9d974c1f8782f5108904ace947232b9056eee185802f96c52bb3d5a615d4e6",
} as const;

export interface OracleRedactor {
  redactPageLogConsoleRecord(text: string): { text: string; awaitsValue: boolean };
  advanceConsoleValueWait: typeof advanceConsoleValueWait;
}
export type { ConsoleValueWait };

/** The source of HEAD's page-logs.ts, for the mutants. */
export const headPageLogsSource = (): string => readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "page-logs.ts"), "utf8");

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "..", "test", "fixtures");
const scratch = path.join(here, "..", "..", "..", ".omega", "page-logs-oracles");

export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** The `source` of a fixture, after its sha256 is checked against `expected`. */
export function pinnedSource(fixture: string, expected: string): string {
  const source = (JSON.parse(readFileSync(path.join(fixtures, fixture), "utf8")) as { source: string }).source;
  const actual = sha256(source);
  if (actual !== expected) throw new Error(`oracle fixture ${fixture} has sha256 ${actual}, not the pinned ${expected}`);
  return source;
}

/** The relative imports of a module source (`./x.js`), so a test can check that every one of them is pinned. */
export function relativeImports(source: string): string[] {
  return [...source.matchAll(/^\s*import\s+(?!type\b)[^;]*?from\s+"(\.[^"]+)"/gmu)].map((match) => match[1]!);
}

const ORACLES = {
  r10: { pageLogs: ["page-logs-r10-source.json", ORACLE_SHA256.r10PageLogs] },
  r11: { pageLogs: ["page-logs-r11-source.json", ORACLE_SHA256.r11PageLogs] },
  base: { pageLogs: ["page-logs-r12-base-source.json", ORACLE_SHA256.basePageLogs] },
} as const;
const HELPERS: Readonly<Record<string, readonly [string, string]>> = {
  "./credential-safe-url.js": ["page-logs-r10-credential-safe-url.json", ORACLE_SHA256.r10CredentialSafeUrl],
  "./own-fields.js": ["page-logs-r10-own-fields.json", ORACLE_SHA256.r10OwnFields],
};

export type OracleName = keyof typeof ORACLES;

/**
 * Writes the pinned oracle and its helpers to a new temporary directory and imports it. Every relative import of the page-logs source must be one of the
 * pinned helpers, and every helper's own relative imports too; otherwise the load fails. Returns the module and a function that removes the directory.
 */
export async function loadPinnedOracle(name: OracleName): Promise<{ readonly module: OracleRedactor; readonly dir: string; readonly dispose: () => void }> {
  const [fixture, expected] = ORACLES[name].pageLogs;
  return loadPageLogsSource(name, pinnedSource(fixture, expected));
}

/**
 * Imports a page-logs `source` with the pinned helpers next to it, the same way the oracles are loaded. The tests use it to prove that a check bites: they load
 * HEAD's own source with one rule removed (a mutant) and assert that the check fails on it.
 */
export async function loadPageLogsSource(name: string, source: string): Promise<{ readonly module: OracleRedactor; readonly dir: string; readonly dispose: () => void }> {
  // Under the repository's ignored `.omega/` tree, which the test runner may load modules from.
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(path.join(scratch, `${name}-`));
  const pending = [...relativeImports(source)];
  const written = new Set<string>();
  while (pending.length > 0) {
    const specifier = pending.shift()!;
    if (written.has(specifier)) continue;
    const helper = HELPERS[specifier];
    if (helper === undefined) {
      rmSync(dir, { recursive: true, force: true });
      throw new Error(`module ${name} imports ${specifier}, which has no pinned fixture`);
    }
    const helperSource = pinnedSource(helper[0], helper[1]);
    writeFileSync(path.join(dir, specifier.replace(/\.js$/u, ".ts")), helperSource);
    written.add(specifier);
    pending.push(...relativeImports(helperSource));
  }
  const file = path.join(dir, "page-logs.ts");
  writeFileSync(file, source);
  const module = (await import(/* @vite-ignore */ file)) as OracleRedactor;
  return { module, dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}
