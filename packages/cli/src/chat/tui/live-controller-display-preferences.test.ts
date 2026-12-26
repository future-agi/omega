/**
 * F30 (persona power-slash-tour): after the theme picker confirmed `✓ theme → color (saved)`, `/status`
 * still reported `theme=auto`. The App owns theme / vim / verbose / raw (React state + the preferences
 * file); `/status`, `/config` and `/terminal-setup` read the controller's operator state, which nothing
 * told. The App now hands the controller its display settings (`syncDisplayPreferences`) and the REAL
 * live controller writes them into the one operator state every receipt reads.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider, type ModelStreamEvent } from "@omega/core";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";
import { createLiveTuiController } from "./live-controller.js";

class ReplyProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  async generate(): Promise<{ content: string }> {
    return { content: "ok" };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "ok" };
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

function collector(): { handlers: TuiEventHandlers; messages: TuiMessage[]; status: Partial<TuiStatus>[] } {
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
    onSocietyTree: () => {},
    onExit: () => {}
  };
  return { handlers, messages, status };
}

const started: { controller: ChatTuiController; root: string }[] = [];

async function createController(launchArgs: readonly string[] = [], env: NodeJS.ProcessEnv = {}): Promise<{ controller: ChatTuiController; c: ReturnType<typeof collector> }> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-tui-display-prefs-"));
  const workspaceRoot = path.join(root, "ws");
  execFileSync("mkdir", ["-p", workspaceRoot]);
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  const c = collector();
  const controller = createLiveTuiController({
    io: {
      provider: new ReplyProvider(),
      memory: new InMemoryMemoryStore(),
      workspace: workspaceRoot,
      // Never the developer's real ~/.omega: a fresh home per test.
      env: { ...process.env, ...env, OMEGA_HOME: path.join(root, "omega-home") }
    },
    args: ["--model", "gemini-3.5-flash", "--no-society-auto", ...launchArgs],
    workspaceRoot
  });
  started.push({ controller, root });
  return { controller, c };
}

const systemText = (messages: readonly TuiMessage[]): string =>
  messages.filter((m) => m.role === "system").map((m) => m.text).join("\n");

/** The row of the model in `/status` as a person reads it, or the row of settings that `/verbose` shows. */
async function statusSettings(controller: ChatTuiController, c: ReturnType<typeof collector>): Promise<string> {
  const before = c.messages.length;
  controller.dispatchSlash!("/status");
  let line = "";
  await vi.waitFor(() => {
    line = systemText(c.messages.slice(before)).split("\n").filter((l) => /operator:\s*effort=|^\s*model: /u.test(l)).join("\n");
    expect(line).not.toBe("");
  }, { timeout: 30_000 });
  return line;
}

afterEach(async () => {
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) {
      await entry.controller.shutdown();
    } else {
      entry.controller.stop();
    }
    await rm(entry.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

describe("/status reports the display settings the TUI uses (F30)", () => {
  it("a theme the picker chose is the theme /status reports — as are vim, verbose and raw", async () => {
    const { controller, c } = await createController();
    await controller.start(c.handlers);
    expect(await statusSettings(controller, c)).not.toContain("operator"); // the settings stand there with `/verbose` only
    controller.syncDisplayPreferences!({ theme: "nebula", vim: true, verbose: true, raw: true });
    const line = await statusSettings(controller, c);
    expect(line).toContain("theme=nebula");
    expect(line).toContain("keymap=vim");
    expect(line).toContain("verbose=on");
    expect(line).toContain("raw=on");
    controller.syncDisplayPreferences!({ theme: "color", vim: false, verbose: true, raw: false });
    const back = await statusSettings(controller, c);
    expect(back).toContain("theme=color");
    expect(back).not.toMatch(/keymap=vim|raw=on/u);
    controller.syncDisplayPreferences!({ theme: "color", vim: false, verbose: false, raw: false });
    expect(await statusSettings(controller, c)).not.toContain("operator");
  }, 90_000);

  it("settings synced BEFORE startup finishes (the App's mount) are applied once the session exists", async () => {
    const { controller, c } = await createController();
    controller.syncDisplayPreferences!({ theme: "forge", vim: false, verbose: true, raw: false });
    await controller.start(c.handlers);
    const line = await statusSettings(controller, c);
    expect(line).toContain("theme=forge");
    expect(line).toContain("verbose=on");
  }, 90_000);

  it("the ready frame names the vendor the route is bound to, so the model picker can open on it (F31)", async () => {
    const { controller, c } = await createController();
    await controller.start(c.handlers);
    const ready = c.status.find((s) => s.sessionReady === true);
    expect(ready?.vendor).toBeDefined();
    expect(typeof ready?.vendor).toBe("string");
  }, 90_000);
});

describe("the reasoning effort given at launch", () => {
  it.each([
    ["--effort high", ["--effort", "high"], {}],
    ["--reasoning-effort high", ["--reasoning-effort", "high"], {}],
    ["OMEGA_REASONING_EFFORT=high", [], { OMEGA_REASONING_EFFORT: "high" }],
  ] as const)("%s is the effort the chat starts with", async (_name, args, env) => {
    const { controller, c } = await createController(args, env);
    await controller.start(c.handlers);
    expect(await statusSettings(controller, c)).toContain(", high effort");
  }, 90_000);
});
