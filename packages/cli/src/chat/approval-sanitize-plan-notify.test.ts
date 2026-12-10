import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, InMemoryDurableRunStore, type ModelProvider } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { createNotifyRouter } from "./notify-sinks.js";
import { notifyTerminal } from "./tui/notify.js";
import { makeChatApproveTool } from "./approval-gate.js";
import { directoryTrustAutoApprovalGate, recordDirectoryTrustDecision } from "./directory-trust.js";
import { assertMeasurement, emitMeasurements, fixtureSandbox, measure, payload, probes, producerInput } from "./approval-sanitize-test-support.js";

let directory = "";
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "approval-sanitize-plan-"));
  // The operator trusted this directory, so line mode at a terminal asks no trust question before the session.
  recordDirectoryTrustDecision({ workspaceRoot: directory, decision: "trusted", sessionId: "fixture-trusted", env: { OMEGA_HOME: directory } });
  vi.stubEnv("HOME", directory); vi.stubEnv("OMEGA_HOME", directory); vi.stubEnv("OMEGA_BRAIN_DIR", join(directory, "brain"));
  vi.stubEnv("OMEGA_OFFLINE", "1"); vi.stubEnv("NO_COLOR", "1");
  vi.stubGlobal("fetch", async () => { throw new Error("AS-P: network forbidden"); }); });
afterEach(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); });
afterAll(emitMeasurements);
for (const probe of probes) {
  const id = `AS-P-${probe.id}`;
  it(id, async () => {
    const cards: string[] = [];
    let reads = 0;
    const plan = JSON.stringify({ summary: "fixture", steps: [{ title: "fixture", intent: "fixture", risk: "high",
      reversible: true, reversibility: "fixture", preview: payload(probe) }] });
    const provider: ModelProvider = { id: "fixture", supports: ["text"], async generate() { return { content: "```json\n" + plan + "\n```" }; } };
    async function* stdin() { yield "/plan fixture\n"; reads += 1; yield "s\n"; yield "/exit\n"; }
    await chatCommand(["--model", "fixture", "--session", "approval-fixture", "--solo", "--no-society-auto"], {
      stdout: { write(value) { const text = String(value); if (text.includes("step gate")) cards.push(text); return true; } },
      isTty: true, stdinIsTty: true, color: false, provider, workspace: directory,
      env: { OMEGA_OFFLINE: "1", OMEGA_HOME: directory, OMEGA_BRAIN_DIR: join(directory, "brain"), HOME: directory, NO_COLOR: "1" },
      memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(), stdin: stdin(),
      readControlLine: async () => { reads += 1; return "s"; }
    });
    expect(cards.length === 1 && reads === 1, `${id}: parsed model plan reached fallback gate`).toBe(true);
    assertMeasurement(measure(id, "plan-step-fallback", "command", probe, cards.join("")));
  }, 20_000);
}
for (const probe of probes) {
  const id = `AS-N-${probe.id}`;
  it(id, async () => {
    let terminal = "";
    let hook = "";
    const router = createNotifyRouter({ loadSettings: () => ({ events: {}, notifyCommand: ["fixture-not-executed"] }),
      env: {}, writeTerminal: (decision) => notifyTerminal(decision, (bytes) => { terminal += bytes; }),
      runHook: (_argv, text) => { hook = text; } });
    const input = producerInput("SHELL", payload(probe));
    const approve = makeChatApproveTool({ stdout: { write: () => true }, isTty: true,
      confirm: async (request) => { router({ kind: "approval", command: request.command }); return false; } },
      true, fixtureSandbox(input), false, () => [], undefined, undefined, undefined, undefined,
      directoryTrustAutoApprovalGate({ workspaceRoot: input.workspace, env: { OMEGA_HOME: directory } }));
    const decision = await approve(input.request);
    expect(!decision.approved && terminal.length > 0 && hook.length > 0, `${id}: real approval reached routed output sinks`).toBe(true);
    assertMeasurement(measure(`${id}-OSC`, "terminal-notification", "message", probe, terminal));
    // This assertion measures the actual hook payload bytes. It does NOT claim to measure an external hook UI.
    assertMeasurement(measure(`${id}-HOOK`, "notification-other-sinks", "hook payload", probe, hook));
  });
}
