// Tool call shapes: tags from annotations, the tool call event parser and its JSON Schema, and edited arguments.
import type { StudioToolAnnotationHints } from "./calls.js";
import { describe, expect, it } from "vitest";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";
import { parseStudioInterruptResolveRequest } from "./interrupt.js";
import {
  isStudioAskOutcome, isStudioModelCallEventKind, isStudioToolCallEventKind, parseStudioToolCallEvent, STUDIO_CONTENT_LANES, STUDIO_MODEL_CALL_EVENT_KIND,
  studioToolTag
} from "./calls.js";

const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const event = {
  kind: "studio.tool.finished", timestamp: "2026-10-13T10:00:00.000Z", workflowId: "support-tools", workflowRunId: "workflow_run_1",
  traceId: "trace_1", nodeId: "assist", nodeKind: "agent",
  metadata: { toolCall: { callId: "call_write_1", toolName: "write_file", source: "model", tag: "destructive", ok: false, error: "Rejected", durationMs: 4 } }
};

describe("tool calls in the protocol", () => {
  it("reads a tag from annotations: destructive, read-only, writes, or none", () => {
    expect(studioToolTag({ destructive: true, readOnly: true })).toBe("destructive");
    expect(studioToolTag({ readOnly: true })).toBe("read-only");
    expect(studioToolTag({ readOnly: false })).toBe("writes");
    expect(studioToolTag({})).toBeNull();
    expect(studioToolTag(undefined)).toBeNull();
  });

  it("reads only the annotations' own fields: an inherited readOnly or destructive gives no tag (no-proto-reads, RL 1373)", () => {
    expect(studioToolTag(Object.create({ readOnly: true, destructive: true }) as StudioToolAnnotationHints)).toBeNull();
    expect(studioToolTag(Object.create({ readOnly: false }) as StudioToolAnnotationHints)).toBeNull();
    const own = Object.assign(Object.create({ destructive: true }) as StudioToolAnnotationHints, { readOnly: true });
    expect(studioToolTag(own)).toBe("read-only");
  });

  it("returns an own destructive tag without invoking the own readOnly getter", () => {
    const reads: string[] = [];
    expect(studioToolTag({
      get destructive() { reads.push("destructive"); return true; },
      get readOnly(): boolean { reads.push("readOnly"); throw new Error("must not read"); }
    })).toBe("destructive");
    expect(reads).toEqual(["destructive"]);
  });

  it.each([[true, "read-only"], [false, "writes"]] as const)("reads needed own getters once in order for readOnly=%s", (readOnly, tag) => {
    const reads: string[] = [];
    expect(studioToolTag({
      get destructive() { reads.push("destructive"); return false; },
      get readOnly() { reads.push("readOnly"); return readOnly; }
    })).toBe(tag);
    expect(reads).toEqual(["destructive", "readOnly"]);
  });

  it.each(["destructive", "readOnly"] as const)("preserves the %s getter's error identity and stops reading", (field) => {
    const failure = new Error("annotation failed");
    const reads: string[] = [];
    let caught: unknown;
    try {
      studioToolTag({
        get destructive() { reads.push("destructive"); if (field === "destructive") throw failure; return false; },
        get readOnly(): boolean { reads.push("readOnly"); throw failure; }
      });
    } catch (error) { caught = error; }
    expect(caught).toBe(failure);
    expect(reads).toEqual(field === "destructive" ? ["destructive"] : ["destructive", "readOnly"]);
  });

  it.each([
    [{ destructive: false, readOnly: true }, "read-only"],
    [{ destructive: false, readOnly: false }, "writes"],
    [{ destructive: false }, "writes"],
    [{ destructive: true, readOnly: false }, "destructive"]
  ] as const)("preserves own false/true precedence for %j", (hints, tag) => {
    expect(studioToolTag(hints)).toBe(tag);
  });

  it("never reads Object.prototype data or accessors, while own annotations still count", () => {
    const saved = ["destructive", "readOnly"].map((key) => [key, Object.getOwnPropertyDescriptor(Object.prototype, key)] as const);
    let reads = 0;
    let answers: unknown[] = [];
    try {
      Object.defineProperty(Object.prototype, "destructive", { configurable: true, value: true });
      Object.defineProperty(Object.prototype, "readOnly", { configurable: true, value: true });
      answers = [studioToolTag({}), studioToolTag({ readOnly: false }), studioToolTag({ readOnly: true })];
      for (const [key] of saved) Object.defineProperty(Object.prototype, key, {
        configurable: true, get() { reads += 1; throw new Error("Object.prototype getter"); }
      });
      answers.push(studioToolTag({}), studioToolTag({ destructive: true }));
    } finally {
      for (const [key, descriptor] of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, key);
        else Object.defineProperty(Object.prototype, key, descriptor);
      }
    }
    expect(answers).toEqual([null, "writes", "read-only", null, "destructive"]);
    expect(reads).toBe(0);
  });

  it("parses a tool call event, which also fits its JSON Schema; a malformed one is refused by both", () => {
    expect(isStudioToolCallEventKind(event.kind)).toBe(true);
    expect(parseStudioToolCallEvent(event).metadata.toolCall.callId).toBe("call_write_1");
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioToolCallEvent" }, event, document)).toEqual([]);
    const broken = { ...event, metadata: { toolCall: { ...event.metadata.toolCall, source: "elsewhere" } } };
    expect(() => parseStudioToolCallEvent(broken)).toThrow(/metadata.toolCall/);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioToolCallEvent" }, broken, document)).not.toEqual([]);
    expect(isStudioToolCallEventKind("workflow.step.started")).toBe(false);
  });

  it("a started call says when the person who approved it changed its arguments; any other value than true is refused by both", () => {
    const started = (fields: object) => ({
      ...event, kind: "studio.tool.started",
      metadata: { toolCall: { callId: "call_write_1", toolName: "write_file", source: "model", tag: null, arguments: { path: "a.md" }, approval: { reviewerId: "local", reason: null }, ...fields } }
    });
    const schema = STUDIO_COMPONENT_SCHEMAS.StudioToolCallEvent!;
    for (const good of [started({}), started({ argumentsEdited: true })]) {
      expect(parseStudioToolCallEvent(good)).toEqual(good);
      expect(validateStudioJsonSchema(schema, good, document)).toEqual([]);
    }
    for (const argumentsEdited of [false, "yes", null]) {
      expect(() => parseStudioToolCallEvent(started({ argumentsEdited }))).toThrow(/argumentsEdited/);
      expect(validateStudioJsonSchema(schema, started({ argumentsEdited }), document)).not.toEqual([]);
    }
  });

  it("a resolve request may carry edits, which must be a JSON object", () => {
    expect(parseStudioInterruptResolveRequest({ decision: "approve", edits: { path: "a.txt" } }).edits).toEqual({ path: "a.txt" });
    expect(() => parseStudioInterruptResolveRequest({ decision: "approve", edits: "a.txt" })).toThrow(/edits must be a JSON object/);
  });

  it("a model call event fits its schema with its prompt and reply, and on the off content lane with none; usage may be null", () => {
    const call = {
      callId: "model_run_1_0", model: "fn", turn: 0, startedAt: "2026-10-13T10:00:00.000Z", durationMs: 4, costUsd: null,
      usage: { inputTokens: 32, outputTokens: 9, totalTokens: 41 }, toolCalls: [{ id: "call_write_1", name: "write_file" }],
      content: { promptSource: "step-input", prompt: [{ role: "system", content: "Help." }, { role: "user", content: "go" }], response: "" }
    };
    const called = { ...event, kind: STUDIO_MODEL_CALL_EVENT_KIND, metadata: { modelCall: call } };
    const ref = { $ref: "#/components/schemas/StudioModelCallEvent" };
    expect(validateStudioJsonSchema(ref, called, document)).toEqual([]);
    expect(validateStudioJsonSchema(ref, { ...called, metadata: { modelCall: { ...call, content: null, usage: null } } }, document)).toEqual([]);
    expect(validateStudioJsonSchema(ref, { ...called, metadata: { modelCall: { ...call, content: { prompt: [] } } } }, document)).not.toEqual([]);
    expect(isStudioModelCallEventKind("studio.model.called")).toBe(true);
    expect(STUDIO_CONTENT_LANES).toEqual(["local", "off"]);
  });

  // Inherited data cannot make an ask outcome pass (it needs exactly its eight own keys), but an inherited getter on any
  // of its fields ran, and could throw, before that key check refused an outcome without the own field.
  const outcome = { status: "done", code: null, agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: 2, runId: "run_1", open: false };
  const askCall = (ask: unknown) => ({ ...event, metadata: { toolCall: { ...event.metadata.toolCall, toolName: "ask_agent", ask } } });
  const withPrototypeGetter = (key: string, check: () => unknown[]) => {
    const saved = Object.getOwnPropertyDescriptor(Object.prototype, key);
    let reads = 0;
    try {
      Object.defineProperty(Object.prototype, key, { configurable: true, get() { reads += 1; throw new Error(`Object.prototype ${key} getter`); } });
      return { answers: check(), reads };
    } finally {
      if (saved === undefined) Reflect.deleteProperty(Object.prototype, key);
      else Object.defineProperty(Object.prototype, key, saved);
    }
  };
  const refusal = (ask: unknown) => { try { parseStudioToolCallEvent(askCall(ask)); return "parsed"; } catch (error) { return error instanceof Error ? error.message : error; } };

  it("an ask outcome's status is read only when own: an Object.prototype status getter is never run", () => {
    const { status: _status, ...noStatus } = outcome;
    const seen = withPrototypeGetter("status", () => [isStudioAskOutcome({}), isStudioAskOutcome(noStatus), refusal(noStatus), isStudioAskOutcome(outcome),
      parseStudioToolCallEvent(askCall(outcome)).metadata.toolCall.ask]);
    expect(seen).toEqual({ answers: [false, false, expect.stringContaining("toolCall.ask must be an ask outcome"), true, outcome], reads: 0 });
  });

  it("an ask outcome's agentId is read only when own: an Object.prototype agentId getter is never run", () => {
    const { agentId: _agentId, ...noAgentId } = outcome;
    const seen = withPrototypeGetter("agentId", () => [isStudioAskOutcome(noAgentId), refusal(noAgentId), isStudioAskOutcome({ ...outcome, agentId: null }),
      parseStudioToolCallEvent(askCall(outcome)).metadata.toolCall.ask]);
    expect(seen).toEqual({ answers: [false, expect.stringContaining("toolCall.ask must be an ask outcome"), true, outcome], reads: 0 });
  });

  it("an ask outcome missing any one of its fields is refused before a field is read: no Object.prototype getter runs", () => {
    for (const key of Object.keys(outcome)) {
      const missing: Record<string, unknown> = { ...outcome };
      delete missing[key];
      expect(withPrototypeGetter(key, () => [isStudioAskOutcome(missing), isStudioAskOutcome(outcome)])).toEqual({ answers: [false, true], reads: 0 });
    }
  });

  it("a timed-out ask a later call collected carries collectedBy (call id, wait in ms); a malformed one is refused by the parser and the schema", () => {
    const collected = { ...outcome, status: "timed_out", open: false, collectedBy: { callId: "call-4", afterMs: 3000 } };
    const schema = { $ref: "#/components/schemas/StudioAskOutcome" };
    expect(isStudioAskOutcome(collected)).toBe(true);
    expect(parseStudioToolCallEvent(askCall(collected)).metadata.toolCall.ask).toEqual(collected);
    expect(validateStudioJsonSchema(schema, collected, document)).toEqual([]);
    for (const collectedBy of [{ callId: "", afterMs: 1 }, { callId: "call-4" }, { callId: "call-4", afterMs: -1 }, { callId: "call-4", afterMs: 1, extra: 1 }, null, "call-4"]) {
      expect(isStudioAskOutcome({ ...collected, collectedBy })).toBe(false);
      expect(validateStudioJsonSchema(schema, { ...collected, collectedBy }, document)).not.toEqual([]);
    }
  });
});
