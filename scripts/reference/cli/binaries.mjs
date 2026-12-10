/**
 * The npm `bin` entries of the Omega packages and whether they belong in the public reference.
 * In scope: `omega` plus the binaries of public adapter and harness packages. Out of scope: the
 * benchmark binaries, which are maintainer tooling (recorded in the omega shard's diagnostics).
 */
import { cmp } from "./shard-io.mjs";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const EXCLUDED = new Set(["@omega/bench"]);

/** [{ binary, packageName, entry (repo-relative), dir, excluded }] sorted by binary. */
export function readBinaries(repoRoot) {
  const out = [];
  for (const dir of readdirSync(path.join(repoRoot, "packages")).sort()) {
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(path.join(repoRoot, "packages", dir, "package.json"), "utf8"));
    } catch {
      continue;
    }
    if (!pkg.bin) continue;
    const bins = typeof pkg.bin === "string" ? { [pkg.name.split("/").pop()]: pkg.bin } : pkg.bin;
    for (const [binary, file] of Object.entries(bins)) {
      out.push({
        binary,
        packageName: pkg.name,
        version: pkg.version,
        description: pkg.description ?? "",
        entry: path.posix.join("packages", dir, file.replace(/^\.\//, "")),
        dir,
        excluded: EXCLUDED.has(pkg.name)
      });
    }
  }
  return out.sort((a, b) => cmp(a.binary, b.binary));
}
