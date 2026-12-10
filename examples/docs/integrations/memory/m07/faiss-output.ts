// The command behind the FAISS page's output block. CI does not install `faiss-napi`, so by default
// this serves the in-process stand-in (faiss-stand-in.ts) in the package's place and runs faiss.ts
// end to end through the store's real code, with its sidecar file in a temporary directory.
// With OMEGA_TEST_OPTDEP_MODULES pointing at a directory where `faiss-napi` is installed, it loads
// the real package instead; the live test in faiss.test.ts runs it that way and checks that it
// prints the same lines. It names the package it used on stderr. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installedPackageUrl } from "./live-server.ts";
import { standInPackage } from "./optional-packages.ts";

export async function main(packageUrl = new URL("./faiss-stand-in.ts", import.meta.url).href) {
  standInPackage("faiss-napi", packageUrl);
  const { main: example } = await import("./faiss.ts");
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-faiss-"));
  try {
    return await example(join(dir, "omega-faiss.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) {
  const installed = installedPackageUrl("faiss-napi");
  await main(installed);
  process.stderr.write(`faiss-napi: ${installed === undefined ? "stand-in" : "installed package"}\n`);
}
