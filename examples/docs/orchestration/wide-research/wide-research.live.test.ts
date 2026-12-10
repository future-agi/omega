// The wide-research page, live: the wide_research tool on a real model. It checks what the page
// promises: the lead's model decides to call wide_research with the list, every item goes to the
// provider in its own tool-free call, the report comes back in item order, and the lead answers
// from it.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/orchestration/wide-research/wide-research.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWideResearchTool, runAgent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";

const live = liveModel();

test("a real model fans a list out with wide_research and answers from the report", { skip: live.skip }, async () => {
  const wideResearch = createWideResearchTool({ provider: live.provider!, maxItems: 5, defaultConcurrency: 3 });
  const result = await runAgent(
    {
      name: "Language scout",
      instructions: "Use wide_research once, with one item per language, to find the year each language first appeared. " +
        "Then answer with one line per language: the name and the year.",
      model: live.id!,
      tools: [wideResearch]
    },
    "When did Python, Rust and Go first appear?",
    { providers: [live.provider!] }
  );

  const calls = result.toolResults.filter((call) => call.name === "wide_research");
  const report = calls[0]?.content as { total: number; succeeded: number; failed: number; results: { item: string; ok: boolean }[] } | undefined;
  const answer = liveText(result.content);
  liveLog(`model: ${live.label}`);
  liveLog(`wide_research calls: ${calls.length}; items: ${report?.results.map((item) => `${item.item} ${item.ok ? "ok" : "failed"}`).join(", ")}`);
  liveLog(`answer: ${answer.replace(/\s+/g, " ")}`);
  assert.equal(calls.length, 1);
  assert.equal(report?.total, 3);
  assert.equal(report?.succeeded, 3);
  // The model writes each item's text; the report keeps them in the order it gave them.
  const items = report?.results.map((item) => item.item) ?? [];
  assert.match(items[0] ?? "", /python/i);
  assert.match(items[1] ?? "", /rust/i);
  assert.match(items[2] ?? "", /\bgo\b/i);
  assert.match(answer, /1991/);
  assert.match(answer, /2010|2015/);
  assert.match(answer, /2009/);
});
