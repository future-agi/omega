// Wide research, keyless. The fan-out, the tool and the agent loop are the real runtime; where a
// model answers, recorded replies are served in the vendor's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OMEGA_WIDE_RESEARCH_MAX_ITEMS,
  createProviderFromModel,
  createWideResearchTool,
  runAgent
} from "@omega/core";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { MODEL, responder } from "./replies.ts";
import { main as grounding } from "./grounding.ts";
import { main as smallest } from "./smallest.ts";
import { main as toolOutput } from "./tool-output.ts";
import { main as tool } from "./tool.ts";

const printed = (log: { mock: { calls: { arguments: unknown[] }[] } }) =>
  log.mock.calls.map((call) => String(call.arguments[0]));

test("smallest: one worker per item, a throw fails only its item, order is kept", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const report = await smallest();
  assert.deepEqual(printed(log), [
    "done lamp-01: ok",
    "done desk-02: ok",
    "done chair-03: no price for chair-03",
    "done sofa-04: ok",
    "total 4, succeeded 3, failed 1",
    "0 lamp-01: 40",
    "1 desk-02: 180",
    "2 chair-03: failed",
    "3 sofa-04: 950"
  ]);
  assert.equal(report.results[2]!.error, "no price for chair-03");
});

export const TOOL_EXPECTED = [
  "wide_research: 3/3 items, width 32",
  "Acme: yes (3-5 days). Bolt: no. Cobalt: yes (7 days)."
];

test("tool: the lead calls wide_research once; each item is one tool-free call", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => tool(MODEL));
  assert.deepEqual(printed(log), TOOL_EXPECTED);
  assert.equal(requests.length, 5, "lead, three items, lead");
  const items = requests.filter((r) => !r.view.tools.includes("wide_research"));
  assert.equal(items.length, 3);
  for (const item of items) {
    assert.match(lastUserText(item.view), /^Does this vendor ship to Portugal\?\n\nItem: \w+$/);
    assert.deepEqual(item.view.tools, []);
    assert.equal(item.view.system, "", "the default worker instructions are not sent to the model");
  }
  assert.equal(result.toolResults[0]!.ok, true, "risk medium: it ran with no approval handler");
  const report = result.toolResults[0]!.content as { results: { item: string; output: string }[] };
  assert.deepEqual(report.results.map((r) => r.output), ["Acme: yes, 3-5 days", "Bolt: no", "Cobalt: yes, 7 days"]);
});

test("tool: a batch over maxItems is refused before any item runs", async (t) => {
  t.mock.method(console, "log", () => {});
  const six = ["Acme", "Bolt", "Cobalt", "Delta", "Ember", "Flint"];
  const { result, requests } = await withRoutedReplay(MODEL, responder(six), () => tool(MODEL));
  assert.equal(requests.length, 2, "only the lead's two turns: no item was run");
  const refusal = result.toolResults[0]!.content as { error: string };
  assert.match(refusal.error, /^wide_research accepts at most 5 items per call \(got 6\)\. Split/);
});

test("the tool is refused at construction without a model, and is read-only, open-world, risk medium", () => {
  assert.throws(() => createWideResearchTool({ provider: undefined as never }), TypeError);
  const made = createWideResearchTool({ provider: { id: "any", generate: async () => ({ content: "" }) } as never });
  assert.equal(made.name, "wide_research");
  assert.deepEqual(
    [made.annotations?.readOnly, made.annotations?.openWorld, made.annotations?.risk],
    [true, true, "medium"]
  );
  assert.equal(OMEGA_WIDE_RESEARCH_MAX_ITEMS, 100);
});

test("tool: with approvalRiskThreshold medium, a sweep needs approval and none is given", async () => {
  const { result, requests } = await withRoutedReplay(MODEL, responder(), async () => {
    const provider = createProviderFromModel(MODEL);
    return runAgent(
      { name: "Scout", instructions: "Use wide_research.", model: MODEL, tools: [createWideResearchTool({ provider })] },
      "Do Acme, Bolt and Cobalt ship to Portugal?",
      { providers: [provider], approvalRiskThreshold: "medium" }
    );
  });
  assert.equal(result.toolResults[0]!.ok, false);
  assert.equal(requests.length, 2, "no item ran");
});

test("the tool output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await toolOutput();
  assert.deepEqual(printed(log), TOOL_EXPECTED);
});

test("grounding: a citation to a page the sweep never fetched is flagged and counted", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const report = await grounding();
  assert.deepEqual(printed(log), [
    "qdrant: Qdrant is released under the Apache 2.0 licence [https://qdrant.example/licence].",
    "milvus: Milvus is released under the Apache 2.0 licence [unfetched source: milvus.example].",
    "citations 2, fetched 0.5, supported 0.5",
    "never fetched: https://milvus.example/licence"
  ]);
  assert.equal(report.citationGrounding?.unfetchedCitations, 1);
});
