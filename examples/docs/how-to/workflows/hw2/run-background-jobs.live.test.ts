// Run background jobs, live: the page's enqueueTicket() queues two tickets in a SQLite store, then a
// worker drains them on a real model and readJob() reads each outcome back. The triage agent names
// openai:gpt-4o-mini, so the real model is registered under that id.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/workflows/hw2/run-background-jobs.live.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DurableRunController, DurableRunWorker, SqliteDurableRunStore, createOmega } from "@omega/core";
import { aliasProvider } from "../../../_shared/live-command.ts";
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { enqueueTicket, lookupOrder, readJob } from "./run-background-jobs.ts";

const live = liveModel();

test("queued tickets run on a real model in a worker, and their outcomes are stored", { skip: live.skip }, async () => {
  const storePath = join(mkdtempSync(join(tmpdir(), "omega-jobs-")), "runs.sqlite");
  const ids = [
    await enqueueTicket(storePath, "Ticket 101: order 88 shows two charges."),
    await enqueueTicket(storePath, "Ticket 102: order 91 never arrived.")
  ];
  const store = await SqliteDurableRunStore.open(storePath);
  try {
    const app = createOmega({ providers: [aliasProvider(live.provider!, "openai:gpt-4o-mini")], tools: [lookupOrder] });
    const controller = new DurableRunController({ runtime: app.runtime, store });
    const drained = await new DurableRunWorker({ controller, workerId: "jobs-1" }).run();
    liveLog(`model: ${live.label}`);
    liveLog(`queued ${ids.length} jobs; ${drained.workerId} ran ${drained.dispatched}, then stopped: ${drained.stoppedReason}`);
    assert.equal(drained.dispatched, 2);
  } finally {
    store.close();
  }
  for (const id of ids) {
    const job = await readJob(storePath, id);
    liveLog(`${job.status}: ${liveText((job.answer ?? "") as string).replace(/\s+/g, " ").slice(0, 200)}`);
    assert.equal(job.status, "succeeded");
  }
});
