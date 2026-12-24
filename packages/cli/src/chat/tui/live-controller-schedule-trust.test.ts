/** A folder can be trusted while the full-screen chat is open: its session's schedules then go into the workspace file. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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

it("a run that ended just before the folder was trusted is not left as running", async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "omega-tui-schedule-trust-"));
  disposers.push(() => rmSync(scratch, { recursive: true, force: true }));
  const workspaceRoot = path.join(scratch, "workspace");
  mkdirSync(workspaceRoot);
  vi.stubEnv("OMEGA_HOME", path.join(scratch, "omega-home"));
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate: async () => ({ content: "ok" }),
  };
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot, env: process.env },
    args: ["--model", provider.id, "--no-society-auto"],
    workspaceRoot,
  });
  disposers.push(async () => {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  });
  const fired: string[] = [];
  controller.onScheduledFire?.((prompt: string) => {
    fired.push(prompt); // the prompt never becomes a turn, so the run is over at the next check
    recordDirectoryTrustDecision({
      workspaceRoot,
      decision: "trusted",
      sessionId: "schedule-trust",
      env: process.env,
    });
  });
  const ignore = (): void => undefined;
  await controller.start({
    onMessage: ignore,
    onStreamDelta: ignore,
    onStreamEnd: ignore,
    onTool: ignore,
    onThinking: ignore,
    onStatus: ignore,
    onApproval: ignore,
    onModelOptions: ignore,
    onExit: ignore,
  });
  await controller.scheduleTask!({
    prompt: "feed Biscuit",
    trigger: { kind: "once", at: Date.now() },
  });
  const file = resolveScheduledTaskStorePath(workspaceRoot);
  await vi.waitFor(() => expect(existsSync(file)).toBe(true), { timeout: 20_000 });
  const saved = JSON.parse(readFileSync(file, "utf8")) as ScheduledTask[];
  expect(fired).toEqual(["feed Biscuit"]);
  expect(saved).toMatchObject([{ prompt: "feed Biscuit", status: "fired" }]);
  expect(saved[0]).not.toHaveProperty("takenBy");
}, 60_000);
