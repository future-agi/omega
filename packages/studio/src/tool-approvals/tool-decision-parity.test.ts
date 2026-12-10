import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, tool,
  type ToolApprovalHandler, type ToolApprovalPolicy
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { withStudioToken, type StudioInterruptList, type StudioReceiptList } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioApproveTool } from "./attempt-scope.js";

const INPUT = { sides: 6 };
const RESPONSE = "Roll later.";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function fixture(model: ReturnType<typeof functionModel>, options: {
  approval?: ToolApprovalPolicy; approveTool?: ToolApprovalHandler; approvalReason?: string; toolName?: string
} = {}) {
  const localTool = tool({
    name: options.toolName ?? "roll", description: "Roll a die.", inputSchema: { sides: "number" },
    annotations: { approval: options.approval ?? { mode: "always" } }, execute: () => 4
  });
  const roller = agent({ id: "roller", name: "Roller", model: model.id, instructions: "Roll a die.", memory: false,
    tools: options.approval === undefined ? [] : [localTool] });
  const definition = defineWorkflow({ id: "roll", name: "Roll", steps: [agentStep("roll", roller)] });
  const trace = new InMemoryTraceSink();
  // Studio releases app-owned in-memory traces when the run finishes. Use a recording-only sink for assertions.
  const app = createOmega({ providers: [model], trace: { record: trace.record.bind(trace) }, approveTool: options.approveTool ?? studioApproveTool,
    ...(options.approvalReason === undefined ? {} : { approvalRequired: () => options.approvalReason }) });
  return { app, definition, trace };
}

function local(approval: ToolApprovalPolicy, approveTool?: ToolApprovalHandler, toolName = "roll") {
  const model = functionModel({ id: "local-tool-review", respond: (_request, { call }) => call === 1
    ? { content: "", toolCalls: [{ id: "roll-1", name: toolName, arguments: INPUT }] } : "Done." });
  return fixture(model, { approval, toolName, ...(approveTool === undefined ? {} : { approveTool }) });
}

function remote() {
  // Drive Core's real remote approval hook from a fake provider, with a custom reason to avoid relying on prose.
  const model = functionModel({ id: "remote-mcp-review", respond: async (request) => {
    const answer = await request.mcpApprover!({ id: "mcp-ask-1", server: "dice", tool: "roll", arguments: JSON.stringify(INPUT) });
    return answer.approved ? "Rolled." : "Did not roll.";
  } });
  return fixture(model, { approvalReason: "Reviewer required by dice policy." });
}

async function waiting({ app, definition }: ReturnType<typeof fixture>) {
  const root = await mkdtemp(path.join(tmpdir(), "studio-tool-decision-parity-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  cleanups.push(async () => { devStore.close(); });
  const workflow = definition.workflow;
  const project: StudioProject = {
    name: "tool-decision-parity", root, source: "manifest", secretValues: [], entries: [{
      id: "roll", kind: "workflow", label: "Roll", source: { module: "./roll.ts", export: "workflow" },
      body: { workflow, agents: [], tools: [], fixture: { workflow, app, definition } }
    }]
  };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(() => server.close());
  const request = (route: string, body?: unknown, headers?: Record<string, string>) => fetch(server.url + route, withStudioToken(server.token, {
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } }),
    signal: AbortSignal.timeout(10_000)
  }));
  const started = await request("/studio/v1/runs", { entry: "roll", input: "Roll a die." }, { prefer: "respond-async" });
  expect(started.status).toBe(202);
  const { id } = await started.json() as { id: string };
  const list = async () => {
    const response = await request(`/studio/v1/interrupts?runId=${encodeURIComponent(id)}&status=all`);
    expect(response.status).toBe(200);
    return (await response.json() as StudioInterruptList).interrupts;
  };
  await expect.poll(async () => (await list()).length, { timeout: 5_000 }).toBe(1);
  const [row] = await list();
  expect(row).toMatchObject({ kind: "tool", status: "pending" });
  return { row: row!, list,
    resolve: (body: unknown) => request(`/studio/v1/interrupts/${encodeURIComponent(row!.id)}/resolve`, body),
    receipts: async () => (await (await request(`/studio/v1/receipts?runId=${encodeURIComponent(id)}`)).json() as StudioReceiptList).receipts
  };
}

const respond = { decision: "respond", response: RESPONSE };

class ApproveOnlyPolicy implements ToolApprovalPolicy {
  readonly mode = "always";
  get allowedDecisions() { return ["approve"] as const; }
}

const approvalResult = async (trace: InMemoryTraceSink) => (await trace.list()).find((event) => event.kind === "tool.approval.resolved")?.data;

describe("declared tool approval policies", () => {
  it.each([
    { name: "base object", build: (): ToolApprovalPolicy => Object.create({ allowedDecisions: ["approve"] }, { mode: { value: "always", enumerable: true } }) },
    { name: "class getter", build: () => new ApproveOnlyPolicy() },
    { name: "Proxy", build: (): ToolApprovalPolicy => new Proxy<ToolApprovalPolicy>({ mode: "always", reason: "Explicit policy reason.", allowedDecisions: ["approve"] }, {
      getPrototypeOf() { throw new Error("prototype lookup on a policy with own descriptors"); }
    }) }
  ])("lists the allowed kinds from a $name that Core enforces", async ({ build }) => {
    const core = local(build(), () => ({ approved: false, response: RESPONSE }));
    await core.app.runWorkflow(core.definition, "Roll a die.");
    expect(await approvalResult(core.trace)).toMatchObject({
      approved: false, metadata: { code: "approval_decision_not_allowed", decision: "reject", allowedDecisions: ["approve"] }
    });

    const studio = await waiting(local(build()));
    expect.soft(studio.row.decisions).toEqual(["approve"]);
    const refused = await studio.resolve(respond);
    expect.soft(refused.status).toBe(422);
    expect.soft((await refused.json()).error).toMatchObject({ code: "invalid_decision", details: { field: "decision", allowed: ["approve"] } });
    expect.soft(await studio.list()).toMatchObject([{ id: studio.row.id, status: "pending", resolution: null }]);
  });

  it("Studio and Core ignore allowedDecisions on Object.prototype", async () => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "allowedDecisions");
    try {
      Object.defineProperty(Object.prototype, "allowedDecisions", { configurable: true, writable: true, value: ["approve"] });
      const core = local({ mode: "always" }, () => ({ approved: false, response: RESPONSE }));
      await core.app.runWorkflow(core.definition, "Roll a die.");
      const control = await approvalResult(core.trace);
      expect(control).toMatchObject({ approved: false, responded: true });
      expect(control).not.toHaveProperty("metadata.code");

      const review = local({ mode: "always" });
      const studio = await waiting(review);
      expect(studio.row.decisions).toEqual(["approve", "edit", "reject", "respond"]);
      expect((await studio.resolve(respond)).status).toBe(200);
      const result = await approvalResult(review.trace);
      expect(result).toMatchObject({ approved: false, responded: true });
      expect(result).not.toHaveProperty("metadata.code");
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "allowedDecisions");
      else Object.defineProperty(Object.prototype, "allowedDecisions", previous);
    }
  });
});

describe("remote MCP approvals", () => {
  it("still offers respond on a registered tool named like a remote MCP tool", async () => {
    const studio = await waiting(local({ mode: "always" }, undefined, "mcp:dice/roll"));
    expect(studio.row.tool?.toolName).toBe("mcp:dice/roll");
    expect(studio.row.decisions).toEqual(["approve", "edit", "reject", "respond"]);
    expect((await studio.resolve(respond)).status).toBe(200);
  });

  it("lists approve and reject only for a remote MCP request with a custom reason", async () => {
    const studio = await waiting(remote());
    expect(studio.row).toMatchObject({ tool: { toolName: "mcp:dice/roll" }, input: INPUT, reason: "Reviewer required by dice policy." });
    expect(studio.row.decisions).toEqual(["approve", "reject"]);
  });

  it.each([
    { field: "decision", name: "respond", body: respond },
    { field: "edits", name: "approve with edited arguments", body: { decision: "approve", edits: { sides: 12 } } }
  ])("refuses $name on the remote MCP resolve route without recording it", async ({ field, body }) => {
    const studio = await waiting(remote());
    expect(studio.row.tool?.toolName).toBe("mcp:dice/roll");
    const refused = await studio.resolve(body);
    expect.soft(refused.status).toBe(422);
    expect.soft((await refused.json()).error).toMatchObject({ code: "invalid_decision", details: { field } });
    expect.soft(await studio.list()).toMatchObject([{ id: studio.row.id, status: "pending", resolution: null }]);
    expect.soft((await studio.receipts()).filter((receipt) => receipt.action === "interrupt.resolve")).toEqual([]);
  });
});

it.each([
  { kind: "reject", decisions: ["reject"], refused: [{ decision: "approve" }, respond], accepted: { decision: "reject", reason: "Hold" } },
  { kind: "edit", decisions: ["edit"], refused: [{ decision: "approve" }, { decision: "approve", edits: INPUT },
    { decision: "reject", reason: "Hold" }, respond], accepted: { decision: "approve", edits: { sides: 12 } } }
] as const)("lists and enforces only the kinds allowed by an own $kind-only tool policy", async ({ kind, decisions, refused, accepted }) => {
  const review = local({ mode: "always", allowedDecisions: [kind] });
  const studio = await waiting(review);
  expect.soft(studio.row.decisions).toEqual(decisions);
  for (const body of refused) {
    const response = await studio.resolve(body);
    expect.soft(response.status).toBe(422);
    expect.soft((await response.json()).error).toMatchObject({ code: "invalid_decision", details: { field: "decision", allowed: [kind] } });
    if (response.status !== 422) break;
  }
  expect.soft(await studio.list()).toMatchObject([{ id: studio.row.id, status: "pending", resolution: null }]);
  expect.soft((await studio.receipts()).filter((receipt) => receipt.action === "interrupt.resolve")).toEqual([]);
  expect.soft(await approvalResult(review.trace)).toBeUndefined();
  expect((await studio.resolve(accepted)).status).toBe(200);
  expect(await approvalResult(review.trace)).toMatchObject(kind === "edit" ? { approved: true } : { approved: false });
});

it("exposes a normalized tool policy for clients deciding whether to submit a plain approval", async () => {
  const studio = await waiting(local({ mode: "always", allowedDecisions: ["edit", "edit"] }));
  expect(studio.row).toMatchObject({ allowedDecisions: ["edit"] });
  expect(studio.row).not.toHaveProperty("inputSchema");
});
