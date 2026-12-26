/** The full-screen chat compares a command that a schedule runs with the `tools.deny` rules, when it is made and before each run. */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import { createLiveTuiController } from "./live-controller.js";

const SESSION = "tui-schedule-tool-rules";
const disposers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
  setManagedSettingsSystemPathForTests(undefined);
  vi.unstubAllEnvs();
});

const monitor = (command: string) => ({ kind: "command" as const, command });

it("no schedule is made for a denied command, and one that was stored before stops", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "omega-schedule-chat-"));
  disposers.push(() => rmSync(scratch, { recursive: true, force: true }));
  const workspaceRoot = path.join(scratch, "workspace");
  mkdirSync(path.join(workspaceRoot, ".omega"), { recursive: true });
  vi.stubEnv("OMEGA_HOME", path.join(scratch, "omega-home"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(scratch, "brain"));
  const settings = path.join(scratch, "managed-settings.json");
  writeFileSync(settings, JSON.stringify({ tools: { deny: ["shell:mkdir*"] } }));
  setManagedSettingsSystemPathForTests(settings);
  recordDirectoryTrustDecision({
    workspaceRoot,
    decision: "trusted",
    sessionId: SESSION,
    env: process.env,
  });
  const stored = {
    id: "sch_stored",
    prompt: "stored",
    trigger: { kind: "monitor", check: monitor("mkdir stored") },
    status: "monitoring",
    createdAt: Date.now(),
    fireCount: 0, ranAt: "provider",
  };
  const file = path.join(workspaceRoot, ".omega", "scheduled-tasks.json");
  writeFileSync(file, `${JSON.stringify([stored])}\n`);

  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate: async () => ({ content: "A reply." }),
  };
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot, env: process.env },
    args: ["--model", provider.id, "--session", SESSION, "--no-society-auto"],
    workspaceRoot,
  });
  disposers.push(async () => {
    if (controller.shutdown === undefined) controller.stop();
    else await controller.shutdown();
  });
  const messages: string[] = [];
  const nothing = (): void => {};
  await controller.start({
    onMessage: ({ text }) => void messages.push(text),
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onStatus: nothing,
    onApproval: nothing,
    onModelOptions: nothing,
    onExit: nothing,
  });
  const make = (command: string) =>
    controller.scheduleTask!({
      prompt: "done",
      trigger: { kind: "monitor", check: monitor(command) },
    });
  await expect(make("true && mkdir made")).rejects.toThrow(/managed policy rule "shell:mkdir\*"/);
  await make("test -d other");

  await vi.waitFor(() => expect(messages.join("\n")).toContain("monitor sch_stored stopped"), {
    timeout: 20_000,
  });
  const states = controller.listScheduledTasks!().map(({ prompt, status }) => [prompt, status]);
  expect(states).toEqual(
    expect.arrayContaining([
      ["stored", "cancelled"],
      ["done", "monitoring"],
    ]),
  );
  expect(existsSync(path.join(workspaceRoot, "stored"))).toBe(false);
}, 60_000);
