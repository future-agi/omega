import assert from "node:assert/strict";
import { test } from "node:test";
import { messageToText } from "@omega/core";
import { app, firstQuestion, notOnTeam, plannerModel, reviewerModel, reviewStepMs, sections, teamQuestion, workflow } from "./entry.ts";
import "./worker-network-guard.ts"; // The snippet coverage gate checks direct imports.

test("the desk entry gives the reviewer the planner's draft and returns both contributions", async () => {
  const answer = await app.runWorkflow(workflow, firstQuestion);
  assert.equal(answer.status, "succeeded");
  assert.equal(answer.output, "Planner: The report is ready. Reviewer: I verified the report.");

  const file = await app.runWorkflow(workflow, "Send report.txt");
  assert.equal(file.status, "succeeded");
  assert.deepEqual(plannerModel.requests.map(({ messages }) => messageToText(messages.at(-1)!)), [
    firstQuestion, "Send report.txt"
  ]);
  assert.deepEqual(reviewerModel.requests.map(({ messages }) => messageToText(messages.at(-1)!)), [
    `${firstQuestion}\nPlanner: The report is ready.`
  ]);
});

test("a Reviewer that waits for the team is asked only after it joins: the Planner names the pickup, then relays the answer", async () => {
  process.env.TEAM_ROOM_REVIEW_STEP_MS = "0";
  const before = await app.run("planner", teamQuestion);
  assert.equal(before.content, notOnTeam);

  // What the served run does for a member of the entry's team (omega team add reviewer --entry desk).
  app.registerAgent({ ...app.getAgent("reviewer"), askPolicy: { from: "workspace" } });
  const reviewerCalls = reviewerModel.requests.length;
  const result = await app.run("planner", teamQuestion);
  assert.equal(result.content, "Reviewer picked up ask-1\nPlanner: I verified the report.");
  const reviewer = reviewerModel.requests.slice(reviewerCalls);
  assert.equal(reviewer.length, sections.length + 1, "one request per section read, then the answer");
  app.registerAgent({ ...app.getAgent("reviewer"), askPolicy: { from: "none" } });
});

test("the Reviewer reflects a steer message in its answer", async () => {
  process.env.TEAM_ROOM_REVIEW_STEP_MS = "0";
  const result = await app.run("reviewer", "[steer from the user] Check the totals.");
  assert.equal(result.content, "I verified the report. Totals checked as asked.");
});

test("the pause between sections comes from TEAM_ROOM_REVIEW_STEP_MS and defaults to 4000", async () => {
  delete process.env.TEAM_ROOM_REVIEW_STEP_MS;
  assert.equal(reviewStepMs(), 4000);
  process.env.TEAM_ROOM_REVIEW_STEP_MS = "40";
  const started = Date.now();
  await app.run("reviewer", "Please verify the report.");
  assert.ok(Date.now() - started >= sections.length * 40 - 10, "the Reviewer waits between sections");
});
