// `omega agents` and createOmegaAgent default to long-task limits: 500 turns, 600 model calls, 5,000 tool calls and
// four hours. One table holds them; the help text prints that table, and each value stays settable.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { functionModel } from "@omega/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { OMEGA_AGENTS_HELP } from "./cli.js";
import { createOmegaAgent } from "./create.js";
import { OMEGA_AGENTS_DEFAULT_LIMITS, OMEGA_AGENTS_SESSION_DEFAULTS, omegaAgentsProfile, resolveOmegaAgentsTurnLimits } from "./profile.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
async function workspace() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-agents-long-")); dirs.push(dir);
  await writeFile(path.join(dir, "input.txt"), "data");
  return dir;
}

describe("omega agents long-horizon defaults", () => {
  it("names the defaults in one table", () => {
    expect(OMEGA_AGENTS_DEFAULT_LIMITS).toEqual({ maxTurns: 500, maxModelCalls: 600, maxToolCalls: 5_000, maxDurationMs: 14_400_000 });
    expect(omegaAgentsProfile().maxTurns).toBe(500);
  });

  it("defaults named sessions to their storage ceilings", () => {
    expect(OMEGA_AGENTS_SESSION_DEFAULTS).toEqual({ maxSessionMessages: 10_000, maxSessionBytes: 64_000_000 });
  });

  it("keeps a default named session past the old 400-message cap (about turn 200)", async () => {
    // 260 tool turns produce well over 400 messages. A tool-free summary request is not a tool turn.
    let primaryCalls = 0, helperCalls = 0;
    const provider = functionModel({ respond: (request) => {
      if (request.metadata?.purpose === "omega-agents-compaction") {
        helperCalls++;
        return "Repeated file_read calls on input.txt returned data.";
      }
      return ++primaryCalls <= 260
        ? { toolCalls: [{ id: String(primaryCalls), name: "file_read", arguments: { path: "input.txt" } }] } : "done";
    } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace() });
    try {
      const result = await handle.run({ task: "read many times", sessionId: "long-session" });
      expect(result.status, result.error).toBe("completed");
      expect(result.output).toBe("done");
      expect(primaryCalls).toBe(261);
      expect(helperCalls).toBeGreaterThan(0);
      expect(result.context).toMatchObject({ compactions: helperCalls, summarizerCalls: helperCalls });
      expect(result.modelCalls).toBe(261 + helperCalls);
      expect(provider.calls).toBe(result.modelCalls);
    } finally { await handle.close(); }
  }, 120_000);

  it("prints the defaults in the help text", () => {
    expect(OMEGA_AGENTS_HELP).toMatch(/--max-turns <n>\s+Tool-bearing turn cap \(500\)/);
    expect(OMEGA_AGENTS_HELP).toMatch(/--max-model-calls <n>\s+Hard model-call cap including finalization \(600\)/);
    expect(OMEGA_AGENTS_HELP).toMatch(/--max-tool-calls <n>\s+Hard planned-tool cap, rejected calls included \(5000\)/);
    expect(OMEGA_AGENTS_HELP).toMatch(/--timeout-ms <n>\s+Entire run including approval waits \(14400000\)/);
  });

  it("runs past the old 12-turn, 14-call and 40-tool caps without any limit set", async () => {
    const provider = functionModel({ respond: (_request, { call }) => call <= 25
      ? { toolCalls: [0, 1].map(i => ({ id: `${call}-${i}`, name: "file_read", arguments: { path: "input.txt" } })) } : "done" });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace() });
    try {
      const result = await handle.run("read many times");
      expect(result.status).toBe("completed");
      expect(provider.calls).toBe(26);
    } finally { await handle.close(); }
  }, 60_000);

  it("with only maxModelCalls set, still forces a final answer before the call cap", async () => {
    const provider = functionModel({ respond: (request, { call }) => request.toolChoice === "none"
      ? "final" : { toolCalls: [{ id: String(call), name: "file_read", arguments: { path: "input.txt" } }] } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(), maxModelCalls: 6 });
    try {
      const result = await handle.run("read forever");
      expect(result.status).toBe("completed");
      expect(provider.calls).toBeLessThanOrEqual(6);
      expect(provider.requests.at(-1)?.toolChoice).toBe("none");
    } finally { await handle.close(); }
  });

  it("with only maxModelCalls = 1, stops at the call cap and names it", async () => {
    // maxTurns derives to 1: the one allowed call is a tool turn, so the forced final answer would be call 2.
    const provider = functionModel({ respond: (request, { call }) => request.toolChoice === "none"
      ? "final" : { toolCalls: [{ id: String(call), name: "file_read", arguments: { path: "input.txt" } }] } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(), maxModelCalls: 1 });
    try {
      const result = await handle.run("read forever");
      expect(provider.calls).toBe(1);
      expect(result.status).toBe("budget_exhausted");
      // The model-call cap, not the turn limit: a turn-limit error would also map to budget_exhausted.
      expect(result.error).toMatch(/model calls \(maxModelCalls\)/);
      expect(result.budget?.dimension).toBe("model_calls");
    } finally { await handle.close(); }
  });

  it("with only maxModelCalls = 2, spends the last call on a forced final answer", async () => {
    // maxTurns derives to 1: one tool turn, then core's forced final answer as call 2.
    const provider = functionModel({ respond: (request, { call }) => request.toolChoice === "none"
      ? "final" : { toolCalls: [{ id: String(call), name: "file_read", arguments: { path: "input.txt" } }] } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(), maxModelCalls: 2 });
    try {
      const result = await handle.run("read forever");
      expect(provider.calls).toBe(2);
      expect(result.status).toBe("completed");
      expect(result.stopReason).toBe("turn_limit");
      expect(result.output).toBe("final");
      expect(provider.requests.at(-1)?.toolChoice).toBe("none");
    } finally { await handle.close(); }
  });

  it("accepts the default tool-call cap and larger values when set explicitly", async () => {
    for (const maxToolCalls of [5_000, 10_000]) {
      const handle = await createOmegaAgent({ provider: functionModel({ respond: () => "done" }), workspaceRoot: await workspace(), maxToolCalls });
      await handle.close();
    }
  });

  it("accepts maxToolCalls up to 100,000 and rejects 100,001", async () => {
    const handle = await createOmegaAgent({ provider: functionModel({ respond: () => "done" }), workspaceRoot: await workspace(), maxToolCalls: 100_000 });
    await handle.close();
    await expect(createOmegaAgent({ provider: functionModel({ respond: () => "done" }), workspaceRoot: await workspace(), maxToolCalls: 100_001 }))
      .rejects.toThrow("maxToolCalls must be an integer in 0..100000");
  });

  it("with only maxTurns set above the default model-call cap, still fits the forced final answer", async () => {
    // 600 tool turns and one forced answer need 601 calls; the old 600-call default stopped the run first.
    const provider = functionModel({ respond: (request, { call }) => request.toolChoice === "none"
      ? "final" : { toolCalls: [{ id: String(call), name: "file_read", arguments: { path: "input.txt" } }] } });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(), persistence: "ephemeral", maxTurns: 600 });
    try {
      const result = await handle.run("read forever");
      expect(result.status).toBe("completed");
      expect(result.stopReason).toBe("turn_limit");
      expect(result.output).toBe("final");
      expect(provider.calls).toBe(601);
    } finally { await handle.close(); }
  }, 120_000);

  it("derives each missing turn or model-call limit from the other, within the validation ceiling", () => {
    expect(resolveOmegaAgentsTurnLimits({})).toEqual({ maxTurns: 500, maxModelCalls: 600 });
    // Only maxModelCalls: turns stay two calls below it, at most 500.
    expect(resolveOmegaAgentsTurnLimits({ maxModelCalls: 14 })).toEqual({ maxTurns: 12, maxModelCalls: 14 });
    expect(resolveOmegaAgentsTurnLimits({ maxModelCalls: 1_000 })).toEqual({ maxTurns: 500, maxModelCalls: 1_000 });
    expect(resolveOmegaAgentsTurnLimits({ maxModelCalls: 2 })).toEqual({ maxTurns: 1, maxModelCalls: 2 });
    // Only maxTurns: model calls max(600, maxTurns + 2), capped at 1,000.
    expect(resolveOmegaAgentsTurnLimits({ maxTurns: 12 })).toEqual({ maxTurns: 12, maxModelCalls: 600 });
    expect(resolveOmegaAgentsTurnLimits({ maxTurns: 700 })).toEqual({ maxTurns: 700, maxModelCalls: 702 });
    expect(resolveOmegaAgentsTurnLimits({ maxTurns: 998 })).toEqual({ maxTurns: 998, maxModelCalls: 1_000 });
    expect(resolveOmegaAgentsTurnLimits({ maxTurns: 1_000 })).toEqual({ maxTurns: 1_000, maxModelCalls: 1_000 });
    // Both set: both kept as given.
    expect(resolveOmegaAgentsTurnLimits({ maxTurns: 700, maxModelCalls: 650 })).toEqual({ maxTurns: 700, maxModelCalls: 650 });
  });

  it("names maxTurns, not maxModelCalls, when only an invalid maxTurns is set", async () => {
    await expect(createOmegaAgent({ provider: functionModel({ respond: () => "done" }), workspaceRoot: await workspace(), maxTurns: 1_001 }))
      .rejects.toThrow("maxTurns must be an integer in 1..1000");
  });
});
