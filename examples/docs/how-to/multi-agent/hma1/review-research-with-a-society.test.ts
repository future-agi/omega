// "Review research with a society": each subtask goes to the member whose role fits it, the review
// runs after the research and is handed it, maxPeerRounds: 0 keeps it to one call per subtask, and a
// failed research fails the review without calling the reviewer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMockDecompositionProvider, createProviderFromModel, runSociety } from "@omega/core";
import { withReplay, withRoutedReplay } from "@omega/core/testing";
import { candidates, main as society, plan, roles } from "./review-research-with-a-society.ts";
import { main as check, RECORDED, RESEARCH, REVIEW } from "./review-research-with-a-society-check.ts";

const MODEL = "openai:gpt-4o-mini";
const GOAL = "Research how SQLite handles concurrent writers, then review";

test("steps 1 to 3: the researcher researches, then the reviewer is handed the research", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, () => society());
  assert.equal(result.status, "completed");
  assert.deepEqual(
    result.subtaskExecution?.map((run) => [run.subtaskId, run.assignee, run.state, run.attempts]),
    [["research", "ana", "done", 1], ["review", "cy", "done", 1]]
  );
  assert.equal(requests.length, 2, "one model call per subtask");
  assert.deepEqual(requests.map((request) => request.view.tools), [[], []], "members have no tools");
  const researcherInput = requests[0]!.view.messages[0]!.text;
  const reviewerInput = requests[1]!.view.messages[0]!.text;
  assert.ok(researcherInput.startsWith(plan[0]!.objective));
  assert.ok(!researcherInput.includes("Prior completed subtask artifacts:"));
  assert.ok(reviewerInput.startsWith(plan[1]!.objective));
  assert.ok(reviewerInput.includes(`Prior completed subtask artifacts:\n`), "the dependency's artifact is handed on");
  assert.ok(reviewerInput.includes(RESEARCH.split("\n")[2]!));
  assert.equal(result.mergedArtifact, `${RESEARCH}\n---\n${REVIEW}`);
});

test("the default bidder gives each role its own member, and with fewer members than roles one member takes both", async () => {
  const other = [candidates[0]!, { id: "cy", name: "Cy", capabilities: "writes friendly summaries" }];
  const { result } = await withRoutedReplay(MODEL, () => ({ text: "done" }), () =>
    runSociety(GOAL, other, { societyId: "words" }, {
      roles,
      decompositionProvider: createMockDecompositionProvider(plan),
      workerProvider: createProviderFromModel(MODEL),
      maxPeerRounds: 0
    })
  );
  const review = result.subtaskExecution?.find((run) => run.subtaskId === "review");
  assert.equal(review?.assignee, "cy", "two roles, two members: Cy takes the role Ana does not");

  const alone = await withRoutedReplay(MODEL, () => ({ text: "done" }), () =>
    runSociety(GOAL, [candidates[0]!], { societyId: "alone" }, {
      roles,
      decompositionProvider: createMockDecompositionProvider(plan),
      workerProvider: createProviderFromModel(MODEL),
      maxPeerRounds: 0
    })
  );
  assert.deepEqual(alone.result.subtaskExecution?.map((run) => run.assignee), ["ana", "ana"]);
});

test("with the default maxPeerRounds (0) a subtask is one call; one peer review round adds two (the reply and the revision)", async () => {
  const calls = async (maxPeerRounds?: number) => {
    const { requests } = await withRoutedReplay(MODEL, () => ({ text: "done" }), () =>
      runSociety(GOAL, candidates, { societyId: "peers" }, {
        roles,
        decompositionProvider: createMockDecompositionProvider(plan),
        workerProvider: createProviderFromModel(MODEL),
        ...(maxPeerRounds !== undefined ? { maxPeerRounds } : {})
      })
    );
    return requests.length;
  };
  assert.equal(await calls(), 2);
  assert.equal(await calls(1), 6);
});

test("a research that fails fails the review too, and the reviewer is never called", async (t) => {
  t.mock.method(console, "log", () => {});
  const rateLimited = {
    request: { method: "POST", url: "https://api.openai.com/v1/responses" },
    response: { status: 429, json: { error: { message: "rate limited", type: "rate_limit_error" } } }
  };
  const { result, requests } = await withReplay({ exchanges: [rateLimited] }, () => society());
  assert.equal(requests.length, 1);
  assert.equal(result.status, "failed");
  assert.deepEqual(
    result.subtaskExecution?.map((run) => [run.subtaskId, run.state, run.attempts]),
    [["research", "failed", 1], ["review", "failed", 0]]
  );
});

test("check that it works: the page's output", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "research: ana done (attempts 1)",
    "review: cy done (attempts 1)",
    "status: completed",
    `${RESEARCH}\n---\n${REVIEW}`
  ]);
});
