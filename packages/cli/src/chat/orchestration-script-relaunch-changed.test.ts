import { createHash } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FileOmegaDurableTaskJournalStore, type JsonObject, type LocalSandbox, type ToolExecutionContext } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { buildOrchestrationScriptCard } from "./orchestration-script-card.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { ORCHESTRATION_APPROVAL_JOURNAL_MAX_BYTES, orchestrationJournalPath, orchestrationRunFinalRecord } from "./orchestration-script-journal.js";
import { orchestrationScriptOutcomeLines } from "./orchestration-script-outcome.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { FakeLaneLauncher, RUN_A, RUN_B, TEST_ROSTER } from "./orchestration-script.test-helper.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

const ORIGINAL = "return 1;";
const EDITED = "return 2;";
const CHAT = { sessionId: "changed-relaunch-fixture", userId: "operator" };
const sha = (script: string): string => createHash("sha256").update(script, "utf8").digest("hex");
const workspaces: string[] = [];

afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-relaunch-changed-"));
  workspaces.push(root);
  const journalPath = (runId: string) => orchestrationJournalPath(root, runId);
  const journal = new FileOmegaDurableTaskJournalStore(journalPath(RUN_A));
  const tool = createOrchestrationScriptTool({
    getLauncher: () => new FakeLaneLauncher(),
    getSubagents: () => TEST_ROSTER,
    openJournal: (runId) => new FileOmegaDurableTaskJournalStore(journalPath(runId)),
    journalPath,
    host: createInlineInterpreterHost(),
    env: {},
    newRunId: () => RUN_A
  });
  const asked: ChatConfirmRequest[] = [];
  const io = {
    env: {},
    confirm: async (request: ChatConfirmRequest) => { asked.push(request); return true; }
  } as ChatCommandIo;
  const sandbox = { root } as unknown as LocalSandbox;
  const approve = makeChatApproveTool(io, true, sandbox, false, () => [], undefined, undefined, () => "default", undefined, () => true, undefined, undefined, () => TEST_ROSTER);
  const approveCall = (callId: string, input: JsonObject) => approve({
    id: `approval-${callId}`, callId, toolName: tool.name, arguments: input, reason: "high-risk tool", annotations: tool.annotations!
  }, CHAT);
  const execute = (callId: string, input: JsonObject) => tool.execute(input, { ...CHAT, toolCallId: callId } as ToolExecutionContext);
  const original = { script: ORIGINAL };
  expect(await approveCall("start", original)).toMatchObject({ approved: true });
  expect(await execute("start", original)).toMatchObject({ status: "done", runId: RUN_A, attempt: 1, result: 1 });
  asked.length = 0;
  const requestRelaunch = async (script: string) => {
    const input = { script, runId: RUN_A };
    expect(await approveCall("relaunch", input)).toMatchObject({ approved: true });
    expect(asked).toHaveLength(1);
    return { detail: asked[0]!.detail, run: () => execute("relaunch", input) };
  };
  return { journal, journalPath, requestRelaunch };
}

function baseCardText(script: string): string {
  const card = buildOrchestrationScriptCard({ script, runId: RUN_A }, { env: {}, roster: TEST_ROSTER });
  if (!card.ok) throw new Error(card.error);
  return card.text;
}

describe("orchestration script relaunch approval", () => {
  it("shows both hashes, the approval consequence and how to run the edited script", async () => {
    const { requestRelaunch } = await fixture();
    const { detail } = await requestRelaunch(EDITED);
    expect(detail?.split("\n")).toContain(`Changed since run ${RUN_A}: the script differs from the approved attempt ` +
      `(sha256 ${sha(ORIGINAL).slice(0, 12)} -> ${sha(EDITED).slice(0, 12)}). ` +
      "Approval will not start an attempt: this run is bound to its original script and will be refused with journal_binding_mismatch. " +
      "Call run_orchestration_script without runId to start a new run with this script.");
  });

  it("shows no warning on the original script and its relaunch approval is accepted", async () => {
    const { requestRelaunch } = await fixture();
    const { detail, run } = await requestRelaunch(ORIGINAL);
    expect(detail).toBe(baseCardText(ORIGINAL));
    expect(await run()).toMatchObject({ status: "done", runId: RUN_A, attempt: 2, result: 1 });
  });

  it("adds only one notice when the journal cannot be read", async () => {
    const { journalPath, requestRelaunch } = await fixture();
    const corrupt = "not journal JSON";
    await writeFile(journalPath(RUN_A), corrupt);
    const { detail } = await requestRelaunch(EDITED);
    const expected = `journal_unreadable: The journal for ${RUN_A} could not be read for comparison. Use /scripts inspect ${RUN_A} to check it.\n` +
      baseCardText(EDITED);
    expect(detail).toBe(expected);
    expect(await readFile(journalPath(RUN_A), "utf8")).toBe(corrupt);
  });

  it("skips a valid journal one byte over the approval comparison limit", async () => {
    const { journalPath, requestRelaunch } = await fixture();
    const file = journalPath(RUN_A);
    await appendFile(file, " ".repeat(ORCHESTRATION_APPROVAL_JOURNAL_MAX_BYTES + 1 - (await stat(file)).size));
    const { detail } = await requestRelaunch(EDITED);
    expect(detail).toBe(`journal_unreadable: The journal for ${RUN_A} is too large to compare. Use /scripts inspect ${RUN_A} to check it.\n` +
      baseCardText(EDITED));
  });

  it("keeps the recovery command and docs in the displayed refusal for a long foreign epoch", async () => {
    const { journal, requestRelaunch } = await fixture();
    await journal.save(orchestrationRunFinalRecord({ runId: "foreign-" + "x".repeat(500), attempt: 1, status: "done" }));
    const { run } = await requestRelaunch(ORIGINAL);
    const result = await run() as JsonObject;
    expect(result).toMatchObject({ ok: false, status: "refused", reason: "journal_binding_mismatch", attempt: 0 });
    const [head, message] = orchestrationScriptOutcomeLines("run_orchestration_script", result);
    // The refused relaunch names the run it asked for, which /scripts inspect opens (the outcome line's Inspect pointer).
    expect(head).toBe(`refused · journal_binding_mismatch · Inspect: /scripts inspect ${RUN_A}`);
    expect(message).toContain("Call run_orchestration_script without runId to start a new run.");
    expect(message).toContain("https://docs.futureagi.com/docs/omega/chat/orchestration-script-runs#refusal-codes");
    expect(message).toContain("the journal has records for run");
  });

  it.each([
    ["a different script hash", "script sha256"],
    ["a foreign run", "records for run"],
    ["an orphan record", "no matching attempt header"]
  ])("gives the recovery command and docs when a relaunch is refused for %s", async (kind, mismatch) => {
    const { journal, requestRelaunch } = await fixture();
    if (kind === "a foreign run") await journal.save(orchestrationRunFinalRecord({ runId: RUN_B, attempt: 1, status: "done" }));
    if (kind === "an orphan record") await journal.save(orchestrationRunFinalRecord({ runId: RUN_A, attempt: 2, status: "done" }));
    const { run } = await requestRelaunch(kind === "a different script hash" ? EDITED : ORIGINAL);
    const result = await run() as JsonObject;
    expect(result).toMatchObject({ ok: false, status: "refused", reason: "journal_binding_mismatch", attempt: 0 });
    expect(result.error).toContain("Call run_orchestration_script without runId to start a new run.");
    expect(result.error).toContain("https://docs.futureagi.com/docs/omega/chat/orchestration-script-runs#refusal-codes");
    expect(result.error).toContain("journal_binding_mismatch");
    expect(result.error).toContain(mismatch);
  });
});
