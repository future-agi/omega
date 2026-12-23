/**
 * The version of the data a release writes to the Omega home and to a project's `.omega` folder.
 *
 * With an update that is made ready beside a running omega, windows of two versions work on the same data. A release
 * whose data an older one cannot read must raise this number. The updater then does not put it in use while an older
 * window is open (package-manager-update.ts), and a rollback says what it means (registry-rollback.ts).
 *
 * Every published package names its number in package.json (`omegaDataVersion`, written by scripts/bundle.mjs and
 * scripts/release/stage-npm.mjs). A package without one is from before this field and writes version 1.
 * data-version.test.ts ties the number to the schemas it stands for.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

export const OMEGA_DATA_VERSION = 1;

/** The data version of the package in `dir`; 1 when its manifest names none. */
export function dataVersionOf(dir: string): number {
  try {
    const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
      omegaDataVersion?: unknown;
    };
    const { omegaDataVersion: named } = manifest;
    return typeof named === "number" && Number.isInteger(named) && named > 0 ? named : 1;
  } catch {
    return 1;
  }
}
