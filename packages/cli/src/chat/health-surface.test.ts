import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolDefinition } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createHealthSlashCommands } from "./health-surface.js";
import type { ChatRealtimeStatus } from "./realtime-status.js";
import { buildChatHealthSnapshot, type ChatHealthSnapshot } from "./status-formatters.js";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const tool: ToolDefinition = {
  name: "file_read",
  description: "Read a file",
  inputSchema: {},
  annotations: { readOnly: true, risk: "low" },
  execute: () => ({ ok: true })
};

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

function healthSnapshot(): ChatHealthSnapshot {
  return buildChatHealthSnapshot({
    sessionId: "chat-1",
    projectId: "project",
    workspaceRoot: "/work/project",
    model: "fixture-model",
    providerId: "fixture-provider",
    turn: 3,
    historyMessages: 6,
    cost: { inputTokens: 120, outputTokens: 40, usd: 0.02, priced: true },
    sentinel: {
      level: "ok",
      repeatStreak: 0,
      stallStreak: 0,
      totalTokens: 160,
      totalCostUsd: 0.02,
      summary: "healthy"
    },
    backgroundTasks: [],
    tools: [tool],
    mcpToolNames: new Set(),
    mcpConfigured: 0,
    mcpWarnings: [],
    memoryStore: "injected",
    sessionStore: "injected",
    setupConfigured: true,
    preactionDeny: true,
    lastRunId: "run-1",
    lastTraceEvents: 4,
    realtime: {
      serverSource: "none",
      liveProbeCommand: "/realtime --live"
    }
  });
}

function realtimeStatus(): ChatRealtimeStatus {
  return {
    json: false,
    workspaceRoot: "/work/project",
    projectId: "project",
    chatSessionId: "chat-1",
    agentId: "omega-chat",
    model: "fixture-model",
    providerId: "fixture-provider",
    statePath: "/work/project/.omega/personal-process.json",
    serverSource: "none",
    timeoutMs: 10_000,
    live: { requested: false },
    notificationReceipt: {
      requested: false,
      mode: "passive",
      status: "ready",
      serverSource: "none",
      statePath: "/work/project/.omega/personal-process.json",
      timeoutMs: 10_000
    }
  };
}

function healthRegistry(json = false) {
  const out = capture();
  const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-health-surface-"));
  tempRoots.push(workspaceRoot);
  const snapshot = healthSnapshot();
  const commands = createHealthSlashCommands<void>({
    io: { stdout: out.stdout, env: {} },
    json,
    cfgArgs: ["--backend", "echo"],
    workspaceRoot,
    projectId: "project",
    sessionId: "chat-1",
    config: {},
    mcpNotes: [],
    tools: [tool],
    mcpToolNames: new Set(),
    learningEnabled: true,
    rsiEnabled: false,
    flagshipOrgans: true,
    forgeEnabled: false,
    preactionDeny: true,
    getModel: () => "fixture-model",
    getProviderId: () => "fixture-provider",
    getTurn: () => 3,
    getHistoryMessages: () => 6,
    getCost: () => ({ inputTokens: 120, outputTokens: 40, usd: 0.02, priced: true }),
    getSentinel: () => ({
      level: "ok",
      repeatStreak: 0,
      stallStreak: 0,
      totalTokens: 160,
      totalCostUsd: 0.02,
      summary: "healthy"
    }),
    getBackgroundTasks: () => [],
    getMemoryStore: () => "injected",
    getSessionStore: () => "injected",
    getLastRunId: () => "run-1",
    getLastTraceEvents: () => 4,
    getLastCognitionClass: () => undefined,
    getOperator: () => ({
      rawMode: false,
      verboseMode: false,
      fastMode: false,
      effort: "medium",
      personality: "default",
      goal: undefined,
      title: undefined,
      theme: "color",
      statusline: true,
      keymap: "default",
      vimMode: false,
      activeAgent: undefined,
      sideNotes: [],
      feedbackCount: 0,
      approvedCommands: [],
      extraReadDirs: [],
      archivedAt: undefined
    }),
    buildHealthSnapshot: async () => snapshot,
    buildPassiveRealtimeStatus: async () => realtimeStatus(),
    realtimeHealthFromStatus: () => ({
      serverSource: "none",
      liveProbeCommand: "/realtime --live"
    })
  });
  const registry = new ChatSlashRegistry<void>()
    .registerAll(commands.usage)
    .register(commands.framework)
    .register(commands.doctor)
    .register(commands.debug);
  return { out, registry, snapshot };
}

function parseJson(out: { readonly text: () => string }): unknown {
  const line = out.text().split("\n").find((item) => item.trim().startsWith("{"));
  expect(line).toBeDefined();
  return JSON.parse(line!);
}

describe("health chat surface", () => {
  it("prints a real /health receipt instead of silently no-oping", async () => {
    const { out, registry, snapshot } = healthRegistry();
    expect(await registry.dispatch("/health", undefined)).toBe(true);
    expect(out.text()).toContain("health:");
    expect(out.text()).toContain(snapshot.healthId);
    expect(out.text()).toContain("status          : ok");
    expect(out.text()).toContain("/doctor --json");
  });

  it("emits structured /health --json and rejects extra arguments", async () => {
    const { out, registry, snapshot } = healthRegistry();
    expect(await registry.dispatch("/health --json", undefined)).toBe(true);
    expect(parseJson(out)).toEqual({
      health: expect.objectContaining({
        protocol: "omega-chat-health/v0",
        healthId: snapshot.healthId,
        status: "ok"
      }),
      sharedHealth: expect.anything()
    });

    const extra = healthRegistry();
    expect(await extra.registry.dispatch("/health now --json", undefined)).toBe(true);
    expect(parseJson(extra.out)).toEqual({
      commandError: expect.objectContaining({
        token: "/health",
        reason: "unexpected-arguments"
      })
    });
  });

  it("prints /usage and /tokens with session cost, never empty", async () => {
    const usage = healthRegistry();
    expect(await usage.registry.dispatch("/usage", undefined)).toBe(true);
    expect(usage.out.text()).toContain("usage:");
    expect(usage.out.text()).toContain("120 tok in");

    const tokens = healthRegistry(true);
    expect(await tokens.registry.dispatch("/tokens", undefined)).toBe(true);
    expect(parseJson(tokens.out)).toEqual({
      usage: expect.objectContaining({
        turns: 3,
        inputTokens: 120,
        outputTokens: 40
      })
    });
  });

  it("prints /debug and /framework receipts", async () => {
    const debug = healthRegistry();
    expect(await debug.registry.dispatch("/debug --json", undefined)).toBe(true);
    expect(parseJson(debug.out)).toEqual({
      debug: expect.objectContaining({
        sessionId: "chat-1",
        model: "fixture-model",
        lastRunId: "run-1"
      })
    });

    const framework = healthRegistry();
    expect(await framework.registry.dispatch("/framework", undefined)).toBe(true);
    expect(framework.out.text().trim().length).toBeGreaterThan(0);
    expect(framework.out.text()).toMatch(/framework|memory|tools|realtime/i);
  });

  it("prints /doctor with the shared check registry instead of a stub", async () => {
    const { out, registry } = healthRegistry();
    expect(await registry.dispatch("/doctor", undefined)).toBe(true);
    expect(out.text()).toContain("doctor:");
    expect(out.text()).toContain("setup checks");
    expect(out.text()).toContain("omega doctor");
  });

  it("exposes the opt-in local performance receipt through /doctor perf --json", async () => {
    const { out, registry } = healthRegistry();
    expect(await registry.dispatch("/doctor perf --json", undefined)).toBe(true);
    expect(parseJson(out)).toEqual({
      perf: expect.objectContaining({
        protocol: "omega-chat-perf/v1",
        enabled: false,
        recentSamples: []
      })
    });
  });
});
