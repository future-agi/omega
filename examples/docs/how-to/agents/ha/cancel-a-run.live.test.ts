// Cancel a run, live: the page's report writer on a real model. The model calls build_report,
// which takes 5 seconds; a 4-second deadline, or a stop pressed after 3 seconds, ends the run inside
// the tool, and whyCancelled() tells the two apart.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/agents/ha/cancel-a-run.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { liveLog, liveModel } from "../../../_shared/live-model.ts";
import { reportWriter, whyCancelled } from "./cancel-a-run.ts";

const live = liveModel();

async function cancelledBy(signal: AbortSignal) {
  const writer = { ...reportWriter, spec: { ...reportWriter.spec, model: live.id! } };
  const started = Date.now();
  try {
    await runAgent(writer, "Summarise the Q3 sales report.", { providers: [live.provider!], run: { signal } });
    return { why: "answered", ms: Date.now() - started };
  } catch (error) {
    return { why: whyCancelled(error), ms: Date.now() - started };
  }
}

test("a deadline that passes while the tool runs ends the run as a deadline", { skip: live.skip }, async () => {
  const { why, ms } = await cancelledBy(AbortSignal.any([new AbortController().signal, AbortSignal.timeout(4_000)]));
  liveLog(`model: ${live.label}`);
  liveLog(`cancelled: ${why} after ${ms} ms`);
  assert.equal(why, "the deadline passed");
  assert.ok(ms < 5_000, "the 5-second tool did not finish");
});

test("a stop pressed while the tool runs ends the run as a stop", { skip: live.skip }, async () => {
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 3_000);
  const { why, ms } = await cancelledBy(AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)]));
  liveLog(`cancelled: ${why} after ${ms} ms`);
  assert.equal(why, "stopped by the user");
});
