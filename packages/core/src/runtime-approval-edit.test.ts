import { afterEach, describe, expect, it } from "vitest";
import { EDITED_CALL_NOTE } from "./approval-arguments.js";
import { OmegaRuntime, type OmegaRuntimeRunOptions, type RuntimePendingToolTurn } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { registerTraceEventDetailConsumer, traceEventDetail } from "./trace-detail.js";
import type {
  AgentSpec,
  JsonObject,
  ModelRequest,
  ModelResponse,
  ToolApprovalDecision,
  ToolApprovalRequest
} from "./types.js";

// Approve with edits: an `approveTool` decision may carry other arguments. The runtime checks them
// against the tool's input schema again, runs the call with them, tells the model, and traces the
// edit by key (values go to the content side table only).

const agent: AgentSpec = {
  id: "release-bot",
  name: "Release bot",
  model: "scripted",
  instructions: "Deploy what you are asked to.",
  tools: ["deploy"],
  sandbox: { mode: "none" }
};

const deployCall = (): ModelResponse => ({
  content: "",
  toolCalls: [{ id: "call-1", name: "deploy", arguments: { version: "2.4.0", environment: "prod" } }]
});

function fixture(
  approveTool: (request: ToolApprovalRequest) => ToolApprovalDecision,
  options: { readonly validateToolInput?: boolean; readonly authorized?: JsonObject[]; readonly resumed?: boolean; readonly redactTo?: JsonObject } = {}
) {
  const ran: JsonObject[] = [];
  const requests: ModelRequest[] = [];
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register({
      id: "scripted",
      supports: ["text"],
      async generate(request) {
        requests.push(request);
        // A resumed turn continues the saved tool call, so its first model call is the answer.
        return requests.length === 1 && options.resumed !== true ? deployCall() : { content: "Done." };
      }
    }),
    tools: new ToolRegistry({ validateInput: options.validateToolInput !== false }).register({
      name: "deploy",
      description: "Deploy a version to an environment.",
      inputSchema: {
        type: "object",
        properties: {
          version: { type: "string" },
          environment: { type: "string", enum: ["staging", "prod"] }
        },
        required: ["version", "environment"],
        additionalProperties: false
      },
      annotations: { approval: { mode: "always" } },
      execute(input) {
        const { callId: _callId, ...args } = input as JsonObject;
        ran.push(args);
        return { deployed: true };
      }
    }),
    trace,
    maxTurns: 4,
    approveTool,
    ...(options.authorized !== undefined
      ? {
          preActionAuthorizer: {
            authorize: ({ arguments: args }: { arguments: JsonObject }) => {
              options.authorized!.push(args);
              return { allowed: true };
            }
          }
        }
      : {}),
    ...(options.redactTo !== undefined
      ? {
          guardrailChecks: [
            { id: "scrub", stages: ["tool_call" as const], check: () => ({ action: "redact" as const, text: JSON.stringify(options.redactTo) }) }
          ]
        }
      : {})
  });
  const toolMessage = (index: number) =>
    requests[index]?.messages.find((message) => message.role === "tool")?.content;
  const runWith = (runOptions: OmegaRuntimeRunOptions) => runtime.run(
    options.redactTo === undefined ? agent : { ...agent, guardrails: [{ id: "scrub", description: "Scrub.", severity: "block" }] },
    { input: "Deploy 2.4.0 to prod." },
    runOptions
  );
  return { ran, trace, requests, toolMessage, run: () => runWith({}), runWith };
}

const toStaging: (request: ToolApprovalRequest) => ToolApprovalDecision = (request) => ({
  approved: true,
  arguments: { ...request.arguments, environment: "staging" },
  reason: "Prod is frozen; staging instead.",
  reviewerId: "ops-lead"
});

let release: (() => void) | undefined;
afterEach(() => {
  release?.();
  release = undefined;
});

describe("approve with edited arguments", () => {
  it("runs the call with the approver's arguments and tells the model", async () => {
    const f = fixture(toStaging);
    const result = await f.run();
    expect(f.ran).toEqual([{ version: "2.4.0", environment: "staging" }]);
    expect(result.toolResults[0]).toMatchObject({ ok: true, content: { deployed: true } });
    expect(result.toolResults[0]!.metadata?.["approval"]).toEqual({
      required: true,
      approved: true,
      argumentsEdited: true,
      changedArgumentKeys: ["environment"],
      reviewerId: "ops-lead"
    });
    expect(JSON.parse(String(f.toolMessage(1)))).toEqual({
      approval: "edited",
      note: EDITED_CALL_NOTE,
      reason: "Prod is frozen; staging instead.",
      arguments: { version: "2.4.0", environment: "staging" },
      result: { deployed: true }
    });
  });

  it("records the edit by key in the trace, and both argument sets in the content side table", async () => {
    release = registerTraceEventDetailConsumer();
    const f = fixture(toStaging);
    await f.run();
    const resolved = f.trace.events.find((event) => event.kind === "tool.approval.resolved")!;
    expect(resolved.data).toMatchObject({
      approved: true,
      argumentsEdited: true,
      changedArgumentKeys: ["environment"],
      reviewerId: "ops-lead"
    });
    expect(JSON.stringify(resolved.data)).not.toContain('"staging"');
    expect(traceEventDetail(resolved)).toEqual({
      originalArguments: { version: "2.4.0", environment: "prod" },
      arguments: { version: "2.4.0", environment: "staging" }
    });
    const started = f.trace.events.find((event) => event.kind === "tool.started")!;
    expect(traceEventDetail(started)).toMatchObject({
      arguments: { version: "2.4.0", environment: "staging" },
      originalArguments: { version: "2.4.0", environment: "prod" }
    });
    const finished = f.trace.events.find((event) => event.kind === "tool.finished")!;
    expect(finished.data).toMatchObject({ ok: true, approval: { argumentsEdited: true } });
  });

  it("refuses edited arguments that fail the tool's schema, and never runs the body", async () => {
    const f = fixture((request) => ({ approved: true, arguments: { ...request.arguments, environment: "dev" } }));
    const result = await f.run();
    expect(f.ran).toEqual([]);
    expect(result.toolResults[0]).toMatchObject({ ok: false, metadata: { approval: { required: true, approved: false } } });
    expect(result.toolResults[0]!.error).toMatch(/^The approver's edited arguments do not match the tool's input schema: input\.environment/);
    const resolved = f.trace.events.find((event) => event.kind === "tool.approval.resolved")!;
    expect(resolved.data).toMatchObject({ approved: false, argumentsEdited: true, editRejected: true });
  });

  it("checks an edit against the schema even when the run does not validate tool input", async () => {
    const f = fixture((request) => ({ approved: true, arguments: { ...request.arguments, force: true } }), {
      validateToolInput: false
    });
    const result = await f.run();
    expect(f.ran).toEqual([]);
    expect(result.toolResults[0]!.ok).toBe(false);
  });

  it("treats arguments equal to the model's as no edit", async () => {
    const f = fixture((request) => ({ approved: true, arguments: { environment: "prod", version: "2.4.0" }, reviewerId: "x" }));
    const result = await f.run();
    expect(f.ran).toEqual([{ version: "2.4.0", environment: "prod" }]);
    expect(result.toolResults[0]!.metadata?.["approval"]).toBeUndefined();
    expect(JSON.parse(String(f.toolMessage(1)))).toEqual({ deployed: true });
  });

  it("gives the handler a copy of the arguments, so changing them in place is no edit", async () => {
    const f = fixture(
      (request) => {
        request.arguments["environment"] = "dev";
        return { approved: true };
      },
      { validateToolInput: false }
    );
    const result = await f.run();
    expect(f.ran).toEqual([{ version: "2.4.0", environment: "prod" }]);
    const assistant = f.requests[1]!.messages.find((message) => message.role === "assistant" && message.toolCalls?.length);
    expect(assistant!.toolCalls![0]!.arguments).toEqual({ version: "2.4.0", environment: "prod" });
    expect(JSON.parse(String(f.toolMessage(1)))).toEqual({ deployed: true });
    expect(result.toolResults[0]!.metadata?.["approval"]).toBeUndefined();
    const resolved = f.trace.events.find((event) => event.kind === "tool.approval.resolved")!;
    expect(resolved.data["argumentsEdited"]).toBeUndefined();
  });

  it("checks a handler's changed copy like any edit when it returns it as arguments", async () => {
    const f = fixture(
      (request) => {
        request.arguments["environment"] = "dev";
        return { approved: true, arguments: request.arguments };
      },
      { validateToolInput: false }
    );
    const result = await f.run();
    expect(f.ran).toEqual([]);
    expect(result.toolResults[0]!.error).toMatch(/^The approver's edited arguments do not match the tool's input schema: input\.environment/);
    const resolved = f.trace.events.find((event) => event.kind === "tool.approval.resolved")!;
    expect(resolved.data).toMatchObject({ approved: false, argumentsEdited: true, editRejected: true });
  });

  it("ignores arguments on a refusal", async () => {
    const f = fixture((request) => ({ approved: false, reason: "No.", arguments: { ...request.arguments, environment: "staging" } }));
    const result = await f.run();
    expect(f.ran).toEqual([]);
    expect(result.toolResults[0]!.error).toBe("No.");
    const resolved = f.trace.events.find((event) => event.kind === "tool.approval.resolved")!;
    expect(resolved.data["argumentsEdited"]).toBeUndefined();
  });

  it("applies an edit given when a paused turn is resumed with pendingToolTurn", async () => {
    let saved: RuntimePendingToolTurn | undefined;
    const paused = fixture(() => {
      throw new Error("Waiting for a person.");
    });
    const runtimeOptions = {
      onToolApprovalPending: ({ index, messages }: RuntimePendingToolTurn) => {
        saved = { index, messages };
      }
    };
    await expect(paused.runWith(runtimeOptions)).rejects.toThrow("Waiting for a person.");
    expect(paused.ran).toEqual([]);
    expect(saved).toBeDefined();

    const resumed = fixture(toStaging, { resumed: true });
    const result = await resumed.runWith({ pendingToolTurn: saved! });
    expect(resumed.ran).toEqual([{ version: "2.4.0", environment: "staging" }]);
    expect(result.toolResults[0]!.metadata?.["approval"]).toMatchObject({ argumentsEdited: true });
  });

  it("gives onToolResult the call that ran, and leaves the model's message as the model wrote it", async () => {
    const f = fixture(toStaging);
    const answered: unknown[] = [];
    await f.runWith({ onToolResult: (_result, { call }) => { answered.push(call); } });
    expect(answered).toEqual([{ id: "call-1", name: "deploy", arguments: { version: "2.4.0", environment: "staging" } }]);
    const assistant = f.requests[1]!.messages.find((message) => message.toolCalls !== undefined)!;
    expect(assistant.toolCalls).toEqual(deployCall().toolCalls);
  });

  it("gives onToolResult the model's own call when it was approved as it is", async () => {
    const f = fixture((request) => ({ approved: true, arguments: { ...request.arguments } }));
    const answered: unknown[] = [];
    await f.runWith({ onToolResult: (_result, { call }) => { answered.push(call); } });
    expect(answered).toEqual(deployCall().toolCalls);
  });

  it("gives onToolResult the edited call as a guardrail redacted it, which is how it ran", async () => {
    const redactTo = { version: "[redacted]", environment: "staging" };
    const f = fixture(toStaging, { redactTo });
    const answered: unknown[] = [];
    await f.runWith({ onToolResult: (_result, { call }) => { answered.push(call); } });
    expect(f.ran).toEqual([redactTo]);
    expect(answered).toEqual([{ id: "call-1", name: "deploy", arguments: redactTo }]);
  });

  it("gives onToolResult the model's own call when only a guardrail changed it", async () => {
    const redactTo = { version: "[redacted]", environment: "prod" };
    const f = fixture(() => ({ approved: true }), { redactTo });
    const answered: unknown[] = [];
    await f.runWith({ onToolResult: (_result, { call }) => { answered.push(call); } });
    expect(f.ran).toEqual([redactTo]);
    expect(answered).toEqual(deployCall().toolCalls);
  });

  it("sends the edited call through the pre-action authorizer", async () => {
    const authorized: JsonObject[] = [];
    const f = fixture(toStaging, { authorized });
    await f.run();
    expect(authorized).toEqual([{ version: "2.4.0", environment: "staging" }]);
  });
});
