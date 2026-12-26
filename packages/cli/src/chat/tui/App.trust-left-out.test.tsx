/** `/trust` in a trusted folder where a hook came later: the question names it, and an Enter behind the command allows nothing new. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { directoryTrustAllowsRelaxations } from "../directory-trust.js";
import { reviewFolder } from "../folder-review.js";
import { trustFolderAsItIs } from "../trusted-folder.test-helper.js";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
const STATUS = {
  model: "fixture",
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
} as unknown as TuiStatus;
const ENTER = "\r";
const UP = "\u001b[A";
const DOWN = "\u001b[B";
/** No key for so long that the next Enter is one of its own. */
const REST = "rest";

let root: string;
let folder: { readonly workspaceRoot: string; readonly env: NodeJS.ProcessEnv };
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-trust-left-out-")));
  folder = {
    workspaceRoot: path.join(root, "shop"),
    env: { ...process.env, HOME: root, OMEGA_HOME: path.join(root, "home") },
  };
  mkdirSync(path.join(folder.workspaceRoot, ".omega"), { recursive: true });
  mkdirSync(path.join(root, "home"));
});
afterEach(() => {
  cleanup();
  rmSync(root, { recursive: true, force: true });
});
const hooks = (some: Record<string, readonly string[]>): void =>
  writeFileSync(
    path.join(folder.workspaceRoot, ".omega", "hooks.json"),
    JSON.stringify({
      hooks: Object.fromEntries(
        Object.entries(some).map(([event, list]) => [event, list.map((command) => ({ command }))]),
      ),
    }),
  );
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function openTrust(columns = 100, rows = 40) {
  const view = render(
    <ChatApp
      controller={createMockTuiController()}
      initialStatus={STATUS}
      columns={columns}
      rows={rows}
      workspaceRoot={folder.workspaceRoot}
      env={folder.env}
    />,
  );
  await wait(400);
  for (const sign of "/trust") view.stdin.write(sign);
  await wait(200);
  view.stdin.write(ENTER);
  const frame = (): string => (view.lastFrame() ?? "").replace(/\s+/gu, " ");
  await vi.waitFor(() => expect(frame()).toMatch(/trust the folder/iu), { timeout: 5_000 });
  await wait(1_300);
  const press = async (...keys: readonly string[]): Promise<void> => {
    for (const key of keys) {
      if (key === REST) await wait(800);
      else view.stdin.write(key);
      await wait(400);
    }
    await wait(900);
  };
  return { frame, press };
}
const waits = (): readonly string[] =>
  reviewFolder(folder).waiting.map(({ name, refused }) => `${name}${refused ? " refused" : ""}`);
const trusted = (): boolean => directoryTrustAllowsRelaxations(folder);

it.each([
  ["Enter: it stays out, and nobody asks about it again", [ENTER], ["touch new refused"], true],
  ["Up and Enter: it is used too", [UP, ENTER], [], true],
  ["1 alone: nothing changes", ["1"], ["touch new"], true],
  ["1 and an Enter of its own: it is used too", ["1", REST, ENTER], [], true],
  ["Down and Enter: the folder has no yes any more", [DOWN, ENTER], ["touch new"], false],
  ["Esc: nothing changes", ["\u001b"], ["touch new"], true],
  [
    "the word yes means the marked answer, and an Enter of its own takes it",
    [..."yes", ENTER, REST, ENTER],
    ["touch new refused"],
    true,
  ],
] as const)("%s", { timeout: 30_000 }, async (_name, keys, left, stays) => {
  hooks({ SessionStart: ["touch known"] });
  trustFolderAsItIs(folder);
  hooks({ SessionStart: ["touch known", "touch new"] });
  const { frame, press } = await openTrust();
  expect(frame()).toContain(
    'New in this project since you said yes, and left out: "touch new", when a chat starts (.omega/hooks.json).',
  );
  expect(frame()).toMatch(
    /Yes, use it too ❯ Yes, but leave out what is new No, do not trust this folder/u,
  );
  await press(...keys);
  expect(waits()).toEqual(left);
  expect(trusted()).toBe(stays);
});

it("a check that is gone: the question says so, and Enter keeps every step asking", {
  timeout: 30_000,
}, async () => {
  hooks({ PreToolUse: ["check"] });
  trustFolderAsItIs(folder);
  hooks({});
  const { frame, press } = await openTrust();
  expect(frame()).toContain('is gone: "check", before each step');
  expect(frame()).toMatch(
    /Yes, go on without it ❯ Yes, but ask me before each change No, do not trust this folder/u,
  );
  await press(ENTER);
  expect(reviewFolder(folder)).toMatchObject({ asks: false, missing: [{ name: "check" }] });
  expect(trusted()).toBe(true);
  expect(frame()).toContain(
    "Nothing changed: the folder stays trusted, and Omega asks before it does more than read.",
  );
});

it("more than one question holds: each yes covers what it names, and the next question follows by itself", {
  timeout: 40_000,
}, async () => {
  hooks({});
  trustFolderAsItIs(folder);
  const long = (name: string): string => `touch ${name}${"-x".repeat(35)}`;
  hooks({ SessionStart: ["a", "b", "c", "d"].map(long) });
  const { frame, press } = await openTrust(80, 24);
  expect(frame()).not.toContain("of its own");
  await press("1", REST, ENTER);
  await wait(2_000);
  expect(waits()).toHaveLength(2);
  expect(frame()).toMatch(/Yes, use it too ❯ Yes, but leave out what is new/u);
  await press("1", REST, ENTER);
  expect(waits()).toEqual([]);
});

it("a window of a few rows names it too, before what the folder had already", {
  timeout: 30_000,
}, async () => {
  hooks({ SessionStart: ["touch known"] });
  trustFolderAsItIs(folder);
  hooks({ SessionStart: ["touch known", "touch new"] });
  const { frame, press } = await openTrust(80, 16);
  expect(frame()).toMatch(/New in this project since you said yes, and left out: "touch new"/u);
  // It does not stand there whole, so nothing lets it in from here.
  await press("1", REST, ENTER);
  expect(frame()).toContain("Make the window larger to read all of it first.");
  expect(waits()).toEqual(["touch new"]);
  await press(DOWN, ENTER);
  expect(waits()).toEqual(["touch new refused"]);
});

it("where nothing came later the question is the one it was", { timeout: 30_000 }, async () => {
  hooks({ SessionStart: ["touch known"] });
  trustFolderAsItIs(folder);
  const { frame } = await openTrust();
  expect(frame()).toMatch(/❯ Yes Not now, allow nothing more/u);
  expect(frame()).not.toContain("left out");
});
