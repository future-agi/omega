import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { runNamedTeam, type NamedTeamMemberInput } from "@omega/core";
import { replyExchange, scriptedModel, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.js";
import { cancelAfterResearch, createExample, main, task } from "./give-a-team-work.js";

const plan = {
  mode: "society", rationale: "Research before writing", subtasks: [
    { id: "research", objective: "Research the release", role: "explore",
      dependsOn: [], successCriterion: "release facts supplied" },
    { id: "write", objective: "Write a release note using the research", role: "implement",
      dependsOn: ["research"], successCriterion: "release note supplied" },
  ],
};
const research = "Uploads retry temporary failures.";
const note = "Release note: upload retries are available.";
const summary = `Release summary: ${research} ${note}`;

function fixture(projectId = "docs-project") {
  const planner = scriptedModel({ turns: [JSON.stringify(plan)] });
  const members = scriptedModel({ turns: [research, note, summary] });
  return { ...createExample({ planner, members }, projectId), planner, members };
}

function replayMain() {
  return withReplay({ exchanges: [
    replyExchange(MODELS.openai, { text: JSON.stringify(plan) }),
    ...[research, note, summary].map((text) => replyExchange(MODELS.openai, { text })),
  ] }, main);
}

if (process.argv.includes("--example")) {
  await replayMain();
} else {
const { test } = await import("node:test");

const output = [
  "status: completed",
  "output: Release summary: Uploads retry temporary failures. " +
    "Release note: upload retries are available.",
  "researcher / research / 1: completed",
  "writer / write / 1: completed",
  "critic / $integration / 1: completed",
  "trace recorded: true",
];

test("main prints the documented result without network requests", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: { result, recorded }, requests } = await replayMain();
  assert.equal(requests.length, 4);
  assert.ok(JSON.stringify(requests[0]!.view).includes(task));
  assert.ok(JSON.stringify(requests[0]!.view).includes("research explore evidence"));
  assert.ok(JSON.stringify(requests[2]!.view).includes(research));
  assert.ok(JSON.stringify(requests[3]!.view).includes(research));
  assert.ok(JSON.stringify(requests[3]!.view).includes(note));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.equal(result.teamId, "release-team");
  assert.equal(result.teamRevision, "revision-4");
  assert.equal(result.runId, "docs-release-run");
  assert.equal(result.planSubstituted, false);
  assert.ok(result.trace.events.length > 0);
  assert.deepEqual(recorded.map((event) => event.id), result.trace.events.map((event) => event.id));
  assert.ok(recorded.every((event) => event.runId === result.runId));
});

test("the documented test-side replay command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/multi-agent/give-a-team-work.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});

test("the planner sees the goal and capabilities; members get dependencies and integration parts",
  async (t) => {
    const { options } = fixture();
    const load = t.mock.fn(options.loadTeam);
    const execute = t.mock.fn(options.executeMember);
    const generate = t.mock.method(options.planner.decompositionProvider, "generate");
    const result = await runNamedTeam("release-team", task, {
      ...options, loadTeam: load, executeMember: execute,
    });
    assert.equal(load.mock.callCount(), 1);
    assert.equal(load.mock.calls[0]!.arguments[0], "release-team");
    assert.equal(generate.mock.callCount(), 1);
    const plannerInput = JSON.stringify(generate.mock.calls[0]!.arguments);
    assert.ok(plannerInput.includes(task));
    assert.ok(plannerInput.includes("research explore evidence"));
    assert.deepEqual(execute.mock.calls.map(({ arguments: [id, input] }) =>
      [id, input.kind, input.subtaskId]), [
      ["researcher", "subtask", "research"],
      ["writer", "subtask", "write"],
      ["critic", "integration", "$integration"],
    ]);
    const writer = execute.mock.calls[1]!.arguments[1];
    assert.equal(writer.kind, "subtask");
    if (writer.kind !== "subtask") throw new Error("Expected a subtask");
    assert.match(writer.context.dependencyContext, /Uploads retry temporary failures/);
    assert.equal(writer.objective, "Write a release note using the research");
    assert.ok(writer.signal instanceof AbortSignal);
    const integration = execute.mock.calls[2]!.arguments[1];
    if (integration.kind !== "integration") throw new Error("Expected integration");
    assert.deepEqual(integration.integration.parts.map((part) => part.artifact), [
      "Uploads retry temporary failures.", "Release note: upload retries are available.",
    ]);
    for (const { arguments: [memberId, input] } of execute.mock.calls) {
      const key = JSON.stringify([memberId, input.subtaskId, input.attempt]);
      assert.ok(Object.hasOwn(result.memberResults, key));
      assert.equal(result.memberResults[key]!.status, "completed");
    }
  });

test("loadTeam scopes the snapshot to its host project and returns independent copies", async () => {
  const { options } = fixture();
  const first = await options.loadTeam("release-team", {});
  const second = await options.loadTeam("release-team", {});
  assert.deepEqual(first, second);
  assert.notEqual(first, second);
  assert.equal(await options.loadTeam("missing-team", {}), undefined);
  const other = fixture("another-project");
  await assert.rejects(runNamedTeam("release-team", task, other.options), /team was not found/);
});

test("host hooks ignore inherited signals and reject inherited member fields", async () => {
  const { options } = fixture();
  const controller = new AbortController();
  controller.abort(new Error("inherited signal must not be read"));
  const inheritedSignal: { signal?: AbortSignal } = Object.create({ signal: controller.signal });
  assert.ok(await options.loadTeam("release-team", inheritedSignal));
  const inheritedInput: NamedTeamMemberInput = Object.create({
    signal: controller.signal, kind: "subtask", subtaskId: "research",
  });
  await assert.rejects(options.executeMember("researcher", inheritedInput), /Missing own field/);
});

test("a fixed plan cancels the writer after research without calling the host planner",
  async () => {
    const host = fixture();
    const { result, recorded } = await cancelAfterResearch(host);
    assert.equal(host.planner.calls, 0);
    assert.equal(host.members.calls, 1);
    assert.equal(result.planSubstituted, false);
    assert.equal(result.status, "partial");
    assert.equal(result.output, research);
    assert.deepEqual(Object.values(result.memberResults).map((row) =>
      [row.memberId, row.subtaskId, row.status]), [
      ["researcher", "research", "completed"],
      ["writer", "write", "cancelled"],
    ]);
    assert.ok(result.trace.events.length > 0);
    assert.deepEqual(recorded.map((event) => event.id), result.trace.events.map((event) => event.id));
    assert.ok(recorded.every((event) => event.runId === "docs-release-run"));
  });

test("an early abort rejects instead of promising a partial result", async () => {
  const { options } = fixture();
  const controller = new AbortController();
  controller.abort(new Error("Stopped before loading"));
  await assert.rejects(runNamedTeam("release-team", task, {
    ...options, signal: controller.signal,
  }), /Stopped before loading/);
});

test("out-of-roster planner owners never reach the host executor", async (t) => {
  const { options } = fixture();
  const planner = scriptedModel({ turns: [JSON.stringify({
    ...plan, subtasks: [{ ...plan.subtasks[0], owner: "outside-roster" }],
  })] });
  const execute = t.mock.fn(options.executeMember);
  const { integrator: _lead, ...withoutLead } = options;
  const result = await runNamedTeam("release-team", task, {
    ...withoutLead, executeMember: execute,
    planner: { ...options.planner, decompositionProvider: planner },
  });
  assert.ok(execute.mock.callCount() > 0);
  const roster = new Set(["researcher", "writer", "critic"]);
  assert.ok(execute.mock.calls.every(({ arguments: [id] }) => roster.has(id)));
  assert.ok(Object.values(result.memberResults).every((row) => roster.has(row.memberId)));
});

test("integrator is the lead that joins, and an out-of-roster one rejects", async (t) => {
  const { options } = fixture();
  const execute = t.mock.fn(options.executeMember);
  const result = await runNamedTeam("release-team", task, {
    ...options, integrator: "researcher", executeMember: execute,
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(execute.mock.calls.filter(({ arguments: [, input] }) => input.kind === "integration")
    .map(({ arguments: [id] }) => id), ["researcher"]);
  await assert.rejects(runNamedTeam("release-team", task, {
    ...options, integrator: "outside-roster",
  }), /integrator must be a roster member/);
});

test("non-empty output does not upgrade partial or failed runs to completed", async () => {
  const { options } = fixture();
  const partial = await runNamedTeam("release-team", task, {
    ...options, limits: { ...options.limits, maxSubtaskRuns: 1 },
  });
  assert.equal(partial.status, "partial");
  assert.ok(partial.output.length > 0);
  const failed = await runNamedTeam("release-team", task, {
    ...fixture().options, executeMember: async (_id, input) => input.kind === "integration"
      ? "No completed members" : { output: "Incomplete research", status: "failed" },
  });
  assert.equal(failed.status, "failed");
  assert.ok(failed.output.length > 0);
  assert.ok(Object.values(failed.memberResults).some((row) =>
    row.status === "failed" && row.output === "Incomplete research"));
});

test("truncated writing and declined integration keep their text as failed attempts", async () => {
  const truncated = "Release note: uploads now";
  const declined = "I cannot provide that summary.";
  const planner = scriptedModel({ turns: [JSON.stringify(plan)] });
  const truncatedTurn = { content: truncated, raw: { finishReason: "length" } };
  const members = scriptedModel({ turns: [
    research,
    truncatedTurn,
    truncatedTurn,
    truncatedTurn,
    { content: declined, decline: { kind: "classifier_refusal", providerReason: "refusal" } },
    { content: declined, decline: { kind: "classifier_refusal", providerReason: "refusal" } },
  ] });
  const { options } = createExample({ planner, members });
  const result = await runNamedTeam("release-team", task, options);
  assert.equal(result.status, "partial");
  assert.deepEqual(Object.values(result.memberResults).map((row) =>
    [row.memberId, row.subtaskId, row.status, row.output]), [
    ["researcher", "research", "completed", research],
    // The three parts of the cut answer are kept as one whole answer.
    ["writer", "write", "failed", truncated.repeat(3)],
    ["critic", "$integration", "failed", declined],
    ["researcher", "$integration", "failed", declined],
  ]);
  assert.ok(result.output.startsWith(`Researcher:\n${research}`));
  assert.match(result.output, /Partly done: 1 of 2 parts is finished\./);
  assert.match(result.output, /Writer, ".*": it said that its part is not complete/);
  assert.match(result.output, /Critic could not put the parts together/);
});

test("a failed writer leaves research available to the unchanged integration runner", async (t) => {
  const planner = scriptedModel({ turns: [JSON.stringify(plan)] });
  const members = scriptedModel({ turns: [
    research, `Release summary: ${research} Writing is unfinished.`,
  ] });
  const { options } = createExample({ planner, members });
  const execute = t.mock.fn(options.executeMember);
  const { result, requests } = await withReplay({ exchanges: [] }, () =>
    runNamedTeam("release-team", task, {
      ...options,
      executeMember: async (id, input) => {
        if (id === "writer") throw new Error("Writer unavailable");
        return execute(id, input);
      },
    }));
  assert.deepEqual(requests, []);
  assert.equal(result.status, "partial");
  assert.ok(result.output.startsWith(`Release summary: ${research} Writing is unfinished.`));
  assert.match(result.output, /Writer, ".*": it stopped with an error: Writer unavailable\./);
  const rows = Object.values(result.memberResults);
  assert.equal(rows.find((row) => row.memberId === "researcher")?.output, research);
  assert.deepEqual(rows.filter((row) => row.status === "error").map((row) => row.memberId),
    ["writer"]);
  assert.equal(rows.find((row) => row.kind === "integration")?.status, "completed");
  const integration = execute.mock.calls.find(({ arguments: [, input] }) =>
    input.kind === "integration")!.arguments[1];
  if (integration.kind !== "integration") throw new Error("Expected integration");
  assert.ok(integration.integration.parts.some((part) => !Object.hasOwn(part, "artifact")));
  assert.equal(members.calls, 2);
  assert.ok(JSON.stringify(members.requests[1]!.messages).includes(research));
  assert.ok(JSON.stringify(members.requests[1]!.messages).includes("write"));
});
}
