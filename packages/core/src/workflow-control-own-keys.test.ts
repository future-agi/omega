import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  approvalStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  waitStep,
  workflowEdge,
  type JsonObject
} from "./index.js";

function shipment(approvalId: string, nodeId = "approve", required = true) {
  const bookings: string[] = [];
  const bookCourier = tool({
    name: "book_courier",
    description: "Record a synthetic courier booking.",
    inputSchema: { sku: "string" },
    execute: ({ sku }: { sku: string }) => {
      bookings.push(sku);
      return { sku, booked: true };
    }
  });
  const flow = defineWorkflow({
    name: "Shipment approval own keys",
    steps: [
      inputStep("order"),
      approvalStep(nodeId, {
        approvalId,
        reason: "A person approves every shipment.",
        ...(required ? {} : { required: false })
      }),
      toolStep("ship", bookCourier, { arguments: { sku: "{{input.sku}}" } }),
      outputStep("done")
    ],
    edges: [
      workflowEdge("order", nodeId),
      workflowEdge(nodeId, "ship", { condition: { path: "output.approved", equals: true } }),
      workflowEdge("ship", "done")
    ]
  });
  const runtime = new OmegaRuntime();
  for (const definition of flow.tools) runtime.tools.register(definition);
  const runner = new AgentWorkflowRunner({ runtime });
  const run = (workflowApprovals: JsonObject) => runner.run(flow.workflow, {
    input: { sku: "LAMP-2" },
    metadata: { workflowApprovals }
  });
  return { bookings, flow, runner, run };
}

function externalReply(resumeKey: string, nodeId = "reply") {
  const flow = defineWorkflow({
    name: "External reply own keys",
    steps: [waitStep(nodeId, { resumeKey }), outputStep("done")]
  });
  const runner = new AgentWorkflowRunner();
  return (workflowResumes: JsonObject) => runner.run(flow.workflow, {
    input: "Waiting for an answer.",
    metadata: { workflowResumes }
  });
}

describe.each(["constructor", "toString"])("workflow control key %s", (key) => {
  it("keeps a required approval waiting when its configured key is only inherited", async () => {
    const { run, bookings } = shipment(key);
    const result = await run({});

    expect(result.status).toBe("waiting");
    expect(result.output).toMatchObject({ waiting: { kind: "approval", nodeId: "approve", approvalId: key } });
    expect(result.steps.some((step) => step.nodeId === "ship")).toBe(false);
    expect(bookings).toEqual([]);
  });

  it("keeps a required approval waiting when its fallback node ID is only inherited", async () => {
    const { run, bookings } = shipment("human-signoff", key);
    const result = await run({});

    expect(result.status).toBe("waiting");
    expect(result.output).toMatchObject({ waiting: { kind: "approval", nodeId: key, approvalId: "human-signoff" } });
    expect(result.steps.some((step) => step.nodeId === "ship")).toBe(false);
    expect(bookings).toEqual([]);
  });

  it.each([true, false])("honors an own configured decision %s ahead of the fallback", async (approved) => {
    const { run, bookings } = shipment(key);
    const result = await run({ [key]: approved, approve: !approved });

    expect(result.status).toBe("succeeded");
    expect(result.steps.find((step) => step.nodeId === "approve")?.output).toMatchObject({ approved });
    expect(bookings).toEqual(approved ? ["LAMP-2"] : []);
  });

  it("honors an own fallback rejection instead of an inherited configured key", async () => {
    const { run, bookings } = shipment(key);
    const result = await run({ approve: false });

    expect(result.status).toBe("succeeded");
    expect(result.steps.find((step) => step.nodeId === "approve")?.output).toMatchObject({ approved: false });
    expect(result.steps.some((step) => step.nodeId === "ship")).toBe(false);
    expect(bookings).toEqual([]);
  });

  it.each([true, false])("honors an own fallback decision %s under the reserved node ID", async (approved) => {
    const { run, bookings } = shipment("human-signoff", key);
    const result = await run({ [key]: approved });

    expect(result.status).toBe("succeeded");
    expect(result.steps.find((step) => step.nodeId === key)?.output).toMatchObject({ approved });
    expect(bookings).toEqual(approved ? ["LAMP-2"] : []);
  });

  it("resumes a parked approval only after an own decision is supplied", async () => {
    const { run, runner, flow, bookings } = shipment(key);
    const parked = await run({});
    expect(parked.status).toBe("waiting");
    expect(bookings).toEqual([]);

    const resumed = await runner.resume(flow.workflow, {
      input: { sku: "LAMP-2" },
      metadata: { workflowApprovals: { [key]: { approved: true, reason: "Shipment reviewed." } } }
    }, { checkpoint: parked.checkpoints.at(-1)! });

    expect(resumed.status).toBe("succeeded");
    expect(resumed.steps.find((step) => step.nodeId === "approve" && step.status === "succeeded")?.output)
      .toMatchObject({ approved: true, reason: "Shipment reviewed." });
    expect(bookings).toEqual(["LAMP-2"]);
  });

  it.each(["configured", "fallback"])("keeps a wait step parked for an inherited %s key", async (lookup) => {
    const nodeId = lookup === "configured" ? "reply" : key;
    const resumeKey = lookup === "configured" ? key : "external-answer";
    const result = await externalReply(resumeKey, nodeId)({});

    expect(result.status).toBe("waiting");
    expect(result.output).toMatchObject({ waiting: { kind: "wait", nodeId, resumeKey } });
    expect(result.steps.some((step) => step.nodeId === "done")).toBe(false);
  });

  it.each([false, null])("preserves an own configured wait value %s ahead of the fallback", async (value) => {
    const result = await externalReply(key)({ [key]: value, reply: "fallback answer" });

    expect(result.status).toBe("succeeded");
    expect(result.output).toMatchObject({ kind: "wait", resumed: true, value });
  });

  it("takes an own null fallback wait value instead of an inherited configured key", async () => {
    const result = await externalReply(key)({ reply: null });

    expect(result.status).toBe("succeeded");
    expect(result.output).toMatchObject({ kind: "wait", resumed: true, value: null });
  });
});

describe("ordinary approval lookup controls", () => {
  it("still waits for an absent ordinary decision", async () => {
    const { run, bookings } = shipment("human-signoff");
    const result = await run({});

    expect(result.status).toBe("waiting");
    expect(bookings).toEqual([]);
  });

  it("still approves a missing decision when approval is explicitly optional", async () => {
    const { run, bookings } = shipment("human-signoff", "approve", false);
    const result = await run({});

    expect(result.status).toBe("succeeded");
    expect(result.steps.find((step) => step.nodeId === "approve")?.output).toMatchObject({ approved: true });
    expect(bookings).toEqual(["LAMP-2"]);
  });
});
