import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { InMemoryTraceSink, type ToolDefinition, type TraceEvent } from "@omega/core";
import { chatAgent } from "../agent-runtime.js";
import { createTrajectDbBridge } from "../trajectdb-bridge.js";
import { CHAT_TRACE_SINK_MAX_EVENTS, perTurnTraceSink } from "../turn-trace-sink.js";
import { resolveChatToolSurface, chatToolSurfaceVisibleTools } from "../tool-surface.js";
import { applyTuiEvent, initialTuiState, MAX_SETTLED_TOOL_CARD_CHARS } from "./state.js";

function makeTraceEvent(turn: number, idx: number): TraceEvent {
  return {
    id: `ev-${turn}-${idx}`,
    runId: `run-${turn}`,
    traceId: `trace-${turn}`,
    kind: "span.custom",
    timestamp: new Date().toISOString(),
    data: { turn, payload: "x".repeat(512) }
  };
}

function stubTool(name: string): ToolDefinition {
  return {
    name,
    description: `Execute ${name} in the workspace.`,
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, query: { type: "string" } },
      additionalProperties: false
    },
    execute: async () => "ok"
  };
}

describe("TUI memory bounds, trivial-turn prompt budget, and TrajectDB user isolation", () => {
  it("caps trace sinks across 200 turns at CHAT_TRACE_SINK_MAX_EVENTS and preserves current turn /why events after eviction", () => {
    const shared = new InMemoryTraceSink({ maxEvents: CHAT_TRACE_SINK_MAX_EVENTS });
    for (let turn = 1; turn <= 200; turn += 1) {
      const start = shared.events.length;
      const anchor = shared.events.at(-1);
      for (let i = 0; i < 8; i += 1) {
        shared.record(makeTraceEvent(turn, i));
      }
      const turnSlice = perTurnTraceSink(shared, start, { anchor, traceId: `trace-${turn}` });
      expect(turnSlice.events.length).toBeGreaterThanOrEqual(8);
      expect(turnSlice.events.length).toBeLessThanOrEqual(CHAT_TRACE_SINK_MAX_EVENTS);
      expect(turnSlice.events.some((e) => e.traceId === `trace-${turn}`)).toBe(true);
    }
    expect(shared.events.length).toBeLessThanOrEqual(CHAT_TRACE_SINK_MAX_EVENTS);
  });

  it("searches trajectories older than the 200-record in-memory cache without silent truncation", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-traject-200-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-traject-200-ws-"));
    try {
      const env = { ...process.env, OMEGA_HOME: home };
      const bridge = createTrajectDbBridge({ workspaceRoot: workspace, env, autoDetect: false });
      await bridge.recordTurn({
        workspace,
        goal: "needle-ancient-zebra-migration fix database index",
        model: "local-model",
        status: "completed",
        lessons: ["needle-ancient-zebra-migration lesson"]
      });
      for (let i = 0; i < 210; i += 1) {
        await bridge.recordTurn({
          workspace,
          goal: `routine task number ${i}`,
          model: "local-model",
          status: "completed"
        });
      }
      expect(bridge.getStatus().totalTrajectories).toBe(211);
      const hits = await bridge.search("needle-ancient-zebra-migration", { limit: 5 });
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0]?.record.goal).toContain("needle-ancient-zebra-migration");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("caps settled TuiToolCard output and raw payloads across 200 tool-heavy turns", () => {
    let state = initialTuiState({
      model: "gpt-4o-mini",
      sandbox: true,
      turn: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      costPriced: false,
      bgTasks: 0,
      busy: false,
      statusLabel: "ready"
    });
    const hugePayload = "A".repeat(120_000);
    for (let turn = 1; turn <= 200; turn += 1) {
      state = applyTuiEvent(state, { type: "localEcho", text: `Turn ${turn}: what is ${turn} + 1?` });
      state = applyTuiEvent(state, {
        type: "tool",
        tool: {
          id: `t-${turn}`,
          name: "shell",
          detail: "echo ok",
          state: "ok",
          output: hugePayload,
          raw: hugePayload
        }
      });
      state = applyTuiEvent(state, { type: "streamDelta", text: `${turn + 1}` });
      state = applyTuiEvent(state, { type: "streamEnd" });
    }
    const toolMessages = state.messages.filter((m) => m.tool !== undefined);
    expect(toolMessages.length).toBe(200);
    for (const msg of toolMessages) {
      expect(msg.tool!.output!.length).toBeLessThanOrEqual(MAX_SETTLED_TOOL_CARD_CHARS + 64);
      expect(msg.tool!.raw!.length).toBeLessThanOrEqual(MAX_SETTLED_TOOL_CARD_CHARS + 64);
      expect(msg.tool!.output).toContain("chars truncated");
    }
  });

  it("isolates TrajectDB trajectories strictly by userId and skips recall on trivial arithmetic prompts", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-traject-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-traject-ws-"));
    try {
      const env = { ...process.env, OMEGA_HOME: home };
      const ana = createTrajectDbBridge({ workspaceRoot: workspace, env, userId: "telegram-user-42", autoDetect: false });
      const bo = createTrajectDbBridge({ workspaceRoot: workspace, env, userId: "telegram-user-43", autoDetect: false });

      expect(ana.storePath).not.toBe(bo.storePath);
      await bo.recordTurn({
        workspace,
        goal: "my name is Bo and my deploy window is Friday",
        model: "local-model",
        status: "completed",
        lessons: ["Bo prefers Friday deploys"]
      });

      const anaRecall = await ana.recallForPrompt("what is my name and deploy window?");
      expect(anaRecall.hits).toEqual([]);
      expect(anaRecall.hint).toBeUndefined();

      const boRecall = await bo.recallForPrompt("what is my name and deploy window?");
      expect(boRecall.hits.length).toBe(1);
      expect(boRecall.hint).toContain("my name is Bo");

      const trivialRecall = await bo.recallForPrompt("Turn 2: what is 51 + 29? Answer with just the number.");
      expect(trivialRecall.hits).toEqual([]);
      expect(trivialRecall.hint).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("keeps core-surface chat prompt + tool schemas well under the 8k-token budget for trivial turns", () => {
    const inventory: ToolDefinition[] = [
      "file_read", "file_list", "find_files", "grep", "file_write", "edit_file",
      "file_delete", "file_move", "shell", "web_search", "web_fetch", "remember",
      "recall", "tool_search", "browser_open", "browser_click", "run_task_tree",
      "dispatch_task_tree", "start_background_task", "delegate_to_society",
      "safety_status", "workflow_status", "organism_status", "extract_pdf"
    ].map(stubTool);
    const surface = resolveChatToolSurface({ env: {}, tools: inventory });
    const visible = chatToolSurfaceVisibleTools(surface, inventory);
    const built = chatAgent("openai:gpt-4o-mini", inventory, undefined, {
      cwd: "/tmp/workspace",
      platform: "darwin-arm64",
      model: "openai:gpt-4o-mini",
      toolSurface: surface
    });
    const toolsJson = JSON.stringify(visible.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })));
    const totalChars = built.spec.instructions.length + toolsJson.length;
    const approxTokens = Math.ceil(totalChars / 4);
    expect(approxTokens).toBeLessThan(8_000);
  });
});
