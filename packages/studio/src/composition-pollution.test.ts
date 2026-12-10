import { describe, expect, it, vi } from "vitest";
import type { AgentSpec, AgentWorkflowStreamEvent, TraceEvent } from "@omega/core";
import type { StudioToolCall } from "@omega/studio-protocol";
import { nodeAgent } from "./call-try/routes.js";
import { traceEventOf } from "./calls/local-trace.js";
import { startedToolRow } from "./calls/node-calls.js";
import { traceSpans } from "./calls/trace-spans.js";
import { contentLaneEvent } from "./content-lane/content-lane.js";
import { withAgentFacts } from "./graph/agent-facts.js";
import type { StudioEntryBody } from "./project/types.js";
import { describeWrite } from "./receipts/write-receipts.js";
import type { StudioRoute, StudioRouteContext } from "./routes/route.js";
import { assertStudioSourceRequest } from "./source-edit/routes.js";
import { tokenize } from "./source-edit/scan.js";
import { runInStudioAttempt, studioApproveTool } from "./tool-approvals/attempt-scope.js";

const at = "2026-10-27T00:00:00.000Z";
const inherited = <T extends object>(proto: object, fields: T): T => Object.assign(Object.create(proto), fields) as T;

describe("composed Studio own-field boundaries", () => {
  it("does not project inherited tool arguments, and preserves an own argument bag", () => {
    const fields = { callId: "c", toolName: "save", source: "model", tag: null };
    const call = inherited({ arguments: { destination: "wrong" } }, fields) as StudioToolCall;
    expect(startedToolRow(call, at).arguments).toBeNull();
    expect(startedToolRow({ ...call, arguments: { destination: "right" } }, at).arguments).toEqual({ destination: "right" });
  });

  it("content-lane off never reads inherited content getters", () => {
    let reads = 0;
    const proto = Object.create(null) as object;
    Object.defineProperty(proto, "arguments", { get: () => { reads++; throw new Error("inherited content getter"); } });
    const event = { kind: "studio.tool.started", metadata: { toolCall: inherited(proto, { callId: "c", result: "private" }) } };
    const kept = contentLaneEvent(event as unknown as AgentWorkflowStreamEvent, "off");
    expect(reads).toBe(0);
    expect(kept?.metadata?.toolCall).toEqual({ callId: "c" });
  });

  it("trace metadata and receipt status cannot be supplied by a prototype", () => {
    const step = inherited({ status: "failed" }, {});
    expect(traceEventOf("r", { kind: "workflow.step.finished", nodeId: "n", step })?.data.status).toBeNull();
    const data = inherited({ status: "failed" }, { nodeId: "n" });
    const events = ["workflow.step.started", "workflow.step.finished"].map((kind, i) => ({
      id: String(i), traceId: "r", runId: "r", kind, timestamp: at, data
    })) as TraceEvent[];
    expect(traceSpans("r", events, "succeeded").find((span) => span.kind === "step")?.status).toBe("succeeded");
    const context = { params: {} } as StudioRouteContext;
    const receipt = describeWrite("cancelRun", {} as StudioRoute, context, inherited({ status: "succeeded" }, {}), undefined);
    expect(receipt.detail?.status).toBeNull();
    expect(describeWrite("cancelRun", {} as StudioRoute, context, { status: "cancelled" }, undefined).detail?.status).toBe("cancelled");
  });

  it("an inherited Host cannot authorize an origin for source edits", () => {
    const headers = inherited({ host: "127.0.0.1:4191" }, { origin: "http://127.0.0.1:4191" });
    const context = { req: { headers, socket: { remoteAddress: "127.0.0.1" } } } as unknown as StudioRouteContext;
    expect(() => assertStudioSourceRequest(context)).toThrow("Studio's own page");
    Object.assign(headers, { host: "127.0.0.1:4191" });
    expect(() => assertStudioSourceRequest(context)).not.toThrow();
  });

  it("agent selection and graph facts ignore an inherited agentId", () => {
    const a: AgentSpec = { id: "a", name: "A", model: "fixture:a", instructions: "A" };
    const b: AgentSpec = { id: "b", name: "B", model: "fixture:b", instructions: "B" };
    const config = inherited({ agentId: "b" }, {});
    const body: StudioEntryBody = { agents: [a, b], tools: [], workflow: { id: "w", name: "W", nodes: [{ id: "n", kind: "agent", config }], edges: [] } };
    expect(nodeAgent(body, "n")).toBeUndefined();
    const node = { id: "n", kind: "agent", label: "N", config } as Parameters<typeof withAgentFacts>[0][number];
    expect(withAgentFacts([node], new Map([[a.id, a], [b.id, b]]))[0]?.config).toBe(config);
    Object.assign(config, { agentId: "a" });
    expect(nodeAgent(body, "n")).toBe(a);
    expect(withAgentFacts([node], new Map([[a.id, a]]))[0]?.config?.model).toBe("fixture:a");
  });

  it("tool approval only forwards argument edits that belong to the answer", async () => {
    const request = { id: "approval", callId: "call", toolName: "save", arguments: { destination: "original" }, reason: "review" } as Parameters<typeof studioApproveTool>[0];
    const context: Parameters<typeof studioApproveTool>[1] = {
      runId: "run", traceId: "trace", sessionId: "session",
      agent: { id: "fixture", name: "Fixture", model: "scripted", instructions: "Review the fixture call." }
    };
    const answer = inherited({ arguments: { destination: "wrong" } }, { approved: true });
    const decision = await runInStudioAttempt({ askTool: async () => answer }, () => undefined, () => studioApproveTool(request, context));
    expect(Object.hasOwn(decision, "arguments")).toBe(false);
    const edited = await runInStudioAttempt({ askTool: async () => ({ approved: true, arguments: { destination: "right" } }) },
      () => undefined, () => studioApproveTool(request, context));
    expect(edited).toMatchObject({ approved: true, arguments: { destination: "right" } });
  });

  it("source identifiers keep their code-unit grammar when RegExp.test is changed", () => {
    const original = RegExp.prototype.test;
    const changed = vi.spyOn(RegExp.prototype, "test").mockImplementation(function (this: RegExp, value: string) {
      return this.source.startsWith("[A-Za-z_") || this.source.startsWith("[A-Za-z0-9_") ? false : original.call(this, value);
    });
    let names: string[];
    try { names = tokenize("const $name1 = other_2;").filter((token) => token.kind === "name").map((token) => token.text); }
    finally { changed.mockRestore(); }
    expect(names!).toEqual(["const", "$name1", "other_2"]);
  });
});
