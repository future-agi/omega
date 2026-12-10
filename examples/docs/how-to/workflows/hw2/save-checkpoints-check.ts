// The command behind "Save checkpoints to your own store"'s "Check that it works": the page's code
// with its SQLite file in a temporary directory. It prints what the table holds for the thread after
// the failed run, then after the resume. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentWorkflowCheckpoint } from "@omega/core";
import { SqliteCheckpointSaver, outside, resumeRelease, startRelease } from "./save-checkpoints.ts";

const THREAD = "release-2.4.0";

function rows(checkpoints: readonly AgentWorkflowCheckpoint[], from = 0): string[] {
  return checkpoints.slice(from).map((c, index) => {
    const next = c.nextNodeIds.length > 0 ? c.nextNodeIds.join(", ") : "-";
    return `  ${String(from + index + 1).padStart(2)}  ${c.phase.padEnd(15)} round ${c.superstep}  next ${next}`;
  });
}

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hw2-checkpoints-check-"));
  const path = join(dir, "checkpoints.sqlite");
  outside.cmsUp = false;
  outside.calls.length = 0;
  try {
    const first = new SqliteCheckpointSaver(path);
    const failed = await startRelease(first, THREAD);
    const saved = await first.history(THREAD);
    first.close();
    console.log(`first run: ${failed.status} (${(failed.output as { error: string }).error})`);
    console.log(rows(saved).join("\n"));

    outside.cmsUp = true;
    const later = new SqliteCheckpointSaver(path);
    const resumed = await resumeRelease(later, THREAD);
    const all = await later.history(THREAD);
    later.close();
    console.log(`resumed from row ${saved.length}: ${resumed.status}`);
    console.log(rows(all, saved.length).join("\n"));
    console.log(`tools called: ${outside.calls.join(", ")}`);
    return { failed, resumed, all };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
