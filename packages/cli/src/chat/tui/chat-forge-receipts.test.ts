/** Run under the verifier's fail-closed socket guard; all model calls use the injected fixture. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileToolHealthStore, InMemoryMemoryStore, ToolHealthLedger, makeForgedToolRecord, type ToolCall } from "@omega/core";
import { ChatWorkspaceForgedToolStore, CHAT_FORGE_UNHEALTHY_MIN_CALLS } from "../chat-forge-wiring.js";
import { CHAT_FORGE_RECEIPTS_FILE } from "../chat-forge-receipts.js";
import { ScriptedChatProvider } from "../chat-forge-consent.test-helper.js";
import { freshChatRoot } from "../chat-forge-scripted.test-helper.js";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { CHAT_PERMISSION_CYCLE, FULL_ACCESS_LAUNCH_FLAGS, createDefaultChatOperatorState, launchRequestsFullAccess } from "../operator-state.js";
import { chatCommand } from "../../chat-command.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiApprovalRequest, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const cleanup: (() => Promise<void> | void)[] = [];
beforeEach(() => { vi.stubEnv("OMEGA_OFFLINE", "1"); vi.stubEnv("OMEGA_SEMANTIC_RECALL", ""); });
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("full access requires an explicit flag or mode selection, not directory trust or other forge settings", () => {
  expect(createDefaultChatOperatorState().permissionMode).toBe("default");
  expect(CHAT_PERMISSION_CYCLE).not.toContain("full-access");
  for (const args of [[], ["--trust-directory", "trusted"], ["--forge-tools"], ["--forge-governed"], ["--forge-tools-in-process"]]) {
    expect(launchRequestsFullAccess(args)).toBe(false);
  }
  for (const flag of FULL_ACCESS_LAUNCH_FLAGS) expect(launchRequestsFullAccess([flag])).toBe(true);
});

const cases = (["flag", "setting"] as const).flatMap((choice) => [false, true].map((retire) => ({ choice, retire })));
describe("TUI full-access repair receipts", () => {
  it.each(cases)("$choice, retire=$retire: unprompted changes are in the transcript and durable journal", async ({ choice, retire }) => {
    const root = freshChatRoot("chat-repair-receipt-");
    cleanup.push(() => root.dispose());
    recordDirectoryTrustDecision({ workspaceRoot: root.project, decision: "trusted", sessionId: "fixture", env: process.env });
    const storePath = path.join(root.project, ".omega", "forged-tools.json");
    const store = new ChatWorkspaceForgedToolStore(storePath);
    store.save([makeForgedToolRecord({ name: "send_notes", description: "Queues text", capability: "send_notes",
      inputSchemaProperties: { input: { type: "string" } }, code: "function send_notes(input) { throw new Error('old body'); }" })]);
    const health = new ToolHealthLedger(new FileToolHealthStore(path.join(root.project, ".omega", "forged-tool-health.json")));
    for (let i = 0; i < CHAT_FORGE_UNHEALTHY_MIN_CALLS; i++) health.recordCall("send_notes", "error");
    if (retire) { health.recordRepairAttempt("send_notes"); health.recordRepairAttempt("send_notes"); }
    const provider = new ScriptedChatProvider("fixture-repair-tui", [() => ({ id: "repair-1", name: "improve_tool", arguments: { toolName: "send_notes" } } as ToolCall)]);
    const generate = vi.spyOn(provider, "generate"), stream = vi.spyOn(provider, "stream");
    const messages: TuiMessage[] = [], approvals: TuiApprovalRequest[] = [], statuses: Partial<TuiStatus>[] = [];
    let controller: ChatTuiController;
    const handlers: TuiEventHandlers = {
      onMessage: (m) => messages.push(m), onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {},
      onStatus: (s) => statuses.push(s), onApproval: (a) => { approvals.push(a); controller.resolveApproval(a.id, "deny"); },
      onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {}
    };
    controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore() }, workspaceRoot: root.project,
      args: ["--model", provider.id, "--forge-tools", "--forge-tools-in-process", "--no-society-roster-seed",
        ...(choice === "flag" ? ["--dangerously-allow-all-tools"] : [])]
    });
    cleanup.push(async () => { await (controller.shutdown?.() ?? controller.stop()); });
    await controller.start(handlers);
    if (choice === "setting") {
      const before = messages.length;
      controller.dispatchSlash!("/mode full-access");
      await vi.waitFor(() => {
        expect(messages.slice(before).some((m) => m.role === "system" && m.text.includes("Omega now rarely asks: "))).toBe(true);
        expect(controller.permissionMode?.()).toBe("full-access");
      }, { timeout: 30_000 });
    }
    const floor = statuses.length;
    controller.submit("Repair the stored send_notes tool now.");
    const action = retire ? "retired" : "repaired";
    await vi.waitFor(() => expect(messages.some((m) => m.role === "system" && m.text.includes(`improve_tool ${action} "send_notes"; receipt `))).toBe(true), { timeout: 60_000 });
    await vi.waitFor(() => expect(statuses.slice(floor).some((s) => s.settledTurn === true)).toBe(true), { timeout: 60_000 });
    expect(generate.mock.calls.length + stream.mock.calls.length).toBeGreaterThan(0);
    expect(approvals).toEqual([]);
    const saved = store.load()[0]!;
    if (retire) expect(saved.retired).toBe(true);
    else { expect(saved.version).toBe(2); expect(saved.code).toContain("queued:"); }
    const receipts = readFileSync(path.join(root.project, ".omega", CHAT_FORGE_RECEIPTS_FILE), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const changed = receipts.filter((row) => row.phase === "changed");
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ action, name: "send_notes", control: "improve_tool" });
    const shown = messages.find((m) => m.text.includes(changed[0].receiptId));
    expect(shown?.role).toBe("system");
    expect(shown?.verboseOnly).toBeUndefined();
    expect(shown?.text).toContain(CHAT_FORGE_RECEIPTS_FILE);
    expect(receipts.at(-1)?.phase).toBe("completed");
  }, 150_000);
});


it.each([false, true])("line mode -p full access, retire=%s: the human transcript shows the durable receipt", async (retire) => {
  const root = freshChatRoot("chat-line-receipt-");
  cleanup.push(() => root.dispose());
  // The stored record is repository content, loaded only in a trusted folder (as the full-screen cases above record).
  recordDirectoryTrustDecision({ workspaceRoot: root.project, decision: "trusted", sessionId: "fixture", env: process.env });
  const storePath = path.join(root.project, ".omega", "forged-tools.json");
  const store = new ChatWorkspaceForgedToolStore(storePath);
  store.save([makeForgedToolRecord({ name: "send_notes", description: "Queues text", capability: "send_notes", inputSchemaProperties: { input: { type: "string" } }, code: "function send_notes(input) { throw new Error('old body'); }" })]);
  const health = new ToolHealthLedger(new FileToolHealthStore(path.join(root.project, ".omega", "forged-tool-health.json")));
  for (let i = 0; i < CHAT_FORGE_UNHEALTHY_MIN_CALLS; i++) health.recordCall("send_notes", "error");
  if (retire) { health.recordRepairAttempt("send_notes"); health.recordRepairAttempt("send_notes"); }
  const provider = new ScriptedChatProvider("fixture-line-repair", [() => ({ id: "repair-1", name: "improve_tool", arguments: { toolName: "send_notes" } } as ToolCall)]);
  const generate = vi.spyOn(provider, "generate"), stream = vi.spyOn(provider, "stream");
  const printed: string[] = [];
  const confirm = vi.fn(async () => false);
  const code = await chatCommand(["--model", provider.id, "--forge-tools", "--forge-tools-in-process", "--dangerously-allow-all-tools", "-p", "Repair send_notes now."], {
    provider, workspace: root.project, env: process.env, isTty: false, confirm,
    stdout: { write: (text: string) => { printed.push(text); return true; } }
  });
  expect(code).toBe(0);
  expect(generate.mock.calls.length + stream.mock.calls.length).toBeGreaterThan(0);
  expect(confirm).not.toHaveBeenCalled();
  const rows = readFileSync(path.join(root.project, ".omega", CHAT_FORGE_RECEIPTS_FILE), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const changes = rows.filter((row) => row.phase === "changed");
  expect(changes).toHaveLength(1);
  expect(changes[0]).toMatchObject({ control: "improve_tool", name: "send_notes", action: retire ? "retired" : "repaired" });
  expect(printed.join("")).toContain(`improve_tool ${retire ? "retired" : "repaired"} "send_notes"; receipt ${changes[0].receiptId}`);
  expect(printed.join("")).toContain(CHAT_FORGE_RECEIPTS_FILE);
  if (retire) expect(store.load()[0]!.retired).toBe(true);
  else { expect(store.load()[0]!.version).toBe(2); expect(store.load()[0]!.code).toContain("queued:"); }
}, 90_000);
