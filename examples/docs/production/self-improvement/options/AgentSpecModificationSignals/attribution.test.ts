// signals.attribution: every change records the top cause's artifact and the attribution's
// fingerprint; without it there is no attributionRef. signals.metadata changes nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { proposeAgentSpecModification } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { main } from "./attribution.ts";
import { RECORDED, main as output } from "./attribution-output.ts";

const LINES = [
  "answer: You live in Lisbon.",
  "top cause: memory_block, 1 candidate(s)",
  "append_instruction grounded in it: true",
  "attribution fingerprint on the change: true"
];

test("the proposed instruction change points at the recalled memory record", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), LINES);
  assert.equal(requests.length, 2);
  const [top] = result.attribution.candidates;
  assert.match(top?.artifactId ?? "", /^mem_/);
  assert.deepEqual(result.proposal.changes[0]?.attributionRef, {
    fingerprint: result.attribution.fingerprint,
    causeArtifactId: top?.artifactId
  });
});

test("no attribution, no attributionRef; metadata is not read", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, main);
  const spec = { id: "profile-desk", name: "Profile desk", instructions: "Answer briefly.", model: "openai:gpt-4o-mini" };
  const criteria = { errorClassThreshold: 2, instructionGuards: { "stale-profile": "Confirm." } };
  const plain = proposeAgentSpecModification(spec, { errorClasses: { "stale-profile": 2 } }, criteria);
  assert.equal(plain.changes[0]?.attributionRef, undefined);
  const tagged = proposeAgentSpecModification(
    spec,
    { errorClasses: { "stale-profile": 2 }, metadata: { window: "2026-09-24" } },
    criteria
  );
  assert.equal(tagged.fingerprint, plain.fingerprint);
  assert.equal(tagged.metadata, undefined);
  assert.ok(result.proposal.changes.length === 1);
});

test("the output script prints the example's lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), LINES);
});
