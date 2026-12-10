// Keyless test for cookbook 37. Run: node --test examples/cookbook/37-parallel-research-fanout/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "node:test";
import { agent, createOmega } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import {
  ADVOCATE_INSTRUCTIONS,
  QUESTION,
  SCRIPTED_ANSWERS,
  SKEPTIC_INSTRUCTIONS,
  compileBrief,
  createModel,
  createResearchWorkflow,
  lookupFacts,
  resumeFailedResearch,
  runResearch
} from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const EXPECTED_FACTS = [
  "SQLite allows one write transaction at a time per database file.",
  "In WAL mode, SQLite readers keep reading while a writer commits.",
  "Redis holds its dataset in memory and persists it with snapshots or an append-only file."
];

// Tests below wrap the tool bodies (spies, failures); put the originals back after each one.
const originalLookup = lookupFacts.execute;
const originalBrief = compileBrief.execute;
afterEach(() => {
  lookupFacts.execute = originalLookup;
  compileBrief.execute = originalBrief;
});

const withoutCallId = ({ callId, ...args }) => args;

test("the three branches start in one superstep, and the join runs only after all of them", async () => {
  const model = createModel();
  const { run, supersteps } = await runResearch({ model });

  assert.equal(run.status, "succeeded");
  assert.deepEqual(supersteps, [["input"], ["advocate", "skeptic", "facts"], ["brief"], ["final"]]);
  const superstepOf = Object.fromEntries(run.steps.map((step) => [step.nodeId, step.superstep]));
  assert.deepEqual(superstepOf, { input: 0, advocate: 1, skeptic: 1, facts: 1, brief: 2, final: 3 });

  // One model call per researcher, each shown its own instructions and the question.
  assert.equal(model.calls, 2);
  const shown = model.requests.map((request) => request.messages.map((message) => [message.role, message.content]));
  const bySystemPrompt = (a, b) => a[0][1].localeCompare(b[0][1]);
  assert.deepEqual(
    shown.sort(bySystemPrompt),
    [
      [["system", ADVOCATE_INSTRUCTIONS], ["user", QUESTION]],
      [["system", SKEPTIC_INSTRUCTIONS], ["user", QUESTION]]
    ].sort(bySystemPrompt)
  );

  assert.deepEqual(run.output, {
    for: SCRIPTED_ANSWERS[ADVOCATE_INSTRUCTIONS],
    against: SCRIPTED_ANSWERS[SKEPTIC_INSTRUCTIONS],
    facts: EXPECTED_FACTS
  });
});

test("tools: [] and no tools key offer the two researchers no tools; tools: \"all\" offers every tool the workflow registered", async () => {
  const offered = (model) => model.requests.map((request) => (request.tools ?? []).map((item) => item.name).sort());
  const model = createModel();
  const { run } = await runResearch({ model });
  assert.equal(run.status, "succeeded");
  assert.deepEqual(offered(model), [[], []]);

  // With two agents in the run, an agent step with no tools key is offered none, as with tools: [].
  const unlisted = createModel();
  const plain = (id, instructions) => agent({ id, name: id, instructions, model: unlisted.id });
  const plainFlow = createResearchWorkflow({ advocate: plain("advocate", ADVOCATE_INSTRUCTIONS), skeptic: plain("skeptic", SKEPTIC_INSTRUCTIONS) });
  const plainRun = await createOmega({ providers: [unlisted], maxTurns: 1 }).runWorkflow(plainFlow, QUESTION);
  assert.equal(plainRun.status, "succeeded");
  assert.deepEqual(offered(unlisted), [[], []]);

  // The opt-in the Limits section warns about: tools: "all" offers every registered tool, here the
  // two that app.runWorkflow registered for the tool steps.
  const open = createModel();
  const researcher = (id, instructions) => agent({ id, name: id, instructions, model: open.id, tools: "all" });
  const flow = createResearchWorkflow({ advocate: researcher("advocate", ADVOCATE_INSTRUCTIONS), skeptic: researcher("skeptic", SKEPTIC_INSTRUCTIONS) });
  const openRun = await createOmega({ providers: [open], maxTurns: 1 }).runWorkflow(flow, QUESTION);
  assert.equal(openRun.status, "succeeded");
  assert.deepEqual(offered(open), [["compile_brief", "lookup_facts"], ["compile_brief", "lookup_facts"]]);
});

test("maxTurns: 1 holds a researcher that keeps asking for a tool it was not offered to three calls, six for the run (the live budget)", async () => {
  let lookups = 0;
  lookupFacts.execute = (input, context) => {
    lookups += 1;
    return originalLookup(input, context);
  };
  let id = 0;
  const askForLookup = () => ({ content: "", toolCalls: [{ id: `call_${++id}`, name: "lookup_facts", arguments: { question: QUESTION } }] });
  const model = scriptedModel({ id: "always-tool", turns: Array.from({ length: 20 }, () => askForLookup) });
  const { run } = await runResearch({ model });

  // Per researcher: the tool turn, the final-answer turn, and the one retry the runtime allows when that turn asks for a tool.
  assert.equal(model.calls, 6);
  assert.equal(run.status, "failed");
  assert.match(run.output.error, /called a tool during the required final-response turn 2/);
  assert.deepEqual(run.steps.filter((step) => step.status === "failed").map((step) => step.nodeId).sort(), ["advocate", "skeptic"]);
  assert.ok(model.requests.every((request) => (request.tools ?? []).length === 0), "no request offered a tool");

  // Neither researcher's call ran the tool: the strict allowlist refused it on the tool turn, and the
  // answer turn refused the next one. The lookup ran once, for the facts step.
  assert.equal(lookups, 1);
  for (const researcher of ["advocate", "skeptic"]) {
    const last = model.requests.filter((request) => request.agent.id === researcher).at(-1);
    const refusals = last.messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
    assert.deepEqual(refusals, [
      {
        error: "runtime tool allowlist denied",
        reason: `tool 'lookup_facts' is not permitted for agent '${researcher}' (not in its runtime tool allowlist).`
      },
      { ok: false, error: "Tool call skipped: final-response turns do not execute tools. Return the final answer now." }
    ]);
  }
});

test("the join gets { inputs: [...] } in edge order: two agent run outputs, then the tool result", async () => {
  const lookupCalls = [];
  const briefCalls = [];
  lookupFacts.execute = (input, context) => {
    lookupCalls.push(withoutCallId(input));
    return originalLookup(input, context);
  };
  compileBrief.execute = (input, context) => {
    briefCalls.push(withoutCallId(input));
    return originalBrief(input, context);
  };
  const { run } = await runResearch();

  // The lookup's `arguments` template put the workflow input in `question`.
  assert.deepEqual(lookupCalls, [{ question: QUESTION }]);

  // The join step's recorded input and what the tool body received hold the same values. The tool body gets a
  // detached snapshot whose objects have no prototype, so compare plain JSON copies.
  const briefStep = run.steps.find((step) => step.nodeId === "brief");
  assert.equal(briefCalls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(briefCalls[0])), JSON.parse(JSON.stringify(briefStep.input)));
  const { inputs } = briefStep.input;
  assert.deepEqual(inputs.map((branch) => branch.agentId ?? branch.name), ["advocate", "skeptic", "lookup_facts"]);
  assert.equal(inputs[0].content, SCRIPTED_ANSWERS[ADVOCATE_INSTRUCTIONS]);
  assert.equal(inputs[1].content, SCRIPTED_ANSWERS[SKEPTIC_INSTRUCTIONS]);
  assert.deepEqual(inputs[2].content, { facts: EXPECTED_FACTS });
  assert.equal(inputs[2].ok, true);
});

test("the branches overlap in time: each researcher waits until the lookup has started", async () => {
  // If the runner ran the branches one after another, the first researcher would wait for a lookup
  // that only starts after it, and the run would fail on the timeout below.
  let lookupStarted;
  const started = new Promise((resolve) => {
    lookupStarted = resolve;
  });
  lookupFacts.execute = (input, context) => {
    lookupStarted();
    return originalLookup(input, context);
  };
  const waitForLookup = async (request) => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("the lookup never started while a researcher was running")), 5000);
    });
    try {
      await Promise.race([started, timeout]);
    } finally {
      clearTimeout(timer);
    }
    const system = request.messages[0].content;
    return { content: SCRIPTED_ANSWERS[system] };
  };
  const model = scriptedModel({ id: "scripted-overlap", turns: [waitForLookup, waitForLookup] });
  const { run } = await runResearch({ model });

  assert.equal(run.status, "succeeded", JSON.stringify(run.output));
  assert.equal(model.calls, 2);
});

test("a branch that fails its retry fails the run; resuming re-runs only that branch, not the agents", async () => {
  let lookupAttempts = 0;
  lookupFacts.execute = () => {
    lookupAttempts += 1;
    throw new Error("fact service unavailable");
  };
  const events = [];
  const model = createModel(); // two scripted turns: a second call to either researcher would throw
  const first = await runResearch({ model, onEvent: (event) => events.push(event) });
  const failed = first.run;

  assert.equal(failed.status, "failed");
  assert.match(failed.output.error, /fact service unavailable/);
  // retry: { maxAttempts: 2 } ran the lookup twice and announced the retry once.
  assert.equal(lookupAttempts, 2);
  const factsStep = failed.steps.find((step) => step.nodeId === "facts");
  assert.equal(factsStep.status, "failed");
  assert.equal(factsStep.attempts, 2);
  assert.deepEqual(events.filter((event) => event.kind === "workflow.step.retrying").map((event) => event.nodeId), ["facts"]);

  // The sibling branches finished anyway, and the failed checkpoint keeps their outputs.
  assert.deepEqual(failed.steps.filter((step) => step.superstep === 1).map((step) => [step.nodeId, step.status]), [
    ["advocate", "succeeded"],
    ["skeptic", "succeeded"],
    ["facts", "failed"]
  ]);
  const checkpoint = failed.checkpoints.at(-1);
  assert.equal(checkpoint.phase, "failed");
  assert.deepEqual([...checkpoint.completedNodeIds].sort(), ["advocate", "input", "skeptic"]);
  assert.equal(checkpoint.state.nodes.advocate.content, SCRIPTED_ANSWERS[ADVOCATE_INSTRUCTIONS]);
  assert.equal(model.calls, 2);

  // The fact service is back. Resume: the lookup runs once, then the join and the output.
  lookupFacts.execute = originalLookup;
  const resumed = await resumeFailedResearch({ ...first, failed });

  assert.equal(resumed.status, "succeeded", JSON.stringify(resumed.output));
  assert.equal(model.calls, 2); // the researchers were not called again
  assert.deepEqual(
    resumed.steps.filter((step) => step.superstep >= 2).map((step) => [step.nodeId, step.superstep, step.status]),
    [["facts", 2, "succeeded"], ["brief", 3, "succeeded"], ["final", 4, "succeeded"]]
  );
  assert.deepEqual(resumed.output, {
    for: SCRIPTED_ANSWERS[ADVOCATE_INSTRUCTIONS],
    against: SCRIPTED_ANSWERS[SKEPTIC_INSTRUCTIONS],
    facts: EXPECTED_FACTS
  });
});

test("node examples/cookbook/37-parallel-research-fanout/index.mjs prints the supersteps and the brief", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^superstep 1: advocate, skeptic, facts$/m);
  assert.match(run.stdout, /^superstep 2: brief$/m);
  assert.match(run.stdout, /^status: succeeded$/m);
  assert.match(run.stdout, /^for: For: SQLite removes a server to run/m);
  assert.match(run.stdout, /^against: Against: SQLite takes one writer at a time/m);
  assert.equal(run.stdout.match(/^fact: /gm)?.length, 3);
});
