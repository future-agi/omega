// Declined writes, keyless. The smallest example calls the wrapped approval handler directly; the
// agent example runs the real agent loop, tools and sandbox against recorded model turns.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DECLINED_WRITE_REFUSAL_PREFIX, DECLINED_WRITE_REVIEWER } from "@omega/core";
import { withRoutedReplay } from "@omega/core/testing";
import { main as agentOutput } from "./decline-agent-output.ts";
import { MODEL, NOTES, REDIRECT, responder } from "./decline-agent-replies.ts";
import { main as agentExample } from "./decline-agent.ts";
import { main as smallest } from "./decline.ts";

test("a shell line that writes a declined path is refused without asking again", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await smallest();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "file_write: declined by ana",
    "bash: refused by declined-write-policy",
    "operator was asked about: file_write"
  ]);
  assert.equal(result.second.reviewerId, DECLINED_WRITE_REVIEWER);
  assert.ok(result.second.reason?.startsWith(DECLINED_WRITE_REFUSAL_PREFIX));
  assert.match(result.second.reason ?? "", /declined a write to notes\.txt/);
});

export const AGENT_EXPECTED = [
  "operator: Save the release notes to notes.txt.",
  "  operator asked about file_write: no",
  "  file_write: refused",
  "  bash: refused",
  "  agent: I did not write notes.txt: the operator declined it.",
  "  notes.txt exists: false",
  "operator: OK, write the release notes to notes.txt now.",
  "  operator asked about bash: yes",
  "  bash: ran",
  "  agent: Wrote notes.txt.",
  `  notes.txt: ${NOTES}`
];

test("in an agent run the decline holds for the turn and lifts at the operator's next message", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => agentExample(MODEL));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), AGENT_EXPECTED);
  const refusedBash = result.first.toolResults.find((call) => call.name === "bash");
  assert.equal(refusedBash?.ok, false);
  const seen = requests[2]!.view.toolResults.at(-1)?.output ?? "";
  assert.ok(seen.includes(DECLINED_WRITE_REFUSAL_PREFIX), "the model reads why the redirect was refused");
  assert.match(seen, /no redirect, tee,/);
  assert.match(seen, /declined a write to notes\.txt/);
  assert.match(seen, /Say what you would have written/);
  assert.match(seen, /new message/);
  assert.equal(requests[3]!.view.toolResults.length, 0, "turn 2 starts fresh");
  assert.equal(result.notes, NOTES);
  assert.ok(REDIRECT.includes("> notes.txt"));
});

test("the agent output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await agentOutput();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), AGENT_EXPECTED);
});
