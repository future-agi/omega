// Known issues, "Multi-agent": each test asserts what the code does today. Its name says what a user
// should expect instead, then what happens today.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import {
  CommandSubagentRunner,
  InMemoryTraceSink,
  InMemoryVerifiedTreeMemory,
  LocalSandbox,
  OMEGA_HANDOFF_TOOL_NAME,
  SubagentSupervisor,
  agent,
  createMockDecompositionProvider,
  createOmega,
  createShellSubagentProfile,
  createSubagentSpawnTool,
  defineWorkflow,
  evaluateWorkflowJudge,
  inputStep,
  outputStep,
  recordInteractionTraceToTraceSink,
  runSociety,
  runVerifiedTaskTree,
  teamProtocol,
  tool,
  toolStep,
  workflowCommunicationOptimizationJudges,
  type ModelProvider,
  type ModelRequest,
  type SocietyRunResult,
  type SocietyRuntimeOptions
} from "@omega/core";
import { InMemoryMemoryStore } from "@omega/memory";

const REPO = resolve(import.meta.dirname, "../../../..");
const CLI = join(REPO, "packages/cli/dist/index.js");

function tempDir(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-known-issues-multi-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A two-member crew and a plan of independent lanes. Members are a function: no model runs.
const CANDIDATES = [
  { id: "ana", name: "Ana", capabilities: "gathers facts from primary sources" },
  { id: "cy", name: "Cy", capabilities: "checks claims for errors and gaps" }
];
const ROLES = [
  { name: "researcher", description: "gathers facts from primary sources", required: true },
  { name: "reviewer", description: "checks claims for errors and gaps", required: true }
];
const lanes = (...ids: string[]) => ids.map((id) => ({
  id,
  objective: `List the ${id} of each plan`,
  role: "explore",
  dependsOn: [],
  successCriterion: `every plan has its ${id}`
}));
function crew(options: Partial<SocietyRuntimeOptions> = {}): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    decompositionProvider: createMockDecompositionProvider(lanes("pricing", "limits", "regions")),
    workerExecutor: async ({ assignee, subtaskId }) => `${assignee} listed ${subtaskId}`,
    maxPeerRounds: 0,
    ...options
  };
}
const runs = (result: SocietyRunResult) =>
  (result.subtaskExecution ?? []).map((run) => `${run.subtaskId}:${run.assignee}:${run.state}`);
const GOAL = "Compare the vendors' plans";

test("a routed handoff stores the customer's words in the next agent's memory, and the next agent recalls the first agent's session records (fixed: recall used to be bound to each agent's own id)", async () => {
  const model: ModelProvider = {
    id: "desk-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      if (request.agent.id === "billing") return { content: "I have refunded the second charge." };
      return {
        content: "Passing you to billing.",
        toolCalls: [{ id: "h1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "billing", reason: "double charge" } }]
      };
    }
  };
  const triage = agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id, handoffs: ["billing"], memory: "session" });
  const billing = agent({ id: "billing", name: "Billing", instructions: "Fix billing.", model: model.id, memory: "session" });
  const store = new InMemoryMemoryStore();
  const app = createOmega({ providers: [model], agents: [triage, billing], memory: store });

  const identity = { sessionId: "chat-9", userId: "alice" };
  await app.run("triage", "My card ending 4242 was charged twice.", { ...identity, maxHandoffs: 1 });
  const stored = (await store.list()).map((record) => `${record.agentId}: ${record.content}`);
  assert.ok(stored.includes("triage: My card ending 4242 was charged twice."));
  assert.ok(stored.includes("billing: Continue this task. Handoff context: double charge\n\nOriginal request: My card ending 4242 was charged twice."));

  // A plain follow-up to billing sees billing's own turns only; the routed hop itself is what carries the chain.
  const followUp = await app.run("billing", "Was my card ending 4242 charged twice?", identity);
  const followUpFrom = new Set((followUp.memoriesRecalled ?? []).map((record) => record.agentId));
  assert.ok(followUpFrom.has("billing"), "billing recalls its own records");

  // Routing again in the same session: the target recalls what triage stored on the first pass.
  const rerouted = await app.run("triage", "Please check the charge on my card ending 4242.", { ...identity, sessionId: "chat-9", maxHandoffs: 1 });
  const hop = rerouted.metadata?.handoffChain;
  assert.deepEqual(hop, ["triage", "billing"]);
  const handedOffRecall = new Set((rerouted.memoriesRecalled ?? []).map((record) => `${record.agentId}`));
  assert.ok(handedOffRecall.has("triage"), "billing, reached by a handoff, recalls the records triage wrote in this session");
});

test("assignmentPolicy debate fans each subtask out and runs critique rounds (fixed: it used to assign like direct, and debateFanOut and debateRounds were not read)", async () => {
  const counted = () => {
    const calls: string[] = [];
    const workerExecutor: SocietyRuntimeOptions["workerExecutor"] = async ({ assignee, subtaskId, context }) => {
      calls.push(`${subtaskId}:${assignee}:${context.debate?.round ?? "-"}`);
      return `${assignee} listed ${subtaskId}`;
    };
    return { calls, workerExecutor };
  };
  const plain = counted();
  const direct = await runSociety(GOAL, CANDIDATES, {}, crew({ workerExecutor: plain.workerExecutor }));
  assert.equal(plain.calls.length, 3, "direct: one call per lane");
  assert.equal(direct.debates, undefined);

  const debated = counted();
  const debate = await runSociety(GOAL, CANDIDATES, {}, crew({
    workerExecutor: debated.workerExecutor, assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 2
  }));
  // The owner of each lane is unchanged; both members (the fan-out of 3 is capped at 2) answer it in 2 rounds.
  assert.deepEqual(runs(debate), runs(direct));
  assert.equal(debated.calls.length, 3 * 2 * 2);
  assert.deepEqual(debated.calls.slice(0, 4), ["pricing:ana:1", "pricing:cy:1", "pricing:ana:2", "pricing:cy:2"]);
  assert.deepEqual(debate.debates?.map((record) => `${record.subtaskId}:${record.debaters.join("+")}:${record.rounds.length}`),
    ["pricing:ana+cy:2", "limits:ana+cy:2", "regions:ana+cy:2"]);
  // The two answers differ, so neither has a majority: the owner's answer is kept as the fallback.
  assert.deepEqual(debate.debates?.map((record) => `${record.winner.memberId}:${record.winner.votes}:${record.decidedBy}`),
    ["ana:1:owner-fallback", "ana:1:owner-fallback", "ana:1:owner-fallback"]);
});

test("a society's receipts are ready on a completed run; a member that ran no lane abstains rather than reading absent", async () => {
  // All three lanes are research: Cy, the reviewer, runs none and is recorded as abstaining.
  const idleReviewer = await runSociety(GOAL, CANDIDATES, {}, crew());
  assert.equal(idleReviewer.status, "completed");
  assert.equal(idleReviewer.orchestrationReceipt.status, "ready");
  assert.deepEqual([idleReviewer.societyReceiptBundle.readyCount, idleReviewer.societyReceiptBundle.blockedCount], [1, 0]);
  const issues = idleReviewer.societyReceiptBundle.receipts[0]?.issues.map((issue) => issue.code) ?? [];
  assert.ok(!issues.includes("required_member_absent") && !issues.includes("quorum_not_met"), "cy ran no lane but was seated");
  const abstained = idleReviewer.trace.events.flatMap((event) => event.deliberation?.stance === "abstain" ? [event.deliberation.from.id] : []);
  assert.deepEqual(abstained, ["cy"]);

  // A review lane gives Cy work: both members ran a lane, so both receipts are ready.
  const bothWorked = await runSociety(GOAL, CANDIDATES, {}, crew({
    decompositionProvider: createMockDecompositionProvider([
      ...lanes("pricing"),
      { id: "check", objective: "Check the pricing list", role: "review", dependsOn: ["pricing"], successCriterion: "every price is checked" }
    ])
  }));
  assert.equal(bothWorked.status, "completed");
  assert.deepEqual(runs(bothWorked), ["pricing:ana:done", "check:cy:done"]);
  assert.equal(bothWorked.orchestrationReceipt.status, "ready");
  assert.deepEqual([bothWorked.societyReceiptBundle.readyCount, bothWorked.societyReceiptBundle.blockedCount], [1, 0]);
});

test("a supervised subagent honours the runner's default timeout and the caller's signal (fixed: the supervisor used to apply 120 s and its own signal)", async (t) => {
  const dir = tempDir(t);
  const supervisor = new SubagentSupervisor({ runner: new CommandSubagentRunner({ defaultTimeoutMs: 50 }) });
  t.after(() => supervisor.dispose());
  const profile = createShellSubagentProfile({ command: "sh", args: ["-c", "sleep 0.3; echo done"] });
  const timed = await supervisor.start({ task: "Wait, then report.", profile, sandbox: new LocalSandbox(dir) });
  assert.equal(timed.budget?.maxDurationMs, 50, "the runner's 50 ms");
  assert.equal((await supervisor.wait(timed.id)).status, "timed_out");

  const aborted = await supervisor.start({
    task: "Wait, then report.",
    profile,
    sandbox: new LocalSandbox(dir),
    timeoutMs: 10_000,
    signal: AbortSignal.abort() // already aborted
  });
  const finished = await supervisor.wait(aborted.id);
  assert.equal(finished.status, "cancelled", "the aborted signal stopped it");
  assert.doesNotMatch(finished.result?.stdout ?? "", /done/);
});

test("a profile's description and metadata reach the model and the record (fixed: neither used to be read)", async (t) => {
  const dir = tempDir(t);
  const profile = createShellSubagentProfile({
    id: "reviewer",
    command: "sh",
    args: ["-c", "cat"],
    description: "Reviews a diff for security problems.",
    metadata: { team: "appsec" }
  });
  const spawn = createSubagentSpawnTool({ profiles: [profile] });
  const shown = JSON.stringify({ description: spawn.description, inputSchema: spawn.inputSchema });
  assert.ok(shown.includes("reviewer") && shown.includes("security problems"), "the model is told the profile exists");

  const supervisor = new SubagentSupervisor();
  t.after(() => supervisor.dispose());
  const started = await supervisor.start({ task: "Review the diff.", profile, sandbox: new LocalSandbox(dir) });
  const finished = await supervisor.wait(started.id);
  assert.equal(finished.profileDescription, "Reviews a diff for security problems.");
  assert.deepEqual(finished.profileMetadata, { team: "appsec" });
});

test("the spawn tool's previewChars applies, with a runner you pass too (fixed: it used to be ignored then)", async (t) => {
  const dir = tempDir(t);
  const profile = createShellSubagentProfile({ id: "echoer", command: "sh", args: ["-c", "cat"] });
  const run = async (options: Parameters<typeof createSubagentSpawnTool>[0]) => {
    const spawn = createSubagentSpawnTool({ profiles: [profile], approval: { mode: "never" }, ...options });
    const result = await spawn.execute(
      { profileId: "echoer", task: "x".repeat(400) },
      { sandbox: new LocalSandbox(dir), agent: { id: "lead" }, traceId: "trace-1", runId: "run-1", sessionId: "s-1" } as
        unknown as Parameters<typeof spawn.execute>[1]
    ) as { evidence: { stdoutPreview: string } };
    return result.evidence.stdoutPreview.length;
  };
  assert.ok(await run({ previewChars: 20 }) < 40, "without a runner, previewChars shortens the preview");
  assert.ok(await run({ previewChars: 20, runner: new CommandSubagentRunner() }) < 40, "with a runner, it does too");
});

test("a recalled verified result is checked again (fixed: it used to be returned as verified without a solve or a check)", async () => {
  const memory = new InMemoryVerifiedTreeMemory();
  let checks = 0;
  const total = async (basket: number[]) => {
    const expected = basket.reduce((sum, value) => sum + value, 0);
    const result = await runVerifiedTaskTree("Total the basket", {
      memory,
      solve: async () => ({ output: expected }),
      certify: async (node) => {
        checks += 1;
        return { verdict: node.output === expected ? "pass" : "fail", evidence: `recomputed ${expected}`, certificateKind: "execute" };
      },
      decompose: async () => ({ subgoals: [] })
    });
    return { total: result.root.output, recalled: result.root.recalled === true };
  };
  assert.deepEqual(await total([2, 3]), { total: 5, recalled: false });
  assert.equal(checks, 1);
  assert.deepEqual(await total([4, 4]), { total: 8, recalled: false }, "the old total failed the check, so the basket was solved");
  assert.equal(checks, 3, "the recalled total was checked, then the solved one");
});

// Fixed (formerly "Society judges fail on runs with no society, even with a minimum of 0"): kept as a
// regression pin until the integrator removes the known-issues entry.
test("a society run inside a workflow satisfies the team-protocol society checks; a minimum of 0 passes a run with no society", async () => {
  const trace = new InMemoryTraceSink();
  const app = createOmega({ trace });
  let society: SocietyRunResult | undefined;
  let recordSociety = false;
  const convene = tool({
    name: "convene",
    description: "Run the research society.",
    inputSchema: { goal: "string" },
    execute: async ({ goal }: { goal: string }, context) => {
      society = await runSociety(goal, CANDIDATES, { societyId: "research" }, { ...crew(),
        ...(recordSociety ? { recordTo: { sink: trace, traceId: context.traceId, runId: context.runId } } : {}) });
      return { status: society.status };
    }
  });
  const flow = defineWorkflow({
    name: "Research with a society",
    steps: [inputStep(), toolStep("convene", convene, { arguments: { goal: "{{input.goal}}" } }), outputStep()]
  });
  const score = (output: Awaited<ReturnType<typeof app.runWorkflow>>, minSocieties: number) => evaluateWorkflowJudge(
    workflowCommunicationOptimizationJudges(teamProtocol({ id: "research", minSocieties }))
      .find((spec) => spec.kind === "workflow.agent.society_membership")!,
    flow.workflow,
    output,
    trace.events.filter((event) => event.traceId === output.traceId)
  ).score;

  const plain = await app.runWorkflow(flow, { goal: GOAL });
  assert.equal(society?.trace.events.some((event) => event.kind === "agent.society.formed"), true);
  assert.equal(score(plain, 1), 0, "without recordTo the workflow's trace holds no society record");
  assert.equal(score(plain, 0), 1, "a minimum of 0 passes a run with no society");

  // runSociety's recordTo copies its records into the run's trace.
  recordSociety = true;
  const recorded = await app.runWorkflow(flow, { goal: GOAL });
  assert.equal(score(recorded, 1), 1);
  // The manual copy still works too.
  assert.equal((await recordInteractionTraceToTraceSink(society!.trace, undefined, { traceId: recorded.traceId })).length > 0, true);
});

test("outside a git work tree, patch capture with --patch-base works by snapshot diff, and without it still refuses", (t) => {
  const dir = tempDir(t);
  const env = { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, ".gitconfig"), OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1" };
  const base = ["delegated-work", "run", "--command", "sh", "--arg", "-c", "--arg", "echo edited > edited.txt", "--task", "Edit the file.",
    "--cwd", dir, "--capture-patch", "--subagent-session-store", join(dir, "s.json")];
  const withBase = spawnSync(process.execPath, [CLI, ...base, "--store", join(dir, "dw.json"), "--patch-base", "start-of-run"], { cwd: dir, encoding: "utf8", env, timeout: 60_000 });
  assert.equal(withBase.status, 0, withBase.stderr);
  assert.doesNotMatch(withBase.stderr, /Not a git work tree/);
  const stored = readFileSync(join(dir, "dw.json"), "utf8");
  assert.match(stored, /file-snapshot/);
  assert.match(stored, /snapshot:start-of-run/);
  assert.match(stored, /edited\.txt/);
  const without = spawnSync(process.execPath, [CLI, ...base, "--store", join(dir, "other.json")], { cwd: dir, encoding: "utf8", env, timeout: 60_000 });
  assert.equal(without.status, 1);
  assert.match(without.stderr, /Not a git work tree: .*\. Patch capture needs a git repository; run inside a repo or omit --capture-patch\./);
});

