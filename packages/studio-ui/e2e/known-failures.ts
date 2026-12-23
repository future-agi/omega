// The browser tests that fail today, by file: `"all"` for a file that cannot start, else the full names of its tests. CI leaves
// them out (vitest.e2e.config.ts). OMEGA_E2E_KNOWN_FAILURES=only runs only them, to see which can leave the list.
import { readFileSync } from "node:fs";

type KnownFailures = Readonly<Record<string, "all" | readonly string[]>>;

const KNOWN = JSON.parse(
  readFileSync(new URL("./known-failures.json", import.meta.url), "utf8"),
) as KnownFailures;

export const onlyKnownFailures = (): boolean => process.env.OMEGA_E2E_KNOWN_FAILURES === "only";

/** The files to leave out as a whole, relative to e2e. */
export const filesLeftOut = (): string[] =>
  onlyKnownFailures()
    ? []
    : Object.entries(KNOWN).flatMap(([file, tests]) => (tests === "all" ? [file] : []));

/** Whether this run leaves out the test `name` of `file`. */
export function leftOut(file: string, name: string): boolean {
  const tests = Object.hasOwn(KNOWN, file) ? KNOWN[file] : undefined;
  const known = tests === "all" || tests?.includes(name) === true;
  return onlyKnownFailures() ? !known : known;
}
