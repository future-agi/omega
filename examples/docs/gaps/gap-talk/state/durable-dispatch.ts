// Orchestration "Shared state", durable society dispatch after a crash: a society run puts each
// subtask on a durable queue file; the process is killed while it holds a lease; a second run of the
// same society resumes from the file, reuses the finished subtask's recorded artifact and runs the rest.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMockDecompositionProvider, createWorkQueue, runSociety } from "@omega/core";
import { CANDIDATES, GOAL, PLAN } from "./durable-crash-worker.ts";

export async function main() {
  const queueFilePath = join(mkdtempSync(join(tmpdir(), "omega-society-")), "queue.jsonl");
  const worker = fileURLToPath(new URL("./durable-crash-worker.ts", import.meta.url));
  const run = spawnSync(process.execPath, ["--import", "tsx", worker, queueFilePath]); // (1)
  console.log(`society process: killed by ${run.signal}`);

  const events = readFileSync(queueFilePath, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as { type: string; item: { payload: { workItemId: string } } });
  const history = events.map((e) => `${e.type} ${e.item.payload.workItemId}`);
  console.log(`queue file: ${history.join(", ")}`);

  const ran: string[] = [];
  const resumed = await runSociety(GOAL, CANDIDATES, { societyId: "key-rotation" }, { // (2)
    decompositionProvider: createMockDecompositionProvider(PLAN),
    maxPeerRounds: 0,
    clock: () => Date.now() + 60_000, // (3)
    durableDispatch: { enabled: true, queueFilePath, resume: true }, // (4)
    workerExecutor: async ({ subtaskId, context }) => {
      ran.push(subtaskId);
      return `rotated after reading: ${context.dependencyContext.includes("billing-live") ? "the key list" : "nothing"}`;
    }
  });
  console.log(`resumed from the file: ${resumed.durableDispatch?.resumedSubtaskIds.join(", ")}`);
  console.log(`ran again: ${ran.join(", ")}`);
  console.log(`status: ${resumed.status}`);
  const states = createWorkQueue({ filePath: queueFilePath }).list()
    .map((item) => `${item.payload["workItemId"]}=${item.state}`);
  console.log(`states: ${states.join(", ")}`);
  return { queueFilePath, resumed, ran };
}

if (process.argv[1] === import.meta.filename) await main();
