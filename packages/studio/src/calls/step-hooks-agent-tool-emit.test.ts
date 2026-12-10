import { spawnSync } from "node:child_process";
import {
  agent, createAgentTool, createOmega, defineWorkflow, inputStep, NoopSandbox, toolStep, ToolRegistry,
  type RunOutput, type WorkflowToolNodeHookContext
} from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { STUDIO_MODEL_CALL_EVENT_KIND } from "@omega/studio-protocol";
import { expect, it, vi } from "vitest";
import { runStudioAttempt } from "../runs/executor.js";
import { studioCallStepHooks } from "./step-hooks.js";

function fixture() {
  const model = scriptedModel({ id: "delegate-model", turns: ["Child answered."] });
  const selectOutput = vi.fn((output: RunOutput) => String(output.content));
  const child = agent({ id: "child", name: "Child", model: model.id, instructions: "Answer.", memory: false });
  const delegate = createAgentTool({
    name: "ask_child", description: "Ask the child to answer.", agent: child,
    options: { providers: [model], autoTracing: false },
    inputSchema: { type: "object", properties: {} }, mapInput: () => "Please answer.", selectOutput
  });
  const workflow = defineWorkflow({ id: "delegate", name: "Delegate", steps: [
    inputStep("input"), toolStep("delegate", delegate, { arguments: {} })
  ] });
  const emitError = new Error("Studio could not record the child model call.");
  return { model, selectOutput, delegate, workflow, emitError };
}

function toolContext({ delegate, workflow }: ReturnType<typeof fixture>): WorkflowToolNodeHookContext {
  return {
    workflow: workflow.workflow, node: workflow.workflow.nodes.find((node) => node.id === "delegate")!,
    workflowRunId: "workflow-run", traceId: "trace", input: { input: "Ask the child." }, nodeInput: "Ask the child.",
    toolName: delegate.name, callId: "delegate-call", arguments: {}, tool: delegate
  };
}

function runTool({ delegate }: ReturnType<typeof fixture>, ctx: WorkflowToolNodeHookContext) {
  return new ToolRegistry().register(delegate).execute(delegate.name, { callId: ctx.callId }, {
    runId: ctx.workflowRunId, traceId: ctx.traceId, sessionId: "session",
    agent: { id: "parent", name: "Parent", model: "parent-model", instructions: "Delegate." },
    sandbox: new NoopSandbox(), remember: async () => { throw new Error("Unexpected parent memory write."); }, learn: async () => undefined
  });
}

it("keeps an agent-tool child successful and rejects the step's next send with the original emit error", async () => {
  const f = fixture();
  const { delegate, emitError } = f;
  const ctx = toolContext(f);
  const failedChildEmits: unknown[] = [];
  const hooks = studioCallStepHooks({ toolOf: () => delegate, emit: async (event) => {
    if (String(event.kind) !== STUDIO_MODEL_CALL_EVENT_KIND) return;
    failedChildEmits.push(event.metadata?.parentToolCallId);
    throw emitError;
  } });

  await hooks.runWithAgentToolCalls(async () => {
    await hooks.beforeToolNode!(ctx);
    const result = await runTool(f, ctx);
    expect(failedChildEmits).toEqual([ctx.callId]);
    await expect(hooks.afterToolNode!(ctx, result, { arguments: {}, supplied: false })).rejects.toBe(emitError);
    expect(result).toMatchObject({ ok: true, content: "Child answered." });
  });
});

it("fails the Studio attempt with the original emit error without failing the agent tool's child run", async () => {
  const { model, selectOutput, workflow, emitError } = fixture();
  const app = createOmega({ autoTracing: false });
  const recordChildCall = vi.fn(async () => { throw emitError; });
  const attempt = runStudioAttempt({ workflow: workflow.workflow, definition: workflow, app }, {
    input: { input: "Ask the child." },
    onEvent: async (event) => {
      if (String(event.kind) === STUDIO_MODEL_CALL_EVENT_KIND && typeof event.metadata?.parentToolCallId === "string") {
        await recordChildCall();
      }
    }
  });

  await expect(attempt).rejects.toBe(emitError);
  expect(recordChildCall).toHaveBeenCalledOnce();
  expect(model.calls).toBe(1);
  expect(selectOutput).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: "Child answered." }));
});

it("keeps the application error primary and attaches the recorded child observer error as its cause", async () => {
  const f = fixture();
  const ctx = toolContext(f);
  const appError = new Error("The application could not finish the step.");
  const recordChildCall = vi.fn(async () => { throw f.emitError; });
  const hooks = studioCallStepHooks({ toolOf: () => f.delegate, emit: async (event) => {
    if (String(event.kind) === STUDIO_MODEL_CALL_EVENT_KIND && event.metadata?.parentToolCallId === ctx.callId) {
      await recordChildCall();
    }
  } });

  const attempt = hooks.runWithAgentToolCalls(async () => {
    await hooks.beforeToolNode!(ctx);
    expect(await runTool(f, ctx)).toMatchObject({ ok: true, content: "Child answered." });
    // The application's error reaches the caller before there is another step send to report the emit failure.
    throw appError;
  });
  await expect(attempt).rejects.toBe(appError);
  expect(recordChildCall).toHaveBeenCalledOnce();
  expect(appError.cause).toBe(f.emitError);
});

it("reports a secondary emit failure without putting the error or its payload on stderr", () => {
  const hooksUrl = new URL("./step-hooks.ts", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { studioCallStepHooks } from ${JSON.stringify(hooksUrl)};
    const primaryCause = new Error("Application cause");
    const primary = new Error("Application error", { cause: primaryCause });
    const emitError = Object.assign(new Error("emit-message-sentinel", { cause: new Error("emit-cause-sentinel") }), {
      failedPayload: { authorization: "emit-payload-sentinel" }
    });
    const hooks = studioCallStepHooks({ toolOf: () => undefined, emit: async () => { throw emitError; } });
    const ctx = { workflow: { id: "wf" }, node: { id: "tool", kind: "tool" }, workflowRunId: "run",
      traceId: "trace", callId: "call", toolName: "tool", arguments: {} };
    await assert.rejects(hooks.runWithAgentToolCalls(async () => {
      await assert.rejects(hooks.beforeToolNode(ctx), (error) => error === emitError);
      throw primary;
    }), (error) => error === primary);
    assert.equal(primary.cause, primaryCause);
  `], { encoding: "utf8", timeout: 25_000, env: { ...process.env, NODE_DEBUG: "omega-studio" } });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain("Studio event emission also failed");
  expect(result.stderr).not.toMatch(/emit-(?:message|cause|payload)-sentinel/);
}, 30_000);
