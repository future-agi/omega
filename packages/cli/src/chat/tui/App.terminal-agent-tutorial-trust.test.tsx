/**
 * the terminal-agent tutorial's trust-card keys, pressed on the launch card the page describes.
 *
 * At 8344da3f, step 1 of docs/public-docs/tutorials/terminal-agent.md said "Press Space to tick remember, then Enter to
 * trust this project; Enter alone trusts it for this session only." The launch card opens on "run reduced", so those
 * keys saved `reduced` in `decisions.json`, and step 3's `node test.mjs` then asked for approval (`reduced_directory`).
 *
 * This reads the page's key sentence, presses its keys in order on the launch card of a fresh Omega home, and checks
 * the decisions file the card writes. It drives the card at the Ink level (the full ChatApp, real trust log), not a pty.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { promptTakesEnter } from "./prompt-ready.test-helper.js";
import type { ChatTuiController, TuiStatus } from "./types.js";
import { buildTrustCeremony, directoryTrustStorePath } from "../directory-trust.js";

const PAGE = fileURLToPath(new URL("../../../../../docs/public-docs/tutorials/terminal-agent.md", import.meta.url));

const { render, cleanup } = createTrackedInkRenderer();
const scratch: string[] = [];
afterEach(() => {
  cleanup();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

/** The bytes a terminal sends for each key the page names. */
const KEY_BYTES: Record<string, string> = { "↑": "\x1b[A", Space: " ", Enter: "\r" };
/** What the card shows once it has taken a key. */
const KEY_SHOWS: Record<string, string> = { "↑": "❯ trust this directory", Space: "[x] remember (space)" };

const flat = (frame: string | undefined): string => (frame ?? "").replace(/[│╭╮╰╯─]/gu, " ").replace(/\s+/gu, " ").trim();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The page's instruction for trusting the project from the card: the "Press …" sentence in step 1's trust paragraph. */
function documentedTrustSentence(): string {
  const page = readFileSync(PAGE, "utf8");
  const paragraph = page.split("\n").find((line) => line.startsWith("In a terminal, `omega chat` opens its full-screen interface."));
  expect(paragraph, "step 1's trust paragraph").toBeDefined();
  const sentence = paragraph!.split(/(?<=[.:])\s+/u).find((part) => part.startsWith("Press ") && part.includes("Enter"));
  expect(sentence, "the sentence that tells the reader which keys trust the project").toBeDefined();
  return sentence!;
}

/** The keys a sentence names, in the order it names them. */
function keysIn(sentence: string): string[] {
  return [...sentence.matchAll(/↑|\bSpace\b|\bEnter\b/gu)].map((match) => match[0]);
}

function freshProject(): { ws: string; env: NodeJS.ProcessEnv } {
  const ws = mkdtempSync(path.join(tmpdir(), "omega-tutorial-trust-"));
  scratch.push(ws);
  writeFileSync(path.join(ws, "README.md"), "# greet\n");
  return { ws, env: { OMEGA_HOME: path.join(ws, "omega-home") } as NodeJS.ProcessEnv };
}

function controller(): ChatTuiController {
  return { ...createMockTuiController({ schedule: () => {} }), applyDirectoryTrust: vi.fn(() => [] as readonly string[]) };
}

/** Open the launch card on a directory with no decision, press `keys`, and return the decisions file's entries. */
async function pressOnLaunchCard(keys: readonly string[]): Promise<Array<{ decision: string }>> {
  const { ws, env } = freshProject();
  const { lastFrame, stdin } = render(
    <ChatApp controller={controller()} initialStatus={STATUS} columns={100}
      trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
  );
  await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
  // A person reads the card first; Space and Enter count only once the card could be read (consent rules 9 and 10).
  await promptTakesEnter();
  for (const key of keys) {
    const bytes = KEY_BYTES[key];
    expect(bytes, `a key the page names: ${key}`).toBeDefined();
    stdin.write(bytes!);
    const shows = KEY_SHOWS[key];
    if (shows !== undefined) await vi.waitFor(() => expect(flat(lastFrame())).toContain(shows), { timeout: 4_000 });
    await sleep(50); // the next key comes after the frame that shows this one
  }
  await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/trust check/i));
  await sleep(50);
  expect(flat(lastFrame())).not.toMatch(/trust check/i);
  const parsed = JSON.parse(readFileSync(directoryTrustStorePath(env), "utf8")) as { entries: Array<{ decision: string }> };
  return parsed.entries;
}

describe("terminal-agent tutorial — the trust-card keys the page documents", () => {
  it("the page names ↑, Space, Enter, and no longer says Space then Enter trusts", () => {
    const sentence = documentedTrustSentence();
    expect(keysIn(sentence)).toEqual(["↑", "Space", "Enter"]);
    const page = readFileSync(PAGE, "utf8");
    expect(page).not.toContain("Press Space to tick remember, then Enter to trust this project");
    expect(page).not.toContain("Enter alone trusts it for this session only");
    expect(page).toContain("omega permissions trust-directory trusted");
  });

  it("pressing the page's keys on a fresh launch card saves `trusted` in decisions.json", async () => {
    const entries = await pressOnLaunchCard(keysIn(documentedTrustSentence()));
    expect(entries.map((entry) => entry.decision)).toEqual(["trusted"]);
  });

  it("control: the old wording's Space then Enter saves `reduced` (the card opens on run reduced)", async () => {
    const entries = await pressOnLaunchCard(["Space", "Enter"]);
    expect(entries.map((entry) => entry.decision)).toEqual(["reduced"]);
  });
});
