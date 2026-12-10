/**
 * Regression for the persistent --forge-tools chat path (SW-TOOLS-06/01).
 * Cloud only: run under the paired verifier's fail-closed non-loopback socket
 * guard, with its refusal-before-packet control and provider-log inspection.
 * The injected provider is the one chat and its code writer actually call.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FileToolHealthStore, RuntimeToolForge, ToolHealthLedger, makeForgedToolRecord, type ModelRequest, type ToolCall } from "@omega/core";
import { chatCommand, type ChatTurnRecord } from "../chat-command.js";
import { ScriptedChatProvider } from "./chat-forge-consent.test-helper.js";
import { ChatWorkspaceForgedToolStore, CHAT_FORGE_UNHEALTHY_MIN_CALLS } from "./chat-forge-wiring.js";
import { CHAT_FORGE_RECEIPTS_FILE } from "./chat-forge-receipts.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import type { ChatConfirmRequest } from "./types.js";

const cleanup: string[] = [];
beforeEach(() => {
  vi.stubEnv("OMEGA_OFFLINE", "1");
  vi.stubEnv("OMEGA_SEMANTIC_RECALL", "");
  const home = mkdtempSync(path.join(tmpdir(), "omega-forge-names-home-"));
  cleanup.push(home);
  vi.stubEnv("OMEGA_HOME", home);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace() {
  const root = mkdtempSync(path.join(tmpdir(), "omega-forge-names-ws-"));
  cleanup.push(root);
  recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "guard-fixture", env: process.env });
  writeFileSync(path.join(root, "notes.txt"), "registered tool control\n");
  const storePath = path.join(root, ".omega", "forged-tools.json");
  const healthPath = path.join(root, ".omega", "forged-tool-health.json");
  const store = new ChatWorkspaceForgedToolStore(storePath);
  const untouched = makeForgedToolRecord({
    name: "leave_alone", description: "Unrelated stored tool", capability: "leave_alone",
    inputSchemaProperties: {}, code: "function leave_alone() { throw new Error('untouched'); }"
  });
  store.save([untouched]);
  const health = new ToolHealthLedger(new FileToolHealthStore(healthPath));
  for (let i = 0; i < CHAT_FORGE_UNHEALTHY_MIN_CALLS; i++) health.recordCall("leave_alone", "error");
  health.recordRepairAttempt("leave_alone");
  health.recordRepairAttempt("leave_alone");
  return { root, store, storePath, healthPath, untouched };
}

const isWriterRequest = (request: ModelRequest): boolean => request.messages.some((message) =>
  JSON.stringify(message.content).includes("tool-forging codegen engine"));

async function forgeNamed(capability: string) {
  const fixture = workspace();
  const before = [readFileSync(fixture.storePath), readFileSync(fixture.healthPath)];
  const provider = new ScriptedChatProvider("fixture-chat-name-guard", [() => ({
    id: "forge-name-check", name: "forge_tool" as ToolCall["name"], arguments: { capability, reason: "explicit guard probe" }
  })]);
  const generate = vi.spyOn(provider, "generate");
  const stream = vi.spyOn(provider, "stream");
  const healthPass = vi.spyOn(RuntimeToolForge.prototype, "runHealthPass");
  const asked: ChatConfirmRequest[] = [];
  const output: string[] = [];
  async function* lines() { yield "/tools --json"; yield "/forge --json"; yield "run the named forge probe"; yield "/exit"; }
  // No explicit store flag: exercise the default workspace store and real chat built-ins.
  const exit = await chatCommand(["--json", "--model", provider.id, "--session", "name-guard", "--forge-tools"], {
    provider, workspace: fixture.root, env: process.env, isTty: false, stdin: lines(),
    stdout: { write: (value: string) => { output.push(value); return true; } },
    confirm: async (request) => { asked.push(request); return true; }
  });
  expect(exit).toBe(0);
  expect(asked).toHaveLength(1);
  expect(asked[0]).toMatchObject({ risk: "high" });
  expect(asked[0]!.command).toContain("forge_tool");
  const requests = [...generate.mock.calls, ...stream.mock.calls].map(([request]) => request);
  expect(requests.length).toBeGreaterThan(0);
  const message = requests.flatMap((request) => request.messages).find((row) => row.role === "tool" && row.toolCallId === "forge-name-check");
  expect(message).toBeDefined();
  expect(typeof message!.content).toBe("string");
  const result = JSON.parse(message!.content as string);
  const records = output.join("").split("\n");
  const inventory = JSON.parse(records.find((line) => line.includes('"protocol":"omega-chat-tools/v0"'))!) as { tools: { name: string }[] };
  expect(inventory.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["file_read", "grep", "forge_tool", "improve_tool"]));
  const status = JSON.parse(records.find((line) => line.includes('"protocol":"omega-chat-forge/v0"'))!);
  expect(status.forge.tools).toEqual(["forge_tool", "improve_tool"]);
  const turn = JSON.parse(records.find((line) => line.includes('"turn"'))!) as ChatTurnRecord;
  expect(turn.toolResults?.find((row) => row.name === "forge_tool")?.ok).toBe(true);
  expect(healthPass).not.toHaveBeenCalled();
  expect(readFileSync(fixture.healthPath)).toEqual(before[1]);
  expect(existsSync(path.join(fixture.root, ".omega", CHAT_FORGE_RECEIPTS_FILE))).toBe(false);
  return { fixture, before, provider, generate, requests, result };
}

it.each(["file_read", "grep"])("workspace forge refuses registered %s before the writer and preserves store bytes", async (name) => {
  const { fixture, before, provider, requests, result } = await forgeNamed(name);
  expect(result).toMatchObject({ ok: true, adopted: false, forgesUsed: 0 });
  expect(result.message).toContain("name taken by another tool");
  expect(result.message).toContain(`"${name}"`);
  expect(provider.forgeCodegenRequests).toBe(0);
  expect(requests.filter(isWriterRequest)).toHaveLength(0);
  expect(readFileSync(fixture.storePath)).toEqual(before[0]);
  expect(fixture.store.load()).toEqual([fixture.untouched]);
}, 90_000);

it("control: a free name reaches the actual generate writer without an automatic health pass", async () => {
  const { fixture, before, provider, requests, result } = await forgeNamed("send_notes");
  expect(result).toMatchObject({ ok: true, adopted: true, forgesUsed: 1 });
  expect(provider.forgeCodegenRequests).toBe(1);
  // Internal codegen calls are streamed when the provider can stream (generateViaStream), so the writer arrives on generate or stream.
  expect(requests.filter(isWriterRequest)).toHaveLength(1);
  expect(readFileSync(fixture.storePath)).not.toEqual(before[0]);
  expect(fixture.store.load().find((row) => row.name === "send_notes")).toBeDefined();
  expect(fixture.store.load().find((row) => row.name === "leave_alone")).toEqual(fixture.untouched);
}, 90_000);
