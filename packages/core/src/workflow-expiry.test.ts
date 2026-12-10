import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  approvalStep,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  subworkflowStep,
  validateAgentWorkflow,
  waitStep,
  workflowEdge,
  workflowRunRecord,
  workflowRunsPastExpiry,
  type AgentWorkflow,
  type AgentWorkflowRunOutput,
  type JsonObject
} from "./index.js";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const waitingOf = (run: AgentWorkflowRunOutput) => (run.output as { waiting: JsonObject }).waiting;

function replyFlow(onExpire?: "fail" | { value: string | null }, expiresAfterMs = 20) {
  return defineWorkflow({
    name: "Reply or move on",
    steps: [
      inputStep(),
      waitStep("reply", { resumeKey: "customer-reply", expiresAfterMs, ...(onExpire !== undefined ? { onExpire } : {}) }),
      outputStep("final", { input: { answer: "{{nodes.reply.value}}", expired: "{{nodes.reply.expired}}" } })
    ]
  });
}

describe("a wait step with expiresAfterMs", () => {
  it("records when it expires, and an early resume keeps that time instead of restarting the clock", async () => {
    // A deadline far enough away that no runner, however loaded, reaches it during the test.
    const flow = replyFlow({ value: "no reply" }, 60_000);
    const app = createOmega();
    const runner = new AgentWorkflowRunner({ runtime: app.runtime });
    const before = Date.now();
    const parked = await app.runWorkflow(flow, "T-1");
    const expiresAt = waitingOf(parked).expiresAt as string;
    expect(Date.parse(expiresAt)).toBeGreaterThanOrEqual(before + 60_000);

    // Let the clock move on, so a resume that restarted the clock would record a different time.
    await pause(10);
    const early = await runner.resume(flow.workflow, { input: "T-1" }, { checkpoint: parked.checkpoints.at(-1)! });
    expect(early.status).toBe("waiting");
    expect(waitingOf(early).expiresAt).toBe(expiresAt);
  });

  it("takes onExpire once the deadline has passed", async () => {
    const flow = replyFlow({ value: "no reply" });
    const app = createOmega();
    const parked = await app.runWorkflow(flow, "T-1");
    await pause(30);
    const late = await new AgentWorkflowRunner({ runtime: app.runtime }).resume(flow.workflow, { input: "T-1" }, { checkpoint: parked.checkpoints.at(-1)! });
    expect(late.status).toBe("succeeded");
    expect(late.output).toEqual({ answer: "no reply", expired: true });
  });

  it("an answer that arrives after expiresAt still wins", async () => {
    const flow = replyFlow({ value: "no reply" });
    const app = createOmega();
    const parked = await app.runWorkflow(flow, "T-2");
    await pause(30);
    const answered = await new AgentWorkflowRunner({ runtime: app.runtime }).resume(
      flow.workflow,
      { input: "T-2", metadata: { workflowResumes: { "customer-reply": "Order A-1." } } },
      { checkpoint: parked.checkpoints.at(-1)! }
    );
    expect(answered.output).toEqual({ answer: "Order A-1.", expired: null });
  });

  it("fails the run by default once expired", async () => {
    const flow = replyFlow();
    const app = createOmega();
    const parked = await app.runWorkflow(flow, "T-3");
    await pause(30);
    const late = await new AgentWorkflowRunner({ runtime: app.runtime }).resume(flow.workflow, { input: "T-3" }, { checkpoint: parked.checkpoints.at(-1)! });
    expect(late.status).toBe("failed");
    expect((late.output as { error: string }).error).toMatch(/Wait step reply expired at .* with no answer/);
  });
});

describe("an approval step with expiresAfterMs", () => {
  it("takes the declared decision once expired, and the run follows it", async () => {
    const release = defineWorkflow({
      name: "Release",
      outputNodeId: "final",
      steps: [
        inputStep(),
        approvalStep("sign-off", { expiresAfterMs: 20, onExpire: { value: { approved: false, reason: "No one answered in time." } } }),
        outputStep("ship", { input: "shipped" }),
        outputStep("hold", { input: "held" }),
        outputStep("final", { input: { ship: "{{nodes.ship}}", hold: "{{nodes.hold}}", approval: "{{nodes.sign-off}}" } })
      ],
      edges: [
        workflowEdge("input", "sign-off"),
        workflowEdge("sign-off", "ship", { kind: "branch", condition: { path: "output.approved", equals: true } }),
        workflowEdge("sign-off", "hold", { kind: "fallback" }),
        workflowEdge("ship", "final"),
        workflowEdge("hold", "final")
      ]
    });
    const app = createOmega();
    const parked = await app.runWorkflow(release, null);
    expect(waitingOf(parked)).toMatchObject({ kind: "approval", approvalId: "sign-off" });
    expect(typeof waitingOf(parked).expiresAt).toBe("string");
    await pause(30);
    const late = await new AgentWorkflowRunner({ runtime: app.runtime }).resume(release.workflow, { input: null }, { checkpoint: parked.checkpoints.at(-1)! });
    expect(late.status).toBe("succeeded");
    expect(late.output).toMatchObject({ ship: null, hold: "held", approval: { approved: false, expired: true, reason: "No one answered in time." } });
  });
});

describe("an approval step whose onExpire value is null", () => {
  it("rejects once expired: a missing decision never approves", async () => {
    const release = defineWorkflow({
      name: "Release",
      steps: [inputStep(), approvalStep("sign-off", { expiresAfterMs: 20, onExpire: { value: null } }), outputStep("final", { inputFrom: "nodes.sign-off" })]
    });
    const app = createOmega();
    const parked = await app.runWorkflow(release, null);
    await pause(30);
    const late = await new AgentWorkflowRunner({ runtime: app.runtime }).resume(release.workflow, { input: null }, { checkpoint: parked.checkpoints.at(-1)! });
    expect(late.output).toMatchObject({ approvalId: "sign-off", approved: false, expired: true });
  });

  it("while a wait step takes null as its value", async () => {
    const flow = replyFlow({ value: null });
    const app = createOmega();
    const parked = await app.runWorkflow(flow, "T-6");
    await pause(30);
    const late = await new AgentWorkflowRunner({ runtime: app.runtime }).resume(flow.workflow, { input: "T-6" }, { checkpoint: parked.checkpoints.at(-1)! });
    expect(late.status).toBe("succeeded");
    expect(late.output).toEqual({ answer: null, expired: true });
  });
});

describe("workflowRunsPastExpiry", () => {
  it("lists the waiting runs whose wait or approval has expired", async () => {
    const app = createOmega();
    const flow = replyFlow({ value: "no reply" });
    const forever = defineWorkflow({ name: "Forever", steps: [inputStep(), waitStep("reply"), outputStep("final")] });
    const expiring = await app.runWorkflow(flow, "T-4");
    const open = await app.runWorkflow(forever, "T-5");
    const records = [
      workflowRunRecord({ workflow: flow.workflow, input: { input: "T-4" }, run: expiring }),
      workflowRunRecord({ workflow: forever.workflow, input: { input: "T-5" }, run: open })
    ];
    expect(workflowRunsPastExpiry(records)).toEqual([]);
    const later = new Date(Date.parse(waitingOf(expiring).expiresAt as string) + 1);
    expect(workflowRunsPastExpiry(records, later).map((record) => record.id)).toEqual([expiring.id]);
  });
});

describe("expiry inside a child workflow", () => {
  it("is lifted onto the parent, and resuming the parent after it lets the child take its default", async () => {
    const child = defineWorkflow({
      name: "Ask",
      steps: [inputStep(), waitStep("reply", { expiresAfterMs: 20, onExpire: { value: "timed out" } }), outputStep("final", { inputFrom: "nodes.reply.value" })]
    });
    const parent = defineWorkflow({ name: "Parent", steps: [inputStep(), subworkflowStep("ask", child), outputStep("final", { inputFrom: "nodes.ask" })] });
    const app = createOmega();
    const parked = await app.runWorkflow(parent, "hi");
    expect(waitingOf(parked)).toMatchObject({ nodeId: "ask", resumeKey: "ask/reply" });
    expect(typeof waitingOf(parked).expiresAt).toBe("string");
    await pause(30);
    const late = await new AgentWorkflowRunner({ runtime: app.runtime }).resume(parent.workflow, { input: "hi" }, { checkpoint: parked.checkpoints.at(-1)! });
    expect(late.status).toBe("succeeded");
    expect(late.output).toBe("timed out");
  });
});

describe("validation of expiry settings", () => {
  it("needs a positive expiresAfterMs and an onExpire of \"fail\" or { value }", () => {
    const graph = (config: JsonObject): AgentWorkflow => ({
      id: "w",
      name: "W",
      nodes: [{ id: "in", kind: "input" }, { id: "reply", kind: "wait", config }],
      edges: [{ id: "e", source: "in", target: "reply" }]
    });
    const errors = (config: JsonObject) => validateAgentWorkflow(graph(config)).filter((issue) => issue.severity === "error").map((issue) => issue.path);
    expect(errors({ expiresAfterMs: 0 })).toContain("$.nodes[1].config.expiresAfterMs");
    expect(errors({ expiresAfterMs: 10, onExpire: "approve" })).toContain("$.nodes[1].config.onExpire");
    expect(errors({ onExpire: "fail" })).toContain("$.nodes[1].config.onExpire");
    expect(errors({ expiresAfterMs: 10, onExpire: { value: null } })).toEqual([]);
    expect(errors({ expiresAfterMs: 10, onExpire: "fail" })).toEqual([]);
  });
});
