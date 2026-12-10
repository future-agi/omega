// The command behind "Schedule a nightly agent"'s "Check that it works": four ticks on a pinned
// clock (before, at and after 02:00 on 25 September, then 02:00 the next night) against recorded
// model replies, in a temporary directory. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withReplay } from "@omega/core/testing";
import { nightlyExchanges } from "./replies.ts";
import { main as nightly } from "./schedule-a-nightly-agent.ts";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hw2-nightly-check-"));
  try {
    const clock = [
      "2026-09-25T01:45:00.000Z",
      "2026-09-25T02:00:07.000Z",
      "2026-09-25T02:15:00.000Z",
      "2026-09-26T02:00:04.000Z"
    ];
    const { result } = await withReplay({ exchanges: nightlyExchanges }, () => nightly(dir, clock));
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
