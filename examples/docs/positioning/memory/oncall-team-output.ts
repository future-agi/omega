// The command behind the on-call team's output block on the memory backends page: runs
// oncall-team.ts against its recorded replies, on SQLite in a temporary directory, then removes it.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteVectorMemoryStore } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { main as example } from "./oncall-team.ts";
import { onCallExchanges } from "./replies.ts";

export async function main() {
  const live = process.env.OMEGA_LIVE_MODEL;
  delete process.env.OMEGA_LIVE_MODEL; // the recorded replies are OpenAI's; keep this run keyless
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-oncall-"));
  try {
    const open = () => SqliteVectorMemoryStore.open(join(dir, "oncall-memory.db"));
    const { result } = await withReplay({ exchanges: onCallExchanges() }, () => example(open));
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (live !== undefined) process.env.OMEGA_LIVE_MODEL = live;
  }
}

if (process.argv[1] === import.meta.filename) await main();
