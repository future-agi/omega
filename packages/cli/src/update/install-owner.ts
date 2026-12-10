/**
 * Is a bundle directory install.sh's install? That receipt is the one positive signal that lets
 * `omega update --yes` replace the files in place.
 *
 * install.sh puts the CLI at `<install dir>/node_modules/@omega/cli` and records ownership beside it in
 * `<install dir>/.omega-install-owner` (install.sh `write_artifact_owner`), five lines:
 *
 *   omega-cli-install-owner-v1
 *   id=<install id>
 *   install=<install dir>
 *   command=<bin dir>/omega
 *   target=<install dir>/node_modules/.bin/omega
 *
 * Anything else has no such receipt: a registry install (npm owns its files, even when its release
 * identity is missing or broken), an unpacked bundle, a checkout's `dist-bundle`. For those the swap is
 * refused before any request is sent. `scripts/apply-bundle-swap.sh` repeats the check as the last line
 * of defence.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

export const INSTALL_OWNER_FILE = ".omega-install-owner";
export const INSTALL_OWNER_VERSION = "omega-cli-install-owner-v1";

export type InstallOwnerVerdict =
  | { readonly ok: true; readonly installRoot: string }
  | { readonly ok: false; readonly reason: string };

/** The verdict for the bundle directory `packageDir` (the directory holding the running entry). */
export function installOwnerVerdict(packageDir: string): InstallOwnerVerdict {
  let real: string;
  try {
    real = realpathSync(packageDir);
  } catch {
    return { ok: false, reason: `the install directory ${packageDir} could not be resolved` };
  }
  const scope = path.dirname(real);
  const modules = path.dirname(scope);
  if (path.basename(real) !== "cli" || path.basename(scope) !== "@omega" || path.basename(modules) !== "node_modules") {
    return { ok: false, reason: `${real} is not where install.sh puts omega in its install directory` };
  }
  const installRoot = path.dirname(modules);
  const receipt = path.join(installRoot, INSTALL_OWNER_FILE);
  try {
    if (!lstatSync(receipt).isFile()) {
      return { ok: false, reason: `${receipt} is not a regular file, so it is not install.sh's receipt` };
    }
  } catch {
    return { ok: false, reason: `there is no install.sh receipt at ${receipt}` };
  }
  let lines: string[];
  try {
    lines = readFileSync(receipt, "utf8").split("\n");
  } catch {
    return { ok: false, reason: `install.sh's receipt at ${receipt} could not be read` };
  }
  if (lines[lines.length - 1] === "") lines.pop();
  const valid =
    lines.length === 5 &&
    lines[0] === INSTALL_OWNER_VERSION &&
    /^id=.+/.test(lines[1] ?? "") &&
    lines[2] === `install=${installRoot}` &&
    /^command=\/.+/.test(lines[3] ?? "") &&
    lines[4] === `target=${path.join(installRoot, "node_modules", ".bin", "omega")}`;
  if (!valid) {
    return { ok: false, reason: `${receipt} is not install.sh's receipt for ${installRoot}` };
  }
  return { ok: true, installRoot };
}
