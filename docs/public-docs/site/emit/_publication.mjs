/** Publication evidence for agent outputs; workspace privacy and version are not evidence. */
import { existsSync } from "node:fs";
import path from "node:path";
import { loadPackagePublication } from "../../../../scripts/docs/generate-package-reference.mjs";
import { publishedNpmName } from "../../../../scripts/release/coordinates.mjs";

export function publicationSummary(repoRoot) {
  // Standalone documentation fixtures may have neither release input. A receipt without
  // distribution coordinates cannot be matched, so fail rather than claim publication.
  if (!existsSync(path.join(repoRoot, "release", "distribution.json"))) {
    if (existsSync(path.join(repoRoot, "release", "npm-publish-receipts.json"))) {
      throw new Error("Publication receipts require release/distribution.json");
    }
    return { received: 0, expected: 0 };
  }
  const { distribution, receipts } = loadPackagePublication(repoRoot);
  const names = new Set([distribution.ship.cli, ...distribution.ship.libraries]
    .map((name) => publishedNpmName(distribution, name)));
  return { received: receipts.filter((receipt) => names.has(receipt.package)).length, expected: names.size };
}
