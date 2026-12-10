// The coordinator's replies come in call order: the task ledger, a progress ledger per decision,
// and the final answer. Members reply between the decisions that pick them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.js";
import { main } from "./release-note.ts";

const task = { facts: ["Uploads fail on flaky networks."], plan: ["Research retries", "Write note"] };
const decide = (nextSpeaker: string, instruction: string, requestSatisfied = false) => JSON.stringify({
  requestSatisfied, inLoop: false, progressMade: true, nextSpeaker, instruction
});
const replies = [
  JSON.stringify(task),
  decide("researcher", "Find how uploads retry."),
  "Uploads retry temporary failures three times.",
  decide("writer", "Write the release note."),
  "Uploads now retry temporary failures.",
  decide("writer", "", true),
  "Release note: uploads now retry temporary failures up to three times."
];

test("the coordinator plans, picks each member, and writes the answer", async () => {
  const { result, requests } = await withReplay(
    { exchanges: replies.map((text) => replyExchange(MODELS.openai, { text })) },
    main
  );
  assert.deepEqual(result, {
    answer: "Release note: uploads now retry temporary failures up to three times.",
    task,
    satisfied: true,
    turns: [
      "researcher (completed): Uploads retry temporary failures three times.",
      "writer (completed): Uploads now retry temporary failures."
    ],
    replans: 0
  });
  assert.equal(requests.length, 7);
  const shown = requests.map((request) => JSON.stringify(request.view));
  assert.ok(shown[0]!.includes("Write the initial task ledger"));
  assert.ok(shown[2]!.includes("Find how uploads retry."));
  assert.ok(shown[4]!.includes("Uploads retry temporary failures three times."));
  assert.ok(shown[6]!.includes("Write the final answer"));
});
