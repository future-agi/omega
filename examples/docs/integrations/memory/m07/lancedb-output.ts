// The command behind the LanceDB page's output block. CI does not install `@lancedb/lancedb`, so by default
// this serves the in-process stand-in (lancedb-stand-in.ts) in the package's place and runs lancedb.ts
// end to end through the store's real code, with its directory in a temporary directory.
// With OMEGA_TEST_OPTDEP_MODULES pointing at a directory where `@lancedb/lancedb` is installed, it loads
// the real package instead; the live test in lancedb.test.ts runs it that way and checks that it
// prints the same lines. It names the package it used on stderr. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installedPackageUrl } from "./live-server.ts";
import { standInPackage } from "./optional-packages.ts";

export async function main(packageUrl = new URL("./lancedb-stand-in.ts", import.meta.url).href) {
  standInPackage("@lancedb/lancedb", packageUrl);
  const { main: example } = await import("./lancedb.ts");
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-lancedb-"));
  try {
    return await example(join(dir, "omega-lance"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) {
  const installed = installedPackageUrl("@lancedb/lancedb");
  await main(installed);
  process.stderr.write(`@lancedb/lancedb: ${installed === undefined ? "stand-in" : "installed package"}\n`);
}
