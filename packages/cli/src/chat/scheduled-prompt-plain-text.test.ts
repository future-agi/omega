/**
 * A scheduled prompt is plain prompt text in every trust state. Line-mode `omega chat` drains due tasks into its input
 * queue; a due task whose prompt is a slash line (an approval, a workflow decision) is not run as a command, in a
 * trusted folder and in an undecided one. Scripted model on 127.0.0.1 (chat-forge-scripted.test-helper.ts).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { chatCommand } from "../chat-command.js";
import { freshChatRoot, runChatSession, startScriptedModel, type ChatForgeSandboxRoot, type ScriptedModel } from "./chat-forge-scripted.test-helper.js";
import type { ScheduledTask } from "./scheduler.js";

const disposers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

const SLASH_PROMPTS = ["/workflow-approve bg-1", "/approve echo marker-5d1e"];

function plantSlashSchedules(workspaceRoot: string, now = Date.now()): void {
  mkdirSync(path.join(workspaceRoot, ".omega"), { recursive: true });
  const tasks: ScheduledTask[] = SLASH_PROMPTS.map((prompt, index) => ({
    id: `sch_slash_${index}`,
    prompt,
    trigger: { kind: "once", at: now - 60_000 },
    status: "pending",
    createdAt: now - 120_000,
    fireCount: 0, ranAt: "provider"
  }));
  writeFileSync(path.join(workspaceRoot, ".omega", "scheduled-tasks.json"), `${JSON.stringify(tasks, null, 2)}\n`);
}

describe("a scheduled slash line is not run as a command (line-mode chat)", () => {
  it.each(["trusted", "undecided"] as const)("%s folder: a scheduled /workflow-approve or /approve line records no decision", async (trust) => {
    const root = freshChatRoot("omega-sched-slash-");
    disposers.push(() => root.dispose());
    const model = await startScriptedModel(() => ({ text: "ok" }));
    disposers.push(() => model.close());
    plantSlashSchedules(root.project);
    if (trust === "trusted") recordDirectoryTrustDecision({ workspaceRoot: root.project, decision: "trusted", sessionId: "omega-sched-slash", env: { ...process.env, ...root.env } });
    const run = await runChatSession({ root, model, args: [], input: ["hello", "/approve list"] });
    expect({
      approvals: /approve: no session command approvals/.test(run.text),
      slashArgsSeen: run.text.includes("bg-1") || run.text.includes("echo marker-5d1e"),
      firingBanner: run.text.includes("scheduled task firing: /"),
      promptsToModel: model.log.map((entry) => entry.request.lastUser).filter((text) => text.startsWith("/"))
    }).toEqual({ approvals: true, slashArgsSeen: false, firingBanner: false, promptsToModel: [] });
    if (trust === "trusted") {
      expect(run.text).toContain("Scheduled task skipped: a scheduled task runs prompt text only, so its slash command (/workflow-approve) did not run.");
      expect(run.text).toContain("Scheduled task skipped: a scheduled task runs prompt text only, so its slash command (/approve) did not run.");
    }
  }, 90_000);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Line-mode chat over timed input lines: each entry waits `delay` ms, then sends `line`. */
async function runTimedChat(root: ChatForgeSandboxRoot, model: ScriptedModel, steps: readonly (readonly [number, string])[]): Promise<string> {
  const out: string[] = [];
  async function* input(): AsyncIterable<string> {
    for (const [delay, line] of steps) {
      await sleep(delay);
      yield line;
    }
    yield "/exit";
  }
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^(OMEGA_MODEL|OMEGA_FORGE|OMEGA_FORGED|GOOGLE_|VERTEX|OPENAI|ANTHROPIC|GEMINI|OPENROUTER)/.test(key)) env[key] = value;
  }
  await chatCommand(["--backend", "gateway", "--no-tui", "--no-onboarding"], {
    stdout: { write: (value: string) => (out.push(value), true) },
    stdin: input(),
    isTty: false,
    workspace: root.project,
    env: { ...env, ...root.env, ...model.env }
  });
  return out.join("");
}

describe("a prompt the operator scheduled with /schedule is plain text when it fires (line-mode chat)", () => {
  it.each(["undecided", "trusted"] as const)("%s folder: /schedule in 1s /workflow-approve bg-1 runs no slash handler and records no decision", async (trust) => {
    const root = freshChatRoot("omega-user-sched-slash-");
    disposers.push(() => root.dispose());
    const model = await startScriptedModel(() => ({ text: "ok" }));
    disposers.push(() => model.close());
    if (trust === "trusted") recordDirectoryTrustDecision({ workspaceRoot: root.project, decision: "trusted", sessionId: "omega-user-sched", env: { ...process.env, ...root.env } });
    const text = await runTimedChat(root, model, [
      [0, "/schedule in 1s /workflow-approve bg-1"],
      [0, "/schedule in 1s /approve echo marker-5d1e"],
      [2_500, "hello"],
      [1_200, "/approve list"]
    ]);
    expect(text).toMatch(/scheduled sch_\S+\s+\[pending\]/);
    expect({
      refusals: text.split("Scheduled task skipped: a scheduled task runs prompt text only, so its slash command (").length - 1,
      approvals: /approve: no session command approvals/.test(text),
      firingBanner: text.includes("scheduled task firing: /"),
      promptsToModel: model.log.map((entry) => entry.request.lastUser).filter((line) => line.startsWith("/"))
    }).toEqual({ refusals: 2, approvals: true, firingBanner: false, promptsToModel: [] });
  }, 90_000);
});

describe("control: line-mode chat does not evaluate monitors (line-mode chat)", () => {
  it.each(["undecided", "trusted"] as const)("%s folder: a file monitor whose prompt is a slash line fires nothing", async (trust) => {
    const root = freshChatRoot("omega-line-monitor-");
    disposers.push(() => root.dispose());
    const model = await startScriptedModel(() => ({ text: "ok" }));
    disposers.push(() => model.close());
    mkdirSync(path.join(root.project, ".omega"), { recursive: true });
    writeFileSync(path.join(root.project, "ready-5d1e.txt"), "ready\n");
    writeFileSync(path.join(root.project, ".omega", "scheduled-tasks.json"), `${JSON.stringify([{
      id: "sch_line_monitor", prompt: "/approve echo marker-5d1e", trigger: { kind: "monitor", check: { kind: "file-exists", path: "ready-5d1e.txt" } },
      status: "monitoring", createdAt: Date.now(), fireCount: 0, ranAt: "provider"
    }])}\n`);
    if (trust === "trusted") recordDirectoryTrustDecision({ workspaceRoot: root.project, decision: "trusted", sessionId: "omega-line-monitor", env: { ...process.env, ...root.env } });
    const run = await runChatSession({ root, model, args: [], input: ["hello", "/approve list"] });
    expect(run.text).toMatch(/approve: no session command approvals/);
    expect(run.text).not.toContain("echo marker-5d1e");
  }, 90_000);
});
