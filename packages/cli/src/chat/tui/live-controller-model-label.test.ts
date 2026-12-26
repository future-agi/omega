import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

/**
 * Lead ruling 266, the full-screen terminal's controller: `omega chat --backend anthropic --model fable` runs
 * claude-fable-5-1, so the HUD status names that id and carries the name typed (`requestedModel`), and the TUI's
 * `/status` and `/model` read `claude-fable-5-1 (from fable)`. At 6b5988032 the status model was `fable`.
 *
 * No network: the Anthropic key is a fixture built from constants (in the env, which the picker counts as configured,
 * so `switchModel` may bind), OMEGA_HOME is fresh with no models.dev cache, no turn is sent, and fetch is replaced by
 * one that refuses and records every call (the test asserts it made none).
 */
const FIXTURE_KEY = ["fixture", "label", "credential"].join("-");
const dirs: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function collector(): { handlers: TuiEventHandlers; messages: TuiMessage[]; status: Partial<TuiStatus>[]; merged: () => Partial<TuiStatus> } {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => status.push(s),
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {}
  };
  // The App reduces status frames the same way: each partial frame is spread over the last.
  return { handlers, messages, status, merged: () => Object.assign({}, ...status) as Partial<TuiStatus> };
}

async function startController(args: readonly string[]) {
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    throw new Error("no network in this test");
  });
  const home = mkdtempSync(path.join(os.tmpdir(), "omega-tui-label-home-"));
  const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-tui-label-ws-"));
  dirs.push(home, workspaceRoot);
  const c = collector();
  const controller = createLiveTuiController({
    io: {
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      workspace: workspaceRoot,
      env: { OMEGA_HOME: home, HOME: home, ANTHROPIC_API_KEY: FIXTURE_KEY, OMEGA_MODELS_DEV_REFRESH: "0", OMEGA_NO_UPDATE_CHECK: "1" } as NodeJS.ProcessEnv
    },
    args: [...args, "--brain-dir", path.join(home, "brain")],
    workspaceRoot
  });
  await controller.start(c.handlers);
  return { c, controller, urls };
}

async function slash(c: ReturnType<typeof collector>, controller: Awaited<ReturnType<typeof startController>>["controller"], line: string, expected: string): Promise<string> {
  const before = c.messages.length;
  controller.dispatchSlash?.(line);
  let text = "";
  await vi.waitFor(() => {
    text = c.messages.slice(before).map((message) => message.text).join("\n");
    expect(text).toContain(expected);
  }, { timeout: 10_000 });
  return text;
}

describe("the full-screen controller names the resolved model with the name typed beside it", () => {
  it("--model fable: the status frame is claude-fable-5-1 with requestedModel fable, and /status and /model show the label", async () => {
    const { c, controller, urls } = await startController(["--backend", "anthropic", "--model", "fable"]);
    try {
      const ready = c.merged();
      expect(ready.model).toBe("claude-fable-5-1");
      expect(ready.requestedModel).toEqual({ name: "fable", model: "claude-fable-5-1" });
      await slash(c, controller, "/status", "model: claude-fable-5-1 (from fable)");
      await slash(c, controller, "/model", "current   : claude-fable-5-1 (from fable)");
      expect(c.messages.map((message) => message.text).join("\n")).not.toContain(FIXTURE_KEY);
      expect(urls).toEqual([]);
    } finally {
      controller.stop();
    }
  }, 60_000);

  it("a switch keeps the name typed for the id it names, and a switch to a full id drops it", async () => {
    const { c, controller, urls } = await startController(["--backend", "anthropic", "--model", "opus"]);
    try {
      expect(c.merged()).toMatchObject({ model: "claude-opus-5-6", requestedModel: { name: "opus", model: "claude-opus-5-6" } });
      // The App's `/model fable` (model-query.ts resolves the shorthand, then passes the name typed).
      await expect(controller.switchModel?.("anthropic", "claude-fable-5-1", "fable")).resolves.toMatchObject({ ok: true, model: "claude-fable-5-1" });
      expect(c.merged()).toMatchObject({ model: "claude-fable-5-1", requestedModel: { name: "fable", model: "claude-fable-5-1" } });
      await slash(c, controller, "/status", "model: claude-fable-5-1 (from fable)");
      // The picker (or a full id typed) passes the id alone.
      await expect(controller.switchModel?.("anthropic", "claude-opus-4-8")).resolves.toMatchObject({ ok: true, model: "claude-opus-4-8" });
      expect(c.merged().model).toBe("claude-opus-4-8");
      expect(c.merged().requestedModel).toBeUndefined();
      const status = await slash(c, controller, "/status", "model: claude-opus-4-8 from anthropic");
      expect(status).not.toContain("(from ");
      // `/model anthropic fable` passes the shorthand as the id: the id given is also the name typed.
      await expect(controller.switchModel?.("anthropic", "fable")).resolves.toMatchObject({ ok: true, model: "claude-fable-5-1" });
      expect(c.merged()).toMatchObject({ model: "claude-fable-5-1", requestedModel: { name: "fable", model: "claude-fable-5-1" } });
      expect(urls).toEqual([]);
    } finally {
      controller.stop();
    }
  }, 60_000);

  it("control: --model with a full id has no typed name in the status frame", async () => {
    const { c, controller } = await startController(["--backend", "anthropic", "--model", "claude-fable-5-1"]);
    try {
      expect(c.merged().model).toBe("claude-fable-5-1");
      expect(c.merged().requestedModel).toBeUndefined();
      const status = await slash(c, controller, "/status", "model: claude-fable-5-1 from anthropic");
      expect(status).not.toContain("(from ");
    } finally {
      controller.stop();
    }
  }, 60_000);
});
