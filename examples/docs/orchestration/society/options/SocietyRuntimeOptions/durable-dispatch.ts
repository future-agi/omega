// SocietyRuntimeOptions.durableDispatch (SocietyDurableDispatchRuntimeOptions), on by default. Each subtask
// goes through a durable work queue: submitted, leased by a worker id, then settled. The queue is a JSONL log
// on disk: queueFilePath, else a file of the run's own under .omega/societies/<societyId>/ in the working directory.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { runSociety } from "@omega/core";
import { base, CANDIDATES, GOAL } from "../crew.ts";

type QueueEvent = { type: string; workerId?: string; item: { priority: string } };

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-society-queue-"));
  const queueFilePath = join(dir, "society-queue.jsonl");
  const logged = await runSociety(GOAL, CANDIDATES, { societyId: "sqlite-desk" }, {
    ...base(),
    maxPeerRounds: 1,
    durableDispatch: {
      enabled: true, // (1)
      queueFilePath, // (2)
      workerId: "night-shift", // (3)
      defaultPriority: "high"
    }
  });
  const events = readFileSync(queueFilePath, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as QueueEvent);
  const leased = events.find((event) => event.type === "leased");

  const quiet = await runSociety(GOAL, CANDIDATES, { societyId: "sqlite-desk-2" }, {
    ...base(),
    maxPeerRounds: 1,
    durableDispatch: { enabled: true, recordMessages: false } // (4)
  });
  const { queueFilePath: _path, ...receipt } = logged.durableDispatch!;
  return {
    dir,
    receipt,
    queueEvents: events.map((event) => event.type),
    leasedBy: leased?.workerId,
    priority: leased?.item.priority,
    quietMessagesRecorded: quiet.durableDispatch?.messagesRecorded,
    quietQueueDir: relative(process.cwd(), dirname(quiet.durableDispatch?.queueFilePath ?? ""))
  };
}

if (process.argv[1] === import.meta.filename) {
  const { dir: _dir, ...shown } = await main();
  console.log(JSON.stringify(shown, null, 2));
}
