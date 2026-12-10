// Run read-only tools in parallel, live: the page's tools on a real model with toolConcurrency 4.
// When the model asks for several pages in one turn, their fetches overlap in the timeline; the
// unannotated save_summary never runs beside them.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/tools/ht2/run-read-only-tools-in-parallel.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { liveLog, liveModel } from "../../../_shared/live-model.ts";
import { createTools } from "./run-read-only-tools-in-parallel.ts";

const live = liveModel();

test("a real model's page fetches in one turn overlap; the write runs alone", { skip: live.skip }, async () => {
  const timeline: string[] = [];
  await runAgent(
    { name: "Docs researcher", instructions: "Fetch every page you need in one turn, save a summary, then answer briefly.", model: live.id!, tools: createTools(timeline) },
    "Summarise the install, quickstart and tools pages.",
    { providers: [live.provider!], toolConcurrency: 4 }
  );
  liveLog(`model: ${live.label}`);
  for (const line of timeline) liveLog(line);
  const starts = timeline.filter((line) => line.startsWith("start fetch_page")).length;
  assert.ok(starts >= 2, "the model fetched several pages");
  const firstEnd = timeline.findIndex((line) => line.startsWith("end   fetch_page"));
  assert.ok(timeline.slice(0, firstEnd).filter((line) => line.startsWith("start fetch_page")).length >= 2, "two fetches were running at once");
  const save = timeline.indexOf("start save_summary");
  if (save !== -1) assert.equal(timeline[save + 1], "end   save_summary", "nothing runs beside the write");
});
