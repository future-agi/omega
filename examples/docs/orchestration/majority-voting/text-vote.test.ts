// Three voters, two of whom say "approve" in different spellings: the default normalize counts them
// together, so "approve" has 2 of 3 votes (a majority) and the winner is the first original answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./text-vote.ts";

const replies: Record<string, string> = { ada: "  Approve ", bo: "approve", cy: "Reject" };

test("a text vote decided by majority", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODELS.openai, (view) => {
    const voter = Object.keys(replies).find((id) => view.system.includes(`You are ${id}.`))!;
    return { text: replies[voter]! };
  }, main);
  assert.equal(requests.length, 3);
  for (const request of requests) assert.equal(lastUserText(request.view), "Should we merge pull request 42?");
  assert.equal(Object.getPrototypeOf(result.counts), null);
  assert.deepEqual({ ...result, counts: { ...result.counts } }, {
    winner: "  Approve ",
    votes: [
      { agentId: "ada", answer: "  Approve ", key: "approve" },
      { agentId: "bo", answer: "approve", key: "approve" },
      { agentId: "cy", answer: "Reject", key: "reject" }
    ],
    counts: { approve: 2, reject: 1 },
    failures: [],
    decidedBy: "majority"
  });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'winner: "  Approve " (majority)',
    'counts: {"approve":2,"reject":1}'
  ]);
});
