// The browser tests that fail today, by file: `tests` is `"all"` for a file that cannot start, else their full names, with the
// reason and the last day they are left out. CI leaves them out until then (vitest.e2e.config.ts) and runs them again after it.
// OMEGA_E2E_KNOWN_FAILURES=only runs only them, to see which can leave the list.
import { readFileSync } from "node:fs";

export interface KnownFailure {
  readonly tests: "all" | readonly string[];
  readonly reason: string;
  /** The last day (UTC, YYYY-MM-DD) the tests are left out. */
  readonly until: string;
}

type KnownFailures = Readonly<Record<string, readonly KnownFailure[]>>;

const KNOWN = JSON.parse(
  readFileSync(new URL("./known-failures.json", import.meta.url), "utf8"),
) as KnownFailures;

export const onlyKnownFailures = (): boolean => process.env.OMEGA_E2E_KNOWN_FAILURES === "only";

const today = (): string => new Date().toISOString().slice(0, 10);

/** The entries of `file` that still hold on the day `day`. */
const entriesOf = (file: string, day: string): readonly KnownFailure[] =>
  (Object.hasOwn(KNOWN, file) ? (KNOWN[file] ?? []) : []).filter((entry) => day <= entry.until);

/** The files to leave out as a whole on the day `day`, relative to e2e. */
export const filesLeftOut = (day = today()): string[] =>
  onlyKnownFailures()
    ? []
    : Object.keys(KNOWN).filter((file) =>
        entriesOf(file, day).some(({ tests }) => tests === "all"),
      );

/** Whether this run leaves out the test `name` of `file` on the day `day`. */
export function leftOut(file: string, name: string, day = today()): boolean {
  const known = entriesOf(file, day).some(({ tests }) => tests === "all" || tests.includes(name));
  return onlyKnownFailures() ? !known : known;
}
