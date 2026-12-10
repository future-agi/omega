import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOmega, InMemoryOmegaDurableTaskJournalStore, type JsonObject, type LocalSandbox, type ModelProvider, type ToolExecutionContext } from "@omega/core";
import { expect, it, vi } from "vitest";
import { chatLaunchError } from "../chat-command/tui-routing.js";
import { makeChatApproveTool } from "./approval-gate.js";
import { ORCHESTRATION_SCRIPT_DISPLAY_CAP_BYTES } from "./orchestration-script-approval.js";
import { formatOrchestrationChip } from "./orchestration-script-chip.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { orchestrationJournalPath } from "./orchestration-script-journal.js";
import { ORCHESTRATION_SCRIPT_BOUNDS } from "./orchestration-script-limits.js";
import { createOrchestrationRunRegistry, type OrchestrationRunRegistryWriter } from "./orchestration-script-registry.js";
import { createOrchestrationScriptSlashCommands } from "./orchestration-script-slash.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { FakeLaneLauncher, RUN_A, RUN_B, TEST_ROSTER, waitUntil } from "./orchestration-script.test-helper.js";

const context = { sessionId: "orchestration-ux-fixture", userId: "fixture-operator" } as ToolExecutionContext;

function scriptTool(launcher: FakeLaneLauncher, runs?: OrchestrationRunRegistryWriter) {
  return createOrchestrationScriptTool({
    permissionMode: () => "full-access",
    getLauncher: () => launcher, getSubagents: () => TEST_ROSTER,
    openJournal: () => new InMemoryOmegaDurableTaskJournalStore(),
    host: createInlineInterpreterHost(), env: {}, newRunId: () => RUN_A,
    ...(runs !== undefined ? { runs } : {})
  });
}

it.each<{ args: JsonObject; reason: string }>([
  { args: { script: `return 1; //${"x".repeat(ORCHESTRATION_SCRIPT_DISPLAY_CAP_BYTES)}` }, reason: "script_too_large" },
  { args: { script: 42 }, reason: "missing_script" },
  { args: {}, reason: "missing_script" },
  { args: { script: "return 1;", laneToolCalls: 0 }, reason: "invalid_lane_tool_calls" },
  { args: { script: "return 1;", carryHistory: "yes" }, reason: "invalid_carry_history" },
  { args: { script: "return 1;", runId: "other" }, reason: "invalid_run_id" }
])("reports $reason through runtime preflight and chat approval", async ({ args, reason }) => {
  const launcher = new FakeLaneLauncher();
  const tool = scriptTool(launcher);
  const confirm = vi.fn(async () => true);
  const sandbox = { root: "/work" } as unknown as LocalSandbox;
  const approve = makeChatApproveTool({ env: {}, confirm }, true, sandbox, false, () => [], undefined, undefined, () => "default", undefined, undefined, undefined, undefined, () => TEST_ROSTER);
  const replies: string[] = [];
  const provider: ModelProvider = {
    id: "orchestration-ux-fixture", supports: ["text"],
    async generate(request) {
      const reply = request.messages.find((message) => message.role === "tool");
      if (reply === undefined) return { content: "Check fixture", toolCalls: [{ id: "script-check", name: tool.name, arguments: args }] };
      replies.push(String(reply.content));
      return { content: "Fixture checked" };
    }
  };
  const app = createOmega({ providers: [provider], tools: [tool], approveTool: approve, approvalRiskThreshold: "high" });
  await app.runtime.run({ id: "fixture", name: "Fixture", model: provider.id, instructions: "Check fixture", tools: [tool.name] }, { input: "Check fixture" });
  expect(replies).toHaveLength(1);
  expect(replies[0]).toContain(`${reason}:`);
  expect(confirm).not.toHaveBeenCalled();
  expect(launcher.launches).toEqual([]);
});

it.each([
  ["--orchestration-scripts=1", "--orchestration-scripts"],
  ["--orchestration-scripts=false", "--orchestration-scripts"],
  ["--no-orchestration-scripts=false", "--no-orchestration-scripts"]
])("refuses valued toggle %s before starting chat", (token, bareFlag) => {
  for (const surface of ["--classic", "--tui"]) {
    expect(chatLaunchError([surface, token], {})).toMatchObject({
      exitCode: 1, message: expect.stringContaining(`${bareFlag} does not take a value`)
    });
    expect(chatLaunchError([surface, bareFlag], {})).toBeUndefined();
  }
});

it("distinguishes an unreadable journal from a missing run in text and JSON", async () => {
  const omega = fileURLToPath(new URL("../../../../.omega/", import.meta.url));
  mkdirSync(omega, { recursive: true });
  const workspaceRoot = mkdtempSync(path.join(omega, "orch-ux-lens-"));
  try {
    const journal = orchestrationJournalPath(workspaceRoot, RUN_A);
    mkdirSync(path.dirname(journal), { recursive: true });
    writeFileSync(journal, "{broken journal");
    let output = "";
    const [command] = createOrchestrationScriptSlashCommands({
      workspaceRoot, json: false, getRuns: () => undefined,
      io: { stdout: { write: (chunk) => { output += chunk; return true; } } }
    });
    const inspect = async (runId: string, json = false) => {
      output = "";
      await command!.run(`/scripts inspect ${runId}${json ? " --json" : ""}`, {});
      return output;
    };
    expect(await inspect(RUN_B)).toContain(`No orchestration script run ${RUN_B}`);
    expect(JSON.parse(await inspect(RUN_B, true)).scripts).toMatchObject({ ok: false, reason: "not_found" });
    expect.soft(await inspect(RUN_A)).toMatch(new RegExp(`${RUN_A}.*could not be read`, "u"));
    expect(JSON.parse(await inspect(RUN_A, true)).scripts).toMatchObject({ ok: false, reason: "journal_unreadable", runId: RUN_A });
  } finally {
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

it("updates the live chip and records later phases after filling ordinary logs", async () => {
  const launcher = new FakeLaneLauncher({ mode: "manual" });
  const runs = createOrchestrationRunRegistry();
  const tool = scriptTool(launcher, runs);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const pending = tool.execute({ script: `
    phase("collecting");
    for (let i = 0; i <= ${ORCHESTRATION_SCRIPT_BOUNDS.logLines}; i++) log("row " + i);
    phase("reviewing");
    await agent("review fixture");
    phase("reporting");
    return 1;
  ` }, context);
  try {
    await waitUntil(() => launcher.open.length === 1, 8_000);
    await vi.advanceTimersByTimeAsync(1_000);
    const run = runs.get(RUN_A);
    expect(run?.phase).toBe("reviewing");
    expect(formatOrchestrationChip(run!, Date.now())).toContain("reviewing");
    launcher.settlePrompt("review fixture");
    expect(await pending).toMatchObject({
      ok: true, phases: ["collecting", "reviewing", "reporting"],
      logs: Array.from({ length: ORCHESTRATION_SCRIPT_BOUNDS.logLines }, (_, index) => `row ${index}`)
    });
  } finally {
    vi.useRealTimers();
    runs.cancel(RUN_A);
    await pending;
  }
}, 12_000);

it("bounds phase history without losing the latest phase", async () => {
  const tool = scriptTool(new FakeLaneLauncher());
  const result = await tool.execute({ script: `
    for (let i = 0; i <= ${ORCHESTRATION_SCRIPT_BOUNDS.logLines}; i++) phase("step " + i);
    await agent("review fixture");
    phase("reporting");
    return 1;
  ` }, context);
  expect(result).toMatchObject({ ok: true, logs: [] });
  const phases = (result as JsonObject).phases as string[];
  expect(phases.length).toBeLessThanOrEqual(ORCHESTRATION_SCRIPT_BOUNDS.logLines);
  expect(phases[0]).toBe("step 0");
  expect(phases.at(-1)).toBe("reporting");
});
