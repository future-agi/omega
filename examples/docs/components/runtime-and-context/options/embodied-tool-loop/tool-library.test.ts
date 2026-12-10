// The tool library's method options: minSuccessRate refuses a tool below it (and composition then
// declines, since one tool covers the need), gluePort and codegenPort name the implementation,
// metadata rides on the proposal, and improvementThreshold decides whether a tool needs improving.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEmbodiedToolLoop } from "@omega/core";
import { main } from "./tool-library.ts";

test("each method option has its documented effect", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "recommendTool:      single; minSuccessRate 0.5 gives none",
    "composition:        composed_lookup_order+draft_reply, glue:lookup_order>draft_reply",
    '                    metadata {"ticket":"T-7"}',
    "proposeImprovement: 1.0.1, forge:stub:lookup_order:improved-from-1.0.0",
    "                    improvementThreshold 0.3 gives null",
    "proposeForge:       refund_order, forge:stub:refund_order:v1",
    "                    with codegenPort codegen:refund_order"
  ]);
});

const tool = (id: string, tags: string[]) => ({
  id,
  description: id,
  capabilityTags: tags,
  primaryInputKey: "in",
  primaryOutputKey: "out"
});

test("minSuccessRate: a tool with no outcomes yet always qualifies; the best rate wins", () => {
  const library = createEmbodiedToolLoop([tool("a", ["x"]), tool("b", ["x"])]);
  const need = { description: "x", requiredCapabilityTags: ["x"] };
  const fresh = library.recommendTool(need, { minSuccessRate: 0.9 });
  assert.equal(fresh.kind === "single" && fresh.successRate, null);
  library.recordToolOutcome("a", "failure");
  library.recordToolOutcome("b", "success");
  const best = library.recommendTool(need, { minSuccessRate: 0.9 });
  assert.equal(best.kind === "single" && best.tool.id, "b");
});

test("improvementThreshold defaults to 0.85; an unused or unknown tool gets no proposal", () => {
  const library = createEmbodiedToolLoop([tool("a", ["x"])]);
  assert.equal(library.proposeImprovement("a"), null, "no outcomes yet");
  assert.equal(library.proposeImprovement("missing"), null);
  for (let i = 0; i < 17; i += 1) library.recordToolOutcome("a", "success");
  for (let i = 0; i < 3; i += 1) library.recordToolOutcome("a", "failure");
  assert.equal(library.proposeImprovement("a"), null, "0.85 is not below the default threshold");
  library.recordToolOutcome("a", "failure");
  const proposal = library.proposeImprovement("a", { codegenPort: { generateImplementationRef: () => "", generateImprovementRef: () => "codegen:v2" }, metadata: { owner: "ops" } });
  assert.equal(proposal?.implementationRef, "codegen:v2");
  assert.deepEqual(proposal?.metadata, { owner: "ops" });
  assert.equal(proposal?.status, "proposed");
  assert.equal(proposal?.verified, false);
});

test("proposeForge: metadata rides on the proposal, which is never verified or applied", () => {
  const library = createEmbodiedToolLoop();
  const proposal = library.proposeForge({ capability: "refund order", reason: "none" }, { metadata: { owner: "billing" } });
  assert.deepEqual(proposal.metadata, { owner: "billing" });
  assert.equal(proposal.verified, false);
  assert.equal(proposal.applied, false);
});
