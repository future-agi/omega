/**
 * sandbox journey, step 1: the folder question marks the answer that Enter takes and says its keys once, on the card itself; no model
 * stands under it before it is answered.
 */
import { rmSync, mkdtempSync } from "node:fs";
import { promptTakesEnter } from "./prompt-ready.test-helper.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import {
  TrustPrompt,
  type TrustPromptChoice,
} from "./components/TrustPrompt.js";
import { buildTrustCeremony } from "../directory-trust.js";
import { defaultTuiTheme } from "./theme.js";
import type { TuiStatus } from "./types.js";

const tracked = createTrackedInkRenderer();
const scratch: string[] = [];
afterEach(() => {
  tracked.cleanup();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const flat = (frame: string | undefined): string =>
  (frame ?? "")
    .replace(/[│╭╮╰╯─]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const UP = "\u001b[A";
const STATUS: TuiStatus = {
  model: "echo",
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
const CEREMONY = buildTrustCeremony({ workspaceRoot: "/work/standalone", homeDir: "/home/dev" });

// The marked line (❯) is the one that Enter takes; the hint says how to use the card.
const KEYS_LINE = "Enter chooses · Esc back";

describe("the trust card names what each key does", () => {
  it("on the default row Enter takes the highlighted run reduced, and the hint names the keys", async () => {
    const { lastFrame, unmount } = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={CEREMONY}
        columns={100}
        opensOn="reduced"
        onDecide={() => undefined}
      />,
    );
    await sleep(50);
    expect(flat(lastFrame())).toContain("❯ Not now, ask me before every step");
    expect(flat(lastFrame())).toContain(KEYS_LINE);
    unmount();
  });

  it("the highlight follows the arrow", async () => {
    const { lastFrame, stdin, unmount } = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={CEREMONY}
        columns={100}
        opensOn="reduced"
        onDecide={() => undefined}
      />,
    );
    await promptTakesEnter();
    stdin.write(UP);
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("❯ Yes"),
    );
    unmount();
  });

  it("a compact card keeps the key text within its width", async () => {
    const { lastFrame, unmount } = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={CEREMONY}
        columns={56}
        opensOn="reduced"
        onDecide={() => undefined}
      />,
    );
    await sleep(50);
    expect(flat(lastFrame())).toContain("❯ Not now, ask me before every step");
    expect(flat(lastFrame())).toContain(KEYS_LINE);
    for (const line of (lastFrame() ?? "").split("\n")) expect(line.length).toBeLessThanOrEqual(56);
    unmount();
  });

  it("the highlight stays on run reduced and a plain Enter runs reduced", async () => {
    const choices: TrustPromptChoice[] = [];
    const { stdin, unmount } = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={CEREMONY}
        columns={100}
        opensOn="reduced"
        onDecide={(c) => choices.push(c)}
      />,
    );
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() =>
      expect(choices).toEqual([{ kind: "decide", decision: "reduced", remember: false }]),
    );
    unmount();
  });
});

describe("the footer row under the launch card", () => {
  it("names no keys a second time and no model before the answer, and the model after it", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "omega-sbqc-s1-"));
    scratch.push(ws);
    const env = { OMEGA_HOME: path.join(ws, "omega-home") } as NodeJS.ProcessEnv;
    const controller = {
      ...createMockTuiController({ schedule: () => {} }),
      applyDirectoryTrust: () => [] as readonly string[],
    };
    const { lastFrame, stdin } = tracked.render(
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        columns={120}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })}
        workspaceRoot={ws}
        env={env}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    const frame = lastFrame() ?? "";
    const [, footer = ""] = frame.split(KEYS_LINE);
    expect(frame.split(KEYS_LINE)).toHaveLength(2);
    expect(footer.trim()).toBe("");
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
    expect(lastFrame() ?? "").toMatch(/\becho\b/u);
  });
});
