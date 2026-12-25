// The release whose packages and images a check of this source can fetch.
//
// The source carries the version of the last tagged release, and that version is normally on the registries.
// A release that was tagged but never published to npm has no package there, and may have no image either.
// The ledger lists it under unpublishedReleases, and a check that needs published packages or images takes
// latestRelease instead.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const RECEIPTS_FILE = "release/npm-publish-receipts.json";

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

/**
 * The newest published release when `version` was tagged but never published. Undefined for every other
 * version, and in a tree without the ledger: the caller then uses `version` itself.
 * @param {string} version
 * @param {string} root the repository root
 * @returns {string | undefined}
 */
export function publishedInsteadOf(version, root) {
  const file = path.join(root, RECEIPTS_FILE);
  if (!existsSync(file)) return undefined;
  const { latestRelease, unpublishedReleases } = JSON.parse(readFileSync(file, "utf8"));
  if (!unpublishedReleases?.some((release) => release.version === version)) return undefined;
  if (!VERSION.test(String(latestRelease))) {
    throw new Error(
      `${RECEIPTS_FILE} names no published release (latestRelease "${latestRelease}")`,
    );
  }
  return latestRelease;
}
