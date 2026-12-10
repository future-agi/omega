// The command behind the step 4 output block of "Run an orchestration plan": it runs the example
// with the finish time the committed release.trace.json was written with, and writes the trace to a
// temporary file, so the repository copy stays as it is. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as example } from "./orchestration-plan.ts";

/** When the committed release.trace.json says the work finished. */
export const FINISHED_AT = "2026-09-25T10:00:00.000Z";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-orchestration-plan-"));
  return example(join(dir, "release.trace.json"), FINISHED_AT);
}

if (process.argv[1] === import.meta.filename) await main();
