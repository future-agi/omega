import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectChatConfigPath } from "../config.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiModelOption, TuiStatus } from "./types.js";

/** Setup in a chat whose start was refused starts that chat, and is complete only when it runs. No request leaves the test. */
const KEYS = { ANTHROPIC_API_KEY: "test-anthropic", OPENAI_API_KEY: "test-openai" };
const roots: string[] = [];
const controllers: ChatTuiController[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const controller of controllers.splice(0)) await controller.shutdown?.();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

async function launch(args: readonly string[], keys: Record<string, string> = KEYS) {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-tui-setup-starts-"));
  roots.push(root);
  const workspaceRoot = path.join(root, "ws");
  const home = path.join(root, "home");
  mkdirSync(workspaceRoot);
  mkdirSync(home);
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  const sent: string[] = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (typeof init?.body !== "string") throw new Error(`blocked in this test: ${url.hostname}`);
    sent.push(`${url.hostname} ${(JSON.parse(init.body) as { model: string }).model}`);
    return Response.json({ error: { message: "stub" } }, { status: 400 });
  }) as typeof fetch;
  vi.stubGlobal("fetch", fetchStub);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    OMEGA_HOME: home,
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
    ...keys,
  } as NodeJS.ProcessEnv;
  const status: Partial<TuiStatus>[] = [];
  let options: readonly TuiModelOption[] = [];
  const controller = createLiveTuiController({
    args: [...args, "--no-society-auto", "--lean"],
    workspaceRoot,
    io: { memory: new InMemoryMemoryStore(), workspace: workspaceRoot, fetch: fetchStub, env },
  });
  controllers.push(controller);
  await controller.start({
    onMessage: () => {},
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (next) => void status.push(next),
    onApproval: () => {},
    onModelOptions: (next) => {
      options = next;
    },
    onSocietyTree: () => {},
    onExit: () => {},
  });
  const file = projectChatConfigPath(workspaceRoot);
  return {
    controller,
    env,
    sent,
    options: () => options,
    offered: () => options.find((option) => option.configured && option.asked !== undefined)?.vendor,
    labels: () => status.map((each) => each.statusLabel),
    saved: () => (existsSync(file) ? readFileSync(file, "utf8") : ""),
    say: async () => {
      controller.submit("hello there");
      await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0), { timeout: 20_000 });
      return sent[0];
    },
  };
}

describe("setup in a chat that did not start", () => {
  it.each([[["--model", "claude-sonnet-5-5"]], [["--model=claude-sonnet-5-5"]]])(
    "starts it on the model asked for, and the next message is sent: %j",
    async (args) => {
      const chat = await launch(args);
      expect(chat.controller.hasStartupFailure?.()).toBe(true);
      expect(chat.controller.askedAtStart?.()).toEqual({
        name: "claude-sonnet-5-5",
        model: true,
        unavailable: false,
      });
      expect(chat.offered()).toBe("anthropic");
      expect(await chat.controller.completeOnboarding?.("anthropic")).toMatchObject({
        ok: true,
        model: "claude-sonnet-5-5",
        liveRebound: true,
      });
      expect(chat.controller.hasStartupFailure?.()).toBe(false);
      expect(chat.controller.askedAtStart?.()).toBeUndefined();
      expect(chat.labels()).toContain("setup complete");
      expect(chat.saved()).toContain("completedAt");
      expect(await chat.say()).toBe("api.anthropic.com claude-sonnet-5-5");
    },
    60_000,
  );

  it("shows a name without its control codes", async () => {
    const codes = "\u001b]52;c;AAAA\u0007\u001b[31m";
    for (const args of [
      ["--model", `openai/x${codes}`],
      ["--backend", `nobody${codes}`],
    ]) {
      const chat = await launch(args, {});
      const shown = JSON.stringify([chat.controller.askedAtStart?.(), chat.options()]);
      expect(shown).toMatch(/openai\/x|nobody/u);
      expect(shown).not.toMatch(/u001b|u0007|\]52;/u);
    }
  }, 60_000);

  it("another provider picked by the person starts with its own model", async () => {
    const chat = await launch(["--model", "claude-sonnet-5-5"]);
    const done = await chat.controller.completeOnboarding?.("openai");
    expect(done).toMatchObject({ ok: true, backend: "openai" });
    expect(await chat.say()).toMatch(/^api\.openai\.com gpt-/u);
  }, 60_000);

  it("does not say it is complete, and saves nothing, when the chat still can not start", async () => {
    const chat = await launch(["--model", "claude-sonnet-5-5"]);
    const controller = chat.controller as Required<ChatTuiController>;
    vi.spyOn(controller, "retryStart").mockResolvedValue({ ok: false, reason: "still not" });
    expect(await chat.controller.completeOnboarding?.("anthropic")).toEqual({
      ok: false,
      reason: "still not",
    });
    expect(chat.labels()).not.toContain("setup complete");
    expect(chat.saved()).not.toContain("completedAt");
    expect(chat.offered()).toBe("anthropic");
  }, 60_000);

  it("a key added with /login keeps the model that was asked for", async () => {
    const chat = await launch(["--model", "openai/gpt-4o"], {});
    expect(chat.controller.hasStartupFailure?.()).toBe(true);
    expect(chat.offered()).toBeUndefined();
    chat.env.OPENAI_API_KEY = "test-openai";
    expect(await chat.controller.retryStart?.("openai")).toEqual({ ok: true });
    expect(await chat.say()).toBe("api.openai.com gpt-4o");
  }, 60_000);
});

describe("setup in a chat that runs", () => {
  it("offers the provider named, and keeps the exact model of openai/gpt-5", async () => {
    const chat = await launch(["--model", "openai/gpt-5"]);
    expect(chat.controller.hasStartupFailure?.()).toBe(false);
    expect(chat.controller.askedAtStart?.()).toBeUndefined();
    chat.controller.refreshModelOptions?.();
    expect(chat.offered()).toBe("openai");
    expect(await chat.controller.completeOnboarding?.("openai")).toMatchObject({
      ok: true,
      model: "gpt-5",
    });
    expect(await chat.say()).toBe("api.openai.com gpt-5");
  }, 60_000);
});
