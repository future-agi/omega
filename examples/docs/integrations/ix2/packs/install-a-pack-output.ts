// Run install-a-pack.ts in a temporary directory.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as example } from "./install-a-pack.ts";

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-packs-"));
  try {
    return await example(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
