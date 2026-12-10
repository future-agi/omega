import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryOmegaDurableTaskJournalStore, type ToolExecutionContext } from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { recordOrchestrationScriptApproval } from "./orchestration-script-approval.js";
import { buildOrchestrationScriptCard } from "./orchestration-script-card.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { orchestrationRunLockPath } from "./orchestration-script-journal.js";
import { orchestrationRunLaneCaps, startOrchestrationRun } from "./orchestration-script-run.js";
import { createOrchestrationScriptTool, type CreateOrchestrationScriptToolOptions } from "./orchestration-script-tool.js";
import { FakeLaneLauncher, RUN_A, TEST_ROSTER } from "./orchestration-script.test-helper.js";

vi.mock("./orchestration-script-run.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./orchestration-script-run.js")>();
  return {
    ...real,
    startOrchestrationRun: vi.fn(real.startOrchestrationRun),
    orchestrationRunLaneCaps: vi.fn(real.orchestrationRunLaneCaps)
  };
});

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("G4 binds a relaunch to card approval, dynamic context and the journal's lock", async () => {
  const script = "return args.marker;";
  const args = { marker: "card fixture" };
  const toolCallId = "orch-red-relaunch";
  const sessionId = "orch-red-session";
  const userId = "orch-red-user";
  const card = buildOrchestrationScriptCard({ script, args, runId: RUN_A }, { env: {} });
  if (!card.ok) throw new Error(card.reason);
  recordOrchestrationScriptApproval(toolCallId, card, { sessionId, principalId: `user:${userId}` });
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const temp = mkdtempSync(path.join(tmpdir(), "omega-orch-wiring-"));
  tempDirs.push(temp);
  const journalPath = path.join(temp, "journal.jsonl");
  const getSubagents = () => TEST_ROSTER;
  const env: Record<string, string> = { OMEGA_ORCHESTRATION_SCRIPTS: "1" };
  let revoked = false;
  const options: CreateOrchestrationScriptToolOptions & { isApprovalRevoked: () => boolean } = {
    getLauncher: () => new FakeLaneLauncher(), getSubagents, openJournal: () => journal,
    journalPath: () => journalPath, host: createInlineInterpreterHost(), env, isApprovalRevoked: () => revoked
  };
  const tool = createOrchestrationScriptTool({ ...options, newRunId: () => RUN_A });
  const callContext = { toolCallId, sessionId, userId } as ToolExecutionContext;
  const initialCard = buildOrchestrationScriptCard({ script, args }, { env });
  if (!initialCard.ok) throw new Error(initialCard.reason);
  const initialCallId = `${toolCallId}-initial`;
  recordOrchestrationScriptApproval(initialCallId, initialCard, { sessionId, principalId: `user:${userId}` });
  expect(await tool.execute({ script, args }, { ...callContext, toolCallId: initialCallId })).toMatchObject({ status: "done", attempt: 1 });
  expect(await tool.execute({ script, args, runId: RUN_A }, callContext)).toMatchObject({ status: "done", result: "card fixture", attempt: 2 });
  const input = vi.mocked(startOrchestrationRun).mock.lastCall?.[0];
  expect.soft(input?.getRoster).toBe(getSubagents);
  expect.soft(input?.approval).toMatchObject({ scriptSha256: card.scriptSha256, argsSha256: card.argsSha256 });
  expect.soft(input?.lockPath).toBe(orchestrationRunLockPath(journalPath));
  expect.soft(input?.resume).toMatchObject({ sessionId, principalId: `user:${userId}`, freshApproval: true });
  expect.soft(input?.resume?.isOffSwitchSet?.()).toBe(false);
  expect.soft(input?.resume?.isApprovalRevoked?.()).toBe(false);
  env.OMEGA_ORCHESTRATION_SCRIPTS = "0";
  revoked = true;
  expect.soft(input?.resume?.isOffSwitchSet?.()).toBe(true);
  expect(input?.resume?.isApprovalRevoked?.()).toBe(true);
});

it("C8 uses the effective run lane caps for both numbers shown on the card", () => {
  // Deliberately differ from the resolved inputs, to catch a second derivation with the same defaults.
  vi.mocked(orchestrationRunLaneCaps).mockReturnValueOnce({
    maxLanesPerRun: 15, maxConcurrentLanes: 3, maxPromptBytes: 0, maxLabelChars: 0, maxKeyChars: 0, requestFields: []
  });
  const card = buildOrchestrationScriptCard({ script: "return 1;", maxAgents: 17, maxConcurrency: 4 }, { env: {} });
  if (!card.ok) throw new Error(card.reason);
  expect.soft(orchestrationRunLaneCaps).toHaveBeenCalledWith(expect.objectContaining({ maxAgents: 17, maxConcurrency: 4 }));
  expect(card.text).toContain("up to 15 agents in total · 3 at once");
});
