/** The full-screen chat keeps one scheduler while it is open: a task it adds stays its user's through every later save. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import type { ScheduledTask } from "../scheduler.js";
import { resolveScheduledTaskStorePath } from "../scheduler-store.js";
import { createLiveTuiController } from "./live-controller.js";

const disposers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
  vi.unstubAllEnvs();
});

const later = (prompt: string) =>
  ({ prompt, trigger: { kind: "once", at: Date.now() + 3_600_000 } }) as const;

it("a task added in a chat with --user names that user after the next task and after a cancel", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "omega-tui-task-user-"));
  disposers.push(() => rmSync(scratch, { recursive: true, force: true }));
  const workspaceRoot = path.join(scratch, "workspace");
  mkdirSync(workspaceRoot);
  vi.stubEnv("OMEGA_HOME", path.join(scratch, "omega-home"));
  recordDirectoryTrustDecision({
    workspaceRoot,
    decision: "trusted",
    sessionId: "task-user",
    env: process.env,
  });
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate: async () => ({ content: "ok" }),
  };
  const open = (...user: string[]) => {
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        env: process.env,
      },
      args: ["--model", provider.id, "--no-society-auto", ...user],
      workspaceRoot,
    });
    disposers.push(async () => {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    });
    return controller;
  };
  const inFile = () =>
    (
      JSON.parse(
        readFileSync(resolveScheduledTaskStorePath(workspaceRoot), "utf8"),
      ) as ScheduledTask[]
    ).map((task) => [task.prompt, task.userId]);

  const dana = open("--user", "dana");
  const first = await dana.scheduleTask!(later("feed Biscuit"));
  await dana.scheduleTask!(later("walk Biscuit"));
  expect(inFile()).toEqual([
    ["feed Biscuit", "dana"],
    ["walk Biscuit", "dana"],
  ]);
  dana.cancelScheduledTask!(first.id);
  expect(inFile()).toEqual([
    ["feed Biscuit", "dana"],
    ["walk Biscuit", "dana"],
  ]);
  expect(open("--user", "lee").listScheduledTasks!()).toEqual([]);
  expect(open().listScheduledTasks!()).toEqual([]);
}, 60_000);
