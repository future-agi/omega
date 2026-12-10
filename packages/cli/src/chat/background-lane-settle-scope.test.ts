// SEC-3 follow-up: the settle hook of a lane runs outside the lane, so a foreground turn it starts is the operator's own.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type JsonValue,
  type ToolDefinition,
} from "@omega/core";
import { createBackgroundContinueTool } from "./background-continue-tool.js";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import { readFixtureTool, CODER, RESEARCHER, ScriptedProvider, settle, type ScriptStep } from "./lane-runtime-fixture.test-helper.js";
import { insideBackgroundLane } from "./reduced-run-stop.js";
import { laneAwareConfirm } from "./lane-approval-origin.js";
import { SchedulerService } from "./scheduler.js";

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function plainDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "lane-settle-scope-"));
  cleanups.push(dir);
  return dir;
}

async function fixture(steps: ScriptStep[], extra: { onTaskSettled?: Parameters<typeof createChatBackgroundRuntime>[0]["onTaskSettled"] } = {}) {
  const provider = new ScriptedProvider(steps);
  const forwarded: Array<{ readonly id: string; readonly message: string }> = [];
  const continueTool = createBackgroundContinueTool((request) => {
    forwarded.push(request);
    return { ok: true, mode: "continued", id: request.id, status: "running" } as JsonValue;
  });
  const tools: ToolDefinition[] = [readFixtureTool(), continueTool];
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [provider], memory, tools, approveTool: async () => ({ approved: true, reason: "probe approves all" }) });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: provider.id, tools: tools.map((t) => t.name) };
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "s", workspaceId: "p" },
    metadata: { chatSessionId: "s", projectId: "p" },
  });
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app, provider, memory, tools,
    io: { stdout: { write: () => true } as unknown as NodeJS.WritableStream },
    isTty: false, json: false, sessionStore, sessionRecord, sessionId: "s", projectId: "p",
    workspaceRoot: plainDir(), getAgentSpec: () => agent, getHistory: () => [], approvedCommandPrefixes: () => [],
    permissionMode: () => "full-access", maxRetries: 0, sleep: async () => {}, subagents: [RESEARCHER, CODER],
    ...(extra.onTaskSettled !== undefined ? { onTaskSettled: extra.onTaskSettled } : {}),
  });
  return { runtime, forwarded, continueTool, app, agent, provider };
}

describe("a lane's settle hook runs outside the lane (SEC-3 follow-up)", () => {
  it("a foreground turn a lane's settle event starts (scheduled on-event background:done) can continue a lane", async () => {
    const seen: Array<{ readonly insideLane: boolean; readonly result: unknown }> = [];
    let continueToolRef: ToolDefinition | undefined;
    const fired: Promise<unknown>[] = [];
    // The live controller wires onTaskSettled -> scheduler.fireEvent(name) -> run(task) -> controller.submit(prompt),
    // all synchronous; the scheduled prompt's turn then calls continue_background_task.
    const scheduler = new SchedulerService({
      now: () => 0,
      run: (task) => {
        fired.push((async () => {
          const result = await continueToolRef!.execute({ id: "bg-1", message: task.prompt }, {} as Parameters<ToolDefinition["execute"]>[1]);
          seen.push({ insideLane: insideBackgroundLane(), result });
        })());
      },
    });
    scheduler.add({ prompt: "continue bg-1 with the review notes", trigger: { kind: "event", event: "background:done" } });
    const { runtime, forwarded, continueTool } = await fixture([() => ({ content: "lane artifact" })], {
      onTaskSettled: (event) => { for (const name of event.eventNames) scheduler.fireEvent(name); },
    });
    continueToolRef = continueTool;
    await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "look" });
    await settle(runtime);
    await Promise.all(fired);
    expect(seen.map((entry) => entry.insideLane)).toEqual([false]);
    expect(forwarded).toEqual([{ id: "bg-1", message: "continue bg-1 with the review notes" }]);
  });

  it("the settle hook sees neither the lane marker nor a lane approval origin", async () => {
    const observed: Array<{ readonly insideLane: boolean; readonly origin: string | undefined }> = [];
    const { runtime } = await fixture([() => ({ content: "lane artifact" })], {
      onTaskSettled: () => {
        const insideLane = insideBackgroundLane();
        void laneAwareConfirm(async (request) => { observed.push({ insideLane, origin: request.origin }); return false; })({ command: "fg", risk: "low" });
      },
    });
    await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "look" });
    await settle(runtime);
    expect(observed).toEqual([{ insideLane: false, origin: undefined }]);
  });
});
