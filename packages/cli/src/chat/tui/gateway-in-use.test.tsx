/** A gateway named only by the environment is the provider in use: /model lists it first, and Enter there keeps it. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
let controller: ChatTuiController | undefined;
let root: string | undefined;
afterEach(async () => {
  cleanup();
  await controller?.shutdown?.();
  if (root !== undefined) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  vi.unstubAllEnvs();
});

const STATUS: TuiStatus = {
  model: "beta-2",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

describe("/model with a gateway from the environment", () => {
  it("opens on the gateway, first in the list, and Enter twice keeps it", async () => {
    root = mkdtempSync(path.join(tmpdir(), "omega-gateway-in-use-"));
    const workspaceRoot = path.join(root, "ws");
    const env = {
      PATH: process.env["PATH"],
      HOME: root,
      OMEGA_HOME: path.join(root, "home"),
      OMEGA_TELEMETRY: "0",
      OMEGA_CHAT_LIVE: "1",
      OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
      OMEGA_MODEL_API_KEY: "not-a-key",
      OMEGA_MODEL: "beta-2",
    };
    vi.stubEnv("OMEGA_HOME", env.OMEGA_HOME);
    const live = createLiveTuiController({
      io: {
        env,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: workspaceRoot,
      },
      args: ["--no-society-auto", "--max-retries", "0"],
      workspaceRoot,
    });
    controller = live;
    const switchModel = vi.spyOn(live, "switchModel");
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={live}
        columns={110}
        workspaceRoot={workspaceRoot}
        env={env}
        initialStatus={STATUS}
      />,
    );
    const screen = (): string => lastFrame() ?? "";
    const row = (): string =>
      screen()
        .split("\n")
        .filter((line) => line.includes("▸"))
        .at(-1) ?? "";
    await vi.waitFor(() => expect(screen()).toContain("type a task"), { timeout: 20_000 });
    stdin.write("/model");
    await vi.waitFor(() => expect(screen()).toContain("/model"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    stdin.write("\r");
    await vi.waitFor(() => expect(screen()).toContain("select model"), { timeout: 20_000 });
    expect(row()).toMatch(/1\. gateway/u);
    stdin.write("\r");
    await vi.waitFor(() => expect(screen()).toContain("pick a model"));
    expect(row()).toContain("beta-2");
    stdin.write("\r");
    await vi.waitFor(() => expect(screen()).toContain("model unchanged — kept beta-2"));
    expect(switchModel).not.toHaveBeenCalled();
    const saved = readFileSync(path.join(workspaceRoot, ".omega", "chat.config.json"), "utf8");
    expect(JSON.parse(saved)).toMatchObject({ backend: "gateway", model: "beta-2" });
  }, 60_000);
});
