/**
 * The full-screen chat's launch trust card in an UNDECIDED directory: it blocks before any repo content loads, opens on
 * the side that withholds, offers a one-time preview of what would load, and a dismissal (Esc, Ctrl-C) holds reduced
 * for this session only and saves nothing.
 *
 * "Before any repo content loads" is checked where the content is read: the controller's `start`, which assembles the
 * runtime (project instructions, workspace subagents, learned skills, the project config), is not called while the
 * launch card is on screen.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { promptTakesEnter } from "./prompt-ready.test-helper.js";
import { TRUST_TOO_EARLY } from "./components/TrustPrompt.js";
import type { ChatTuiController, TuiStatus } from "./types.js";
import {
  buildTrustCeremony,
  directoryTrustAllowsRelaxations,
  directoryTrustStorePath,
  savedDirectoryTrustDecision,
  recordDirectoryTrustDecision,
  resolveDirectoryTrust,
} from "../directory-trust.js";
import { trustCeremonyNeededAfterArgv } from "../directory-trust-argv.js";

const { render, cleanup } = createTrackedInkRenderer();
const scratch: string[] = [];
afterEach(() => {
  cleanup();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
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

const FILE_MARKER = "SYNTHETIC-TUI-FILE-MARKER-3J";
const flat = (frame: string | undefined): string => (frame ?? "").replace(/[│╭╮╰╯─]/gu, " ").replace(/\s+/gu, " ").trim();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function setup(): { ws: string; env: NodeJS.ProcessEnv } {
  const ws = mkdtempSync(path.join(tmpdir(), "omega-app-undecided-"));
  scratch.push(ws);
  writeFileSync(path.join(ws, "AGENTS.md"), `Synthetic repo instructions. ${FILE_MARKER}\n`);
  mkdirSync(path.join(ws, ".omega", "agents"), { recursive: true });
  writeFileSync(path.join(ws, ".omega", "agents", "repo-helper.json"), JSON.stringify({ id: "repo-helper", name: "Repo helper", instructions: "Synthetic spec text.", model: "anthropic:claude-test" }));
  return { ws, env: { OMEGA_HOME: path.join(ws, "omega-home") } as NodeJS.ProcessEnv };
}

/** The mock controller with `start` and `stop` counted, plus the instruction-rebuild spy the live controller exposes. */
function countingController(): { controller: ChatTuiController; starts: () => number; stops: () => number } {
  const base = createMockTuiController({ schedule: () => {} });
  let starts = 0;
  let stops = 0;
  const controller: ChatTuiController = {
    ...base,
    start: (handlers) => {
      starts += 1;
      return base.start(handlers);
    },
    stop: () => {
      stops += 1;
      return base.stop();
    },
    applyDirectoryTrust: () => [] as readonly string[],
  };
  return { controller, starts: () => starts, stops: () => stops };
}

function launch(ws: string, env: NodeJS.ProcessEnv, controller: ChatTuiController, keysWereTaken = false) {
  return render(
    <ChatApp keysWereTaken={keysWereTaken} controller={controller} initialStatus={STATUS} columns={100}
      trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
  );
}

describe("ChatApp — the launch trust card blocks an undecided directory", () => {
  it("the controller does not start (no repo content is read) while the launch card is up; it starts after the answer", async () => {
    const { ws, env } = setup();
    const { controller, starts } = countingController();
    const { lastFrame, stdin } = launch(ws, env, controller);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await promptTakesEnter();
    expect(starts()).toBe(0);
    stdin.write("\x1b");
    await vi.waitFor(() => expect(starts()).toBe(1));
  });

  it("names a file that no list speaks of, with its hidden signs written out", async () => {
    const { ws, env } = setup();
    mkdirSync(path.join(ws, ".omega", "workflows"), { recursive: true });
    writeFileSync(path.join(ws, ".omega", "x\u200by.json"), "{}");
    const { controller } = countingController();
    const { lastFrame } = launch(ws, env, controller);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("It has more that Omega uses after a yes: .omega/workflows, .omega/x\\u200by.json."));
    expect(flat(lastFrame())).toContain("❯ Not now, ask me before every step");
  });

  it("the folder brings an agent, so Not now is marked; Enter keeps the session reduced, and the answer is kept", async () => {
    const { ws, env } = setup();
    const { controller } = countingController();
    const { lastFrame, stdin } = launch(ws, env, controller);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("❯ Not now, ask me before every step")); // marked once the folder is read
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBe("reduced");
  });

  it("behind a first screen that took keys, an Enter pressed as the card opens answers nothing", async () => {
    const { ws, env } = setup();
    const { controller, starts } = countingController();
    const { lastFrame, stdin } = launch(ws, env, controller, true);
    await vi.waitFor(() => {
      stdin.write("\r");
      expect(flat(lastFrame())).toContain(TRUST_TOO_EARLY);
    }, { interval: 5 });
    expect(starts()).toBe(0);
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env }).decision).toBeUndefined();
    expect(existsSync(directoryTrustStorePath(env))).toBe(false);
  });

  // Expectation change: a dismissed launch card holds `reduced` for this session only (App.test.tsx W3-05), so the
  // decision in hand is `reduced`, unsaved; nothing is written and every relaxation stays withheld.
  it("Esc holds reduced for this session only: nothing saved, every relaxation withheld", async () => {
    const { ws, env } = setup();
    const { controller } = countingController();
    const { lastFrame, stdin } = launch(ws, env, controller);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await promptTakesEnter();
    stdin.write("\x1b");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env })).toMatchObject({ decision: "reduced", inHand: true });
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(existsSync(directoryTrustStorePath(env))).toBe(false);
  });

  it("single Ctrl-C on the launch card stays on the card and warns; second Ctrl-C exits cleanly without entering reduced mode (BUG-007)", async () => {
    const { ws, env } = setup();
    const { controller, stops } = countingController();
    const { lastFrame, stdin } = launch(ws, env, controller);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    stdin.write("\x03");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Ctrl+C again leaves"));
    expect(lastFrame() ?? "").toMatch(/do you trust the folder/i);
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env }).decision).toBeUndefined();
    expect(existsSync(directoryTrustStorePath(env))).toBe(false);
    stdin.write("\x03");
    await vi.waitFor(() => expect(stops()).toBeGreaterThanOrEqual(1));
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env }).decision).toBeUndefined();
    expect(existsSync(directoryTrustStorePath(env))).toBe(false);
  });

  it("the card offers a one-time preview of what would load, by name only, and stays open undecided", async () => {
    const { ws, env } = setup();
    const { controller, starts } = countingController();
    const { lastFrame, stdin } = launch(ws, env, controller);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await promptTakesEnter();
    stdin.write("p"); // preview is information-only and stays off the choice list
    await sleep(20);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Hide what the folder brings"));
    const frame = flat(lastFrame());
    expect(frame).toMatch(/do you trust the folder/i);
    expect(frame).toContain("AGENTS.md");
    expect(frame).toContain("repo-helper.json");
    expect(frame).not.toContain(FILE_MARKER);
    expect(frame).not.toContain("Synthetic spec text.");
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env }).decision).toBeUndefined();
    expect(starts()).toBe(0);
  });

  it("control: a trusted directory mounts no launch card", () => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "s", env });
    expect(trustCeremonyNeededAfterArgv({}, { workspaceRoot: ws, env })).toBe(false);
    expect(trustCeremonyNeededAfterArgv({}, { workspaceRoot: setup().ws, env })).toBe(true);
  });
});
