// Deterministic writer/critic loop with human feedback on every pass. No live providers or network.
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import type { JsonObject } from "./types.js";
import {
  AgentWorkflowRunner, validateAgentWorkflow, type AgentWorkflow, type AgentWorkflowCheckpoint,
  type AgentWorkflowNode, type AgentWorkflowRunInput, type AgentWorkflowRunOutput
} from "./workflow.js";
import { APPROVED, BRIEF, loopModels, reviewerAgent, revisionLoop, writerAgent } from "./workflow-loops.fixture.js";

function humanLoop(resumeKey?: string, expiry: JsonObject = {}): AgentWorkflow {
  const base = revisionLoop().workflow;
  return {
    ...base,
    nodes: [
      ...base.nodes.map((node) => node.id === "draft"
        ? { ...node, config: { ...node.config, input: { brief: "{{input}}", feedback: "{{nodes.review.content}}", human: "{{nodes.feedback.value}}" } } }
        : node.id === "review"
          ? { ...node, config: { ...node.config, input: { draft: "{{nodes.draft.content}}", human: "{{nodes.feedback.value}}" } } }
          : node),
      { id: "feedback", kind: "wait", config: { ...(resumeKey === undefined ? {} : { resumeKey }), ...expiry } }
    ],
    edges: [
      ...base.edges.filter((edge) => !(edge.source === "draft" && edge.target === "review")),
      { id: "draft-feedback", source: "draft", target: "feedback" },
      { id: "feedback-review", source: "feedback", target: "review" }
    ]
  };
}

function sampleRunner() {
  const models = loopModels({ approveAt: 2 });
  const runtime = new OmegaRuntime({
    autoTracing: false,
    providers: new ProviderRegistry().register(models.writer).register(models.reviewer)
  });
  return { ...models, runner: new AgentWorkflowRunner({ runtime, agents: [writerAgent.spec, reviewerAgent.spec] }) };
}

const input = (workflowResumes: JsonObject = {}): AgentWorkflowRunInput => ({ input: BRIEF, metadata: { workflowResumes } });
const checkpoint = (run: AgentWorkflowRunOutput) => JSON.parse(JSON.stringify(run.checkpoints.at(-1)!)) as AgentWorkflowCheckpoint;
const errors = (workflow: AgentWorkflow) => validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error").map((issue) => issue.message);
const wait = (run: AgentWorkflowRunOutput) => run.steps.at(-1)!.waiting;
const succeededFeedback = (run: AgentWorkflowRunOutput) => run.steps.filter((step) => step.nodeId === "feedback" && step.status === "succeeded");

// Like the existing fresh-process fixtures: tsx in a separate OS process, serialized checkpoint only,
// isolated HOME/XDG, no tracing exporters, and deterministic models recreated in the new process.
const driver = `
import { readFile } from "node:fs/promises";
import { ProviderRegistry } from ${JSON.stringify(new URL("./models.ts", import.meta.url).href)};
import { OmegaRuntime } from ${JSON.stringify(new URL("./runtime.ts", import.meta.url).href)};
import { AgentWorkflowRunner } from ${JSON.stringify(new URL("./workflow.ts", import.meta.url).href)};
import { loopModels, writerAgent, reviewerAgent } from ${JSON.stringify(new URL("./workflow-loops.fixture.ts", import.meta.url).href)};
const payload = JSON.parse(await readFile(process.argv[1], "utf8"));
const { writer, reviewer } = loopModels({ approveAt: 2 });
const runtime = new OmegaRuntime({ autoTracing: false, providers: new ProviderRegistry().register(writer).register(reviewer) });
const run = await new AgentWorkflowRunner({ runtime, agents: [writerAgent.spec, reviewerAgent.spec] }).resume(payload.workflow, payload.input, { checkpoint: payload.checkpoint });
process.stdout.write(JSON.stringify({ pid: process.pid, run, writerCalls: writer.calls, reviewerCalls: reviewer.calls }) + "\\n");
`;

async function freshResume(dir: string, workflow: AgentWorkflow, saved: AgentWorkflowCheckpoint, workflowResumes: JsonObject) {
  const payload = path.join(dir, "checkpoint.json");
  await writeFile(payload, JSON.stringify({ workflow, checkpoint: saved, input: input(workflowResumes) }));
  const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(OTEL_|OMEGA_TRACE|FI_)/.test(name)));
  const child = spawn(process.execPath, ["--import", tsxLoader, "--input-type=module", "--eval", driver, payload], {
    cwd: dir,
    env: {
      ...env, HOME: path.join(dir, "home"), XDG_CONFIG_HOME: path.join(dir, "xdg-config"), XDG_DATA_HOME: path.join(dir, "xdg-data"),
      XDG_CACHE_HOME: path.join(dir, "xdg-cache"), XDG_STATE_HOME: path.join(dir, "xdg-state"), GIT_CONFIG_GLOBAL: path.join(dir, "gitconfig")
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => { out += String(chunk); });
  child.stderr.on("data", (chunk) => { err += String(chunk); });
  const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    if (code !== 0) throw new Error(`fresh loop wait resume exited ${code}: ${err}`);
    return JSON.parse(out.trim().split("\n").at(-1)!) as {
      pid: number; run: AgentWorkflowRunOutput; writerCalls: number; reviewerCalls: number
    };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

describe("human feedback in a single non-nested workflow loop", () => {
  it.each([
    { field: "resumeKey", configured: "editor-feedback", padded: false },
    { field: "node-id fallback", configured: "editor-feedback", padded: false },
    { field: "resumeKey", configured: undefined, padded: false },
    { field: "node-id fallback", configured: undefined, padded: false },
    { field: "resumeKey", configured: "editor-feedback", padded: true }
  ])("rejects a colliding $field before the loop (resumeKey=$configured, padded=$padded)", async ({ field, configured, padded }) => {
    const base = humanLoop(configured);
    const key = `${configured ?? "feedback"}#pass1`;
    const ordinary: AgentWorkflowNode = {
      id: field === "node-id fallback" ? key : "ordinary-feedback",
      kind: "wait",
      config: { resumeKey: field === "node-id fallback" ? "ordinary-feedback" : padded ? ` ${key} ` : key }
    };
    const workflow: AgentWorkflow = {
      ...base,
      nodes: [...base.nodes, ordinary],
      edges: [
        ...base.edges.map((edge) => edge.source === "brief" ? { ...edge, target: ordinary.id } : edge),
        { id: "ordinary-draft", source: ordinary.id, target: "draft" }
      ]
    };
    const issues = validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error");
    expect(issues).toEqual([expect.objectContaining({
      path: `$.nodes[${base.nodes.length}].${field === "node-id fallback" ? "id" : "config.resumeKey"}`,
      nodeId: ordinary.id,
      message: expect.stringContaining("reserved for loop wait resume keys")
    })]);
    const { runner, writer, reviewer } = sampleRunner();
    await expect(runner.run(workflow, input({ [key]: "Answer only the ordinary wait." }))).rejects.toThrow(/reserved for loop wait resume keys/);
    expect([writer.calls, reviewer.calls]).toEqual([0, 0]);
    // Acyclic workflows do not generate pass keys, so their existing key namespace stays legal.
    expect(errors({ ...workflow, edges: workflow.edges.filter((edge) => edge.loop === undefined) })).toEqual([]);
  });

  it.each([
    { kind: "workflow" as const, nested: false, scope: "child" },
    { kind: "map" as const, nested: false, scope: "child[0]" },
    { kind: "workflow" as const, nested: true, scope: "child/inner" },
    { kind: "map" as const, nested: true, scope: "child[0]/inner" }
  ])("rejects an ordinary wait answer shared with a $kind descendant loop (nested=$nested)", async ({ kind, nested, scope }) => {
    const loop = humanLoop();
    const child: AgentWorkflow = nested ? {
      id: "wrapper", name: "Wrapper",
      nodes: [{ id: "inner", kind: "workflow", config: { workflow: loop as unknown as JsonObject } }], edges: []
    } : loop;
    const key = `${scope}/feedback#pass1`;
    const workflow: AgentWorkflow = {
      id: "parent", name: "Parent",
      nodes: [
        { id: "ordinary", kind: "wait", config: { resumeKey: key } },
        { id: "child", kind, config: { workflow: child as unknown as JsonObject, input: kind === "map" ? [BRIEF] : BRIEF } }
      ],
      edges: [{ id: "ordinary-child", source: "ordinary", target: "child" }]
    };
    expect(errors(child)).toEqual([]);
    expect(validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error")).toEqual([
      expect.objectContaining({ path: "$.nodes[0].config.resumeKey", nodeId: "ordinary", message: expect.stringContaining("reserved for loop wait resume keys") })
    ]);
    const { runner, writer, reviewer } = sampleRunner();
    await expect(runner.run(workflow, input({ [key]: "Answer only the ordinary wait." }))).rejects.toThrow(/reserved for loop wait resume keys/);
    expect([writer.calls, reviewer.calls]).toEqual([0, 0]);
    // The same explicit key remains legal when no descendant generates a matching pass key.
    const distinct: AgentWorkflow = {
      ...workflow,
      nodes: workflow.nodes.map((node) => node.id === "ordinary" ? { ...node, config: { resumeKey: `${scope}/other#pass1` } } : node)
    };
    expect(errors(distinct)).toEqual([]);
  });

  it.each(["workflow", "map"] as const)("rejects a descendant %s wait's node-id fallback shared with a parent loop", (kind) => {
    const scope = kind === "map" ? "child[3]" : "child";
    const base = humanLoop(`${scope}/feedback`);
    const child: AgentWorkflow = {
      id: "ordinary-child", name: "Ordinary child",
      nodes: [{ id: "feedback#pass1", kind: "wait", config: { resumeKey: "separate" } }], edges: []
    };
    const workflow: AgentWorkflow = {
      ...base,
      nodes: [...base.nodes, { id: "child", kind, config: { workflow: child as unknown as JsonObject, input: kind === "map" ? [BRIEF] : BRIEF } }],
      edges: [...base.edges, { id: "publish-child", source: "publish", target: "child" }]
    };
    expect(errors(child)).toEqual([]);
    expect(validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error")).toEqual([
      expect.objectContaining({
        path: `$.nodes[${base.nodes.length}].config.workflow.nodes[0].id`, nodeId: "child",
        message: expect.stringContaining("reserved for loop wait resume keys")
      })
    ]);
  });

  it("rejects shared generated keys across sibling workflow scopes without rejecting distinct scopes", () => {
    const ordinary: AgentWorkflow = {
      id: "ordinary-child", name: "Ordinary child",
      nodes: [{ id: "ask", kind: "wait", config: { resumeKey: "inner/feedback#pass1" } }], edges: []
    };
    const workflow: AgentWorkflow = {
      id: "parent", name: "Parent", edges: [],
      nodes: [
        { id: "child", kind: "workflow", config: { workflow: ordinary as unknown as JsonObject } },
        { id: "child/inner", kind: "workflow", config: { workflow: humanLoop() as unknown as JsonObject } }
      ]
    };
    expect(validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error")).toEqual([
      expect.objectContaining({
        path: "$.nodes[0].config.workflow.nodes[0].config.resumeKey", nodeId: "child",
        message: expect.stringContaining("reserved for loop wait resume keys")
      })
    ]);
    expect(errors({ ...workflow, nodes: workflow.nodes.map((node) => node.id === "child/inner" ? { ...node, id: "other/inner" } : node) })).toEqual([]);
  });

  it("rejects two loop waits with the same effective generated key across scopes", () => {
    const base = humanLoop("child/feedback");
    const workflow: AgentWorkflow = {
      ...base,
      nodes: [...base.nodes, { id: "child", kind: "workflow", config: { workflow: humanLoop() as unknown as JsonObject } }],
      edges: [...base.edges, { id: "publish-child", source: "publish", target: "child" }]
    };
    expect(validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error")).toEqual([
      expect.objectContaining({
        path: `$.nodes[${base.nodes.length}].config.workflow.nodes[${base.nodes.length - 1}].id`, nodeId: "child",
        message: expect.stringContaining("reserved for loop wait resume keys")
      })
    ]);
    const distinct: AgentWorkflow = {
      ...workflow,
      nodes: workflow.nodes.map((node) => node.id === "feedback" ? { ...node, config: { resumeKey: "different/feedback" } } : node)
    };
    expect(errors(distinct)).toEqual([]);
  });

  it.each(["editor-feedback", undefined])("rejects a lowered ceiling below a serialized waiting pass (resumeKey=%s)", async (configured) => {
    const workflow = humanLoop(configured, { expiresAfterMs: 60_000, onExpire: { value: "No feedback" } });
    const key = configured ?? "feedback";
    const { runner } = sampleRunner();
    const first = await runner.run(workflow, input());
    const second = await runner.resume(workflow, input({ [`${key}#pass1`]: "Sharpen the opening." }), { checkpoint: checkpoint(first) });
    expect(second.status).toBe("waiting");
    expect(wait(second)?.resumeKey).toBe(`${key}#pass2`);
    const saved = checkpoint(second);
    expect(saved.state.loops).toMatchObject({ revise: { pass: 2, status: "running" } });
    const lowered: AgentWorkflow = {
      ...workflow,
      edges: workflow.edges.map((edge) => edge.loop === undefined ? edge : { ...edge, loop: { ...edge.loop, maxPasses: 1 } })
    };
    // A fresh runner receives only serialized state and a stale pass-1 answer. Neither the pass nor its expiry may be rebound to pass 1.
    const fresh = sampleRunner();
    await expect(fresh.runner.resume(lowered, input({ [`${key}#pass1`]: "Old answer" }), { checkpoint: saved })).rejects.toThrow(
      'Cannot resume wait "feedback" in loop "revise": checkpointed pass 2 exceeds loop.maxPasses 1. Restore maxPasses to at least 2 before resuming.'
    );
    expect([fresh.writer.calls, fresh.reviewer.calls]).toEqual([0, 0]);
    expect(checkpoint(second)).toEqual(saved);
    const restored = await fresh.runner.resume(workflow, input(), { checkpoint: saved });
    expect(restored.status).toBe("waiting");
    expect(wait(restored)).toMatchObject({ resumeKey: `${key}#pass2`, expiresAt: wait(second)!.expiresAt });
    const answered = await fresh.runner.resume(workflow, input({ [`${key}#pass2`]: "Publish it." }), { checkpoint: checkpoint(restored) });
    expect(answered.status).toBe("succeeded");
    expect(succeededFeedback(answered).at(-1)!.output).toMatchObject({ resumeKey: `${key}#pass2`, resumed: true, value: "Publish it." });
    expect([fresh.writer.calls, fresh.reviewer.calls]).toEqual([0, 1]);
  });

  it.each(["editor-feedback", undefined])("rejects a lowered ceiling after a pass-2 wait times out (resumeKey=%s)", async (configured) => {
    const workflow = humanLoop(configured, { expiresAfterMs: 60_000 });
    const key = configured ?? "feedback";
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2030-01-01T00:00:00.000Z"));
    try {
      const { runner } = sampleRunner();
      const first = await runner.run(workflow, input());
      clock.mockReturnValue(Date.parse("2030-01-01T00:00:30.000Z"));
      const second = await runner.resume(workflow, input({ [`${key}#pass1`]: "Sharpen the opening." }), { checkpoint: checkpoint(first) });
      expect(wait(second)).toMatchObject({ resumeKey: `${key}#pass2`, expiresAt: "2030-01-01T00:01:30.000Z" });
      clock.mockReturnValue(Date.parse("2030-01-01T00:01:31.000Z"));
      const expired = await runner.resume(workflow, input(), { checkpoint: checkpoint(second) });
      expect(expired.status).toBe("failed");
      expect(expired.steps.at(-1)).toMatchObject({ nodeId: "feedback", kind: "wait", status: "failed", loopPasses: [{ pass: 2 }] });
      const saved = checkpoint(expired);
      expect(saved.phase).toBe("failed");
      expect(saved.state.loops).toMatchObject({ revise: { pass: 2 } });
      const lowered: AgentWorkflow = {
        ...workflow,
        edges: workflow.edges.map((edge) => edge.loop === undefined ? edge : { ...edge, loop: { ...edge.loop, maxPasses: 1 } })
      };
      const fresh = sampleRunner();
      await expect(fresh.runner.resume(lowered, input({ [`${key}#pass1`]: "Old answer" }), { checkpoint: saved })).rejects.toThrow(
        'Cannot resume wait "feedback" in loop "revise": checkpointed pass 2 exceeds loop.maxPasses 1. Restore maxPasses to at least 2 before resuming.'
      );
      expect([fresh.writer.calls, fresh.reviewer.calls]).toEqual([0, 0]);
      expect(checkpoint(expired)).toEqual(saved);
      // With the original ceiling, the failed wait keeps pass 2 and its expired deadline.
      const stale = await fresh.runner.resume(workflow, input({ [`${key}#pass1`]: "Old answer" }), { checkpoint: saved });
      expect(stale.status).toBe("failed");
      expect(succeededFeedback(stale)).toHaveLength(1);
      expect(checkpoint(stale).state.loops).toMatchObject({ revise: { pass: 2 } });
      expect([fresh.writer.calls, fresh.reviewer.calls]).toEqual([0, 0]);
      const answered = await fresh.runner.resume(workflow, input({ [`${key}#pass2`]: "Publish it." }), { checkpoint: saved });
      expect(answered.status).toBe("succeeded");
      expect(succeededFeedback(answered).at(-1)!.output).toMatchObject({ resumeKey: `${key}#pass2`, resumed: true, value: "Publish it." });
      expect([fresh.writer.calls, fresh.reviewer.calls]).toEqual([0, 1]);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["editor-feedback", undefined])("answers only the checkpointed pass (resumeKey=%s)", async (configured) => {
    const workflow = humanLoop(configured);
    const key = configured ?? "feedback";
    expect(errors(workflow)).toEqual([]);
    const { runner, writer, reviewer } = sampleRunner();
    // Neither the configured base key nor the node id may bypass a pass-qualified wait.
    const unqualified = { [key]: "unqualified answer", feedback: "node-id answer" };
    const first = await runner.run(workflow, input(unqualified));
    expect(first.status).toBe("waiting");
    expect(wait(first)).toMatchObject({ kind: "wait", nodeId: "feedback", resumeKey: `${key}#pass1` });
    expect(checkpoint(first).state.loops).toMatchObject({ revise: { pass: 1, status: "running" } });
    expect([writer.calls, reviewer.calls]).toEqual([1, 0]);

    const second = await runner.resume(workflow, input({ [`${key}#pass1`]: "Make the opening sharper." }), { checkpoint: checkpoint(first) });
    expect(second.status).toBe("waiting");
    expect(wait(second)).toMatchObject({ resumeKey: `${key}#pass2` });
    expect(checkpoint(second).state.loops).toMatchObject({ revise: { pass: 2, status: "running" } });
    expect(succeededFeedback(second).map((step) => step.output)).toEqual([
      expect.objectContaining({ resumeKey: `${key}#pass1`, resumed: true, value: "Make the opening sharper." })
    ]);
    expect(second.steps.find((step) => step.nodeId === "review")!.input).toMatchObject({ human: "Make the opening sharper." });
    expect(second.steps.filter((step) => step.nodeId === "draft")[1]!.input).toMatchObject({ human: "Make the opening sharper." });
    expect([writer.calls, reviewer.calls]).toEqual([2, 1]);

    const stale = await runner.resume(workflow, input({ ...unqualified, [`${key}#pass1`]: "Old pass answer" }), { checkpoint: checkpoint(second) });
    expect(stale.status).toBe("waiting");
    expect(wait(stale)?.resumeKey).toBe(`${key}#pass2`);
    expect(succeededFeedback(stale)).toHaveLength(1);
    expect([writer.calls, reviewer.calls]).toEqual([2, 1]);

    const finished = await runner.resume(workflow, input({ [`${key}#pass1`]: "Old pass answer", [`${key}#pass2`]: "Ready to publish." }), {
      checkpoint: checkpoint(stale)
    });
    expect(finished.status).toBe("succeeded");
    expect(succeededFeedback(finished).map((step) => [step.loopPasses?.[0]?.pass, (step.output as JsonObject).value]))
      .toEqual([[1, "Make the opening sharper."], [2, "Ready to publish."]]);
    expect(finished.steps.filter((step) => step.nodeId === "review")[1]!.input).toMatchObject({ human: "Ready to publish." });
    expect(finished.output).toEqual({ draft: `Draft v2: ${BRIEF}.`, verdict: APPROVED });
    expect([writer.calls, reviewer.calls]).toEqual([2, 2]);
    expect(finished.stopReason).toMatchObject({ kind: "finished", loops: [{ pass: 2, exit: { reason: "until_met", pass: 2 } }] });
  });

  it("keeps pass 2 across a fresh OS process using only the serialized checkpoint", async () => {
    const workflow = humanLoop("editor-feedback");
    const { runner } = sampleRunner();
    const first = await runner.run(workflow, input());
    const second = await runner.resume(workflow, input({ "editor-feedback#pass1": "Sharpen the opening." }), { checkpoint: checkpoint(first) });
    expect(second.status).toBe("waiting");
    const dir = await mkdtemp(path.join(tmpdir(), "omega-loop-wait-"));
    try {
      const stale = await freshResume(dir, workflow, checkpoint(second), { "editor-feedback#pass1": "Old answer" });
      expect(stale.pid).not.toBe(process.pid);
      expect(stale.run.status).toBe("waiting");
      expect(wait(stale.run)?.resumeKey).toBe("editor-feedback#pass2");
      expect(checkpoint(stale.run).state.loops).toMatchObject({ revise: { pass: 2 } });
      expect([stale.writerCalls, stale.reviewerCalls]).toEqual([0, 0]);
      const answered = await freshResume(dir, workflow, checkpoint(stale.run), { "editor-feedback#pass2": "Publish it." });
      expect(answered.pid).not.toBe(process.pid);
      expect(answered.pid).not.toBe(stale.pid);
      expect(answered.run.status).toBe("succeeded");
      expect([answered.writerCalls, answered.reviewerCalls]).toEqual([0, 1]);
      expect(succeededFeedback(answered.run).map((step) => step.loopPasses?.[0]?.pass)).toEqual([1, 2]);
      expect(answered.run.output).toEqual({ draft: `Draft v2: ${BRIEF}.`, verdict: APPROVED });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("keeps an expiry within its pass but starts a new deadline on the next pass", async () => {
    const workflow = humanLoop("editor-feedback", { expiresAfterMs: 60_000, onExpire: { value: "No feedback" } });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2030-01-01T00:00:00.000Z"));
    try {
      const { runner } = sampleRunner();
      const first = await runner.run(workflow, input());
      const firstExpiry = wait(first)!.expiresAt;
      clock.mockReturnValue(Date.parse("2030-01-01T00:02:00.000Z"));
      // A late answer wins on pass 1. Pass 2 must not take pass 1's expired onExpire value.
      const second = await runner.resume(workflow, input({ "editor-feedback#pass1": "Sharper please" }), { checkpoint: checkpoint(first) });
      expect(second.status).toBe("waiting");
      expect(wait(second)).toMatchObject({ resumeKey: "editor-feedback#pass2", expiresAt: "2030-01-01T00:03:00.000Z" });
      expect(wait(second)!.expiresAt).not.toBe(firstExpiry);
      clock.mockReturnValue(Date.parse("2030-01-01T00:02:30.000Z"));
      const early = await runner.resume(workflow, input(), { checkpoint: checkpoint(second) });
      expect(early.status).toBe("waiting");
      expect(wait(early)!.expiresAt).toBe(wait(second)!.expiresAt);
      clock.mockReturnValue(Date.parse("2030-01-01T00:03:01.000Z"));
      const expired = await runner.resume(workflow, input(), { checkpoint: checkpoint(early) });
      expect(expired.status).toBe("succeeded");
      expect(succeededFeedback(expired).at(-1)!.output).toMatchObject({ resumeKey: "editor-feedback#pass2", expired: true, resumed: false, value: "No feedback" });
    } finally {
      clock.mockRestore();
    }
  });
});

describe("loop wait scope remains narrow", () => {
  const tail = "Its answer is kept by its id, so every pass would reuse the first one: put the step before or after the loop.";

  it.each(["inner", "outer"])("still rejects a wait in the %s body of nested loops with the existing error", (location) => {
    const base = humanLoop();
    const inner = location === "inner"
      ? { id: "inner", source: "review", target: "feedback", loop: { until: { path: "output.content", equals: APPROVED }, maxPasses: 2 } }
      : { id: "inner", source: "draft", target: "draft", loop: { until: { path: "output.content", equals: "done" }, maxPasses: 2 } };
    // An inner deciding node cannot close the outer loop too, so move the outer decision to publish.
    const workflow: AgentWorkflow = location === "inner" ? {
      ...base,
      edges: base.edges.map((edge) => edge.id === "revise" ? { ...edge, source: "publish" } : edge.id === "review-publish" ? { ...edge, kind: "next" as const } : edge).concat(inner)
    } : { ...base, edges: [...base.edges, inner] };
    const loop = location === "inner" ? "inner" : "revise";
    const bounds = location === "inner" ? "feedback → … → review" : "draft → … → review";
    expect(errors(workflow)).toContain(`"feedback" is a wait step inside the loop "${loop}" (${bounds}). ${tail}`);
  });

  it("accepts an approval node inside a single loop", () => {
    const base = humanLoop();
    const workflow: AgentWorkflow = { ...base, nodes: base.nodes.map((node) => node.id === "feedback" ? { id: node.id, kind: "approval" } : node) };
    expect(errors(workflow)).toEqual([]);
  });

  it("accepts a wait inside a child workflow in a single loop", () => {
    const base = humanLoop();
    const child = { id: "child", name: "Child", nodes: [{ id: "ask", kind: "wait" }], edges: [] };
    const workflow: AgentWorkflow = {
      ...base, nodes: base.nodes.map((node): AgentWorkflowNode => node.id === "feedback"
        ? { id: node.id, kind: "workflow", config: { workflow: child } } : node)
    };
    expect(errors(workflow)).toEqual([]);
  });

  it("still rejects an approval node in nested loops with the existing error", () => {
    const base = humanLoop();
    const workflow: AgentWorkflow = {
      ...base,
      nodes: base.nodes.map((node) => node.id === "feedback" ? { id: node.id, kind: "approval" } : node),
      edges: [...base.edges, { id: "inner", source: "draft", target: "draft", loop: { until: { path: "output.content", equals: "done" }, maxPasses: 2 } }]
    };
    expect(errors(workflow)).toContain(`"feedback" is an approval step inside the loop "revise" (draft → … → review). ${tail}`);
  });

  it("still rejects a child workflow in the loop whose own loop holds a wait (a nested-loop wait)", () => {
    const base = humanLoop();
    const workflow: AgentWorkflow = {
      ...base, nodes: base.nodes.map((node): AgentWorkflowNode => node.id === "feedback"
        ? { id: node.id, kind: "workflow", config: { workflow: humanLoop() as unknown as JsonObject } } : node)
    };
    expect(errors(workflow)).toEqual([
      '"feedback" is a workflow step inside the loop "revise" (draft → … → review), and its child workflow has a wait step ("feedback/feedback"). ' + tail
    ]);
  });

  it("still rejects an inline approval-gated handoff in the loop with the existing error", () => {
    const base = humanLoop();
    const workflow: AgentWorkflow = {
      ...base,
      nodes: base.nodes.filter((node) => node.id !== "feedback").map((node) => node.id === "draft"
        ? { ...node, config: { agent: { id: "writer", name: "Writer", model: "echo", instructions: "Write", handoffPolicies: [{ toAgentId: "critic", requireApproval: true }] } } }
        : node.id === "review"
          ? { ...node, config: { agent: { id: "critic", name: "Critic", model: "echo", instructions: "Review" } } }
          : node),
      edges: [...base.edges.filter((edge) => edge.source !== "feedback" && edge.target !== "feedback"), { id: "draft-review", source: "draft", target: "review" }]
    };
    expect(errors(workflow)).toEqual([
      'Edge "draft-review" hands off from agent "writer" to agent "critic" in "review", inside the loop "revise" (draft → … → review), and that route requires approval ' +
        '("handoff:draft-review"). The approval is kept by the edge\'s id, so every pass would reuse the first one: put the handoff before or after the loop.'
    ]);
  });

  it("keeps unqualified wait answers outside loops unchanged", async () => {
    const base = humanLoop("editor-feedback");
    const workflow = { ...base, edges: base.edges.filter((edge) => edge.loop === undefined) };
    const answers: JsonObject[] = [{ "editor-feedback": false }, { feedback: null }];
    for (const workflowResumes of answers) {
      const { runner } = sampleRunner();
      const run = await runner.run(workflow, input(workflowResumes));
      expect(run.status).toBe("succeeded");
      expect(succeededFeedback(run).at(-1)!.output).toMatchObject({ resumeKey: "editor-feedback", resumed: true, value: Object.values(workflowResumes)[0] });
    }
  });
});

/** The writer/critic loop with `gate` between draft and review: brief → draft → gate → review, revise until approved. */
function gatedLoop(gate: AgentWorkflowNode): AgentWorkflow {
  const base = revisionLoop().workflow;
  return {
    ...base,
    nodes: [...base.nodes, gate],
    edges: [
      ...base.edges.filter((edge) => !(edge.source === "draft" && edge.target === "review")),
      { id: "draft-gate", source: "draft", target: gate.id },
      { id: "gate-review", source: gate.id, target: "review" }
    ]
  };
}

const decisions = (bag: "workflowApprovals" | "workflowResumes", answers: JsonObject): AgentWorkflowRunInput =>
  ({ input: BRIEF, metadata: { [bag]: answers } });
const pendingKey = (run: AgentWorkflowRunOutput) => {
  const waiting = wait(run);
  return waiting?.approvalId ?? waiting?.resumeKey;
};

describe("human decisions inside a single loop park under a pass-scoped key", () => {
  const askChild = { id: "ask-child", name: "Ask", nodes: [{ id: "ask", kind: "wait" }], edges: [] } as unknown as JsonObject;
  const cases = [
    { name: "an approval step", gate: { id: "feedback", kind: "approval" } as AgentWorkflowNode, bag: "workflowApprovals" as const,
      key: "feedback", answer: true, unqualified: { feedback: true } },
    { name: "a wait in a child workflow", gate: { id: "feedback", kind: "workflow", config: { workflow: askChild } } as AgentWorkflowNode,
      bag: "workflowResumes" as const, key: "feedback/ask", answer: "Sharper", unqualified: { "feedback/ask": "unqualified", ask: "bare" } },
    { name: "a wait in a map item's child workflow", gate: { id: "feedback", kind: "map", config: { workflow: askChild, input: [BRIEF] } } as AgentWorkflowNode,
      bag: "workflowResumes" as const, key: "feedback[0]/ask", answer: "Sharper", unqualified: { "feedback[0]/ask": "unqualified" } }
  ];

  it.each(cases)("$name: pass 1's decision never answers pass 2, across a serialized checkpoint", async ({ gate, bag, key, answer, unqualified }) => {
    const workflow = gatedLoop(gate);
    expect(errors(workflow)).toEqual([]);
    const { runner, writer, reviewer } = sampleRunner();
    const first = await runner.run(workflow, decisions(bag, unqualified));
    expect(first.status).toBe("waiting");
    expect(pendingKey(first)).toBe(`${key}#pass1`);
    expect(checkpoint(first).state.loops).toMatchObject({ revise: { pass: 1, status: "running" } });
    expect([writer.calls, reviewer.calls]).toEqual([1, 0]);

    const pass1 = { [`${key}#pass1`]: answer };
    const second = await runner.resume(workflow, decisions(bag, { ...unqualified, ...pass1 }), { checkpoint: checkpoint(first) });
    expect(second.status).toBe("waiting");
    expect(pendingKey(second)).toBe(`${key}#pass2`);
    expect(checkpoint(second).state.loops).toMatchObject({ revise: { pass: 2, status: "running" } });
    expect([writer.calls, reviewer.calls]).toEqual([2, 1]);

    // A fresh runner with only the serialized checkpoint and pass 1's decision stays parked at pass 2.
    const fresh = sampleRunner();
    const stale = await fresh.runner.resume(workflow, decisions(bag, pass1), { checkpoint: checkpoint(second) });
    expect(stale.status).toBe("waiting");
    expect(pendingKey(stale)).toBe(`${key}#pass2`);
    expect(checkpoint(stale).state.loops).toMatchObject({ revise: { pass: 2 } });
    expect([fresh.writer.calls, fresh.reviewer.calls]).toEqual([0, 0]);

    const done = await fresh.runner.resume(workflow, decisions(bag, { ...pass1, [`${key}#pass2`]: answer }), { checkpoint: checkpoint(stale) });
    expect(done.status).toBe("succeeded");
    expect(done.stopReason?.message).toContain("exit condition met at pass 2");
    expect([fresh.writer.calls, fresh.reviewer.calls]).toEqual([0, 1]);
  });

  it("records each pass's approval under its own id", async () => {
    const workflow = gatedLoop({ id: "feedback", kind: "approval", config: { approvalId: "editor" } });
    const { runner } = sampleRunner();
    const first = await runner.run(workflow, decisions("workflowApprovals", { "editor#pass1": { approved: true, approvedBy: "ana" } }));
    expect(pendingKey(first)).toBe("editor#pass2");
    const done = await runner.resume(workflow, decisions("workflowApprovals", { "editor#pass1": true, "editor#pass2": { approved: true, approvedBy: "bo" } }),
      { checkpoint: checkpoint(first) });
    expect(done.status).toBe("succeeded");
    expect(done.steps.filter((step) => step.nodeId === "feedback" && step.status === "succeeded").map((step) => step.output)).toEqual([
      expect.objectContaining({ approvalId: "editor#pass1", approved: true, approvedBy: "ana" }),
      expect.objectContaining({ approvalId: "editor#pass2", approved: true, approvedBy: "bo" })
    ]);
  });
});

describe("per-pass decisions keep their keys separate and their pass across a lowered ceiling", () => {
  const approveChild = { id: "ok-child", name: "Ok", nodes: [{ id: "ok", kind: "approval" }], edges: [] } as unknown as JsonObject;
  const askChild = { id: "ask-child", name: "Ask", nodes: [{ id: "ask", kind: "wait" }], edges: [] } as unknown as JsonObject;

  it.each([
    { kind: "wait" as const, child: askChild, key: "feedback/ask#pass1", field: "resumeKey", reserved: "reserved for loop wait resume keys" },
    { kind: "approval" as const, child: approveChild, key: "feedback/ok#pass1", field: "approvalId", reserved: "reserved for loop approval keys" }
  ])("rejects an ordinary $kind whose key is a generated child pass key", ({ kind, child, key, field, reserved }) => {
    const base = gatedLoop({ id: "feedback", kind: "workflow", config: { workflow: child } });
    const workflow: AgentWorkflow = {
      ...base,
      nodes: [...base.nodes, { id: "outer", kind, config: { [field]: key } }],
      edges: [...base.edges, { id: "publish-outer", source: "publish", target: "outer" }]
    };
    expect(validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error")).toEqual([
      expect.objectContaining({ path: `$.nodes[${base.nodes.length}].config.${field}`, message: expect.stringContaining(reserved) })
    ]);
  });

  it("keeps an ordinary approvalId ending in #pass<N> valid when only a wait is in the loop", () => {
    const base = humanLoop();
    const workflow: AgentWorkflow = {
      ...base,
      nodes: [...base.nodes, { id: "sign", kind: "approval", config: { approvalId: "sign#pass1" } }],
      edges: [...base.edges, { id: "publish-sign", source: "publish", target: "sign" }]
    };
    expect(errors(workflow)).toEqual([]);
  });

  it("refuses to resume a child workflow step that failed on pass 2 under a ceiling lowered to 1", async () => {
    const workflow = gatedLoop({ id: "feedback", kind: "workflow", config: { workflow: approveChild } });
    const answers = { "feedback/ok#pass1": true, "feedback/ok#pass2": false };
    const { runner } = sampleRunner();
    const failed = await runner.run(workflow, decisions("workflowApprovals", answers));
    expect(failed.status).toBe("failed");
    expect(checkpoint(failed).state.loops).toMatchObject({ revise: { pass: 2 } });
    const lowered: AgentWorkflow = {
      ...workflow,
      edges: workflow.edges.map((edge) => edge.loop === undefined ? edge : { ...edge, loop: { ...edge.loop, maxPasses: 1 } })
    };
    await expect(sampleRunner().runner.resume(lowered, decisions("workflowApprovals", answers), { checkpoint: checkpoint(failed) })).rejects.toThrow(
      'Cannot resume workflow step "feedback" in loop "revise": checkpointed pass 2 exceeds loop.maxPasses 1.'
    );
  });
});
