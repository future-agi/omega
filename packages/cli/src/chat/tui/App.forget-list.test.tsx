/** `/forget` in the full screen: a list to mark in, what a choice in it takes, and a real chat behind it. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, InMemoryDurableRunStore, type ModelProvider } from "@omega/core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { rememberVerifiedUserFact } from "../memory-operator.js";
import type { ForgetShown } from "../named-facts.js";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createLiveTuiController } from "./live-controller.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiMessage, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const STATUS: TuiStatus = {
  ...{ model: "claude-opus-4-8", branch: "main", sandbox: true, turn: 0 },
  ...{ inputTokens: 0, outputTokens: 0, costUsd: 0, costPriced: false },
  ...{ bgTasks: 0, busy: false, statusLabel: "ready" },
};
const [UP, DOWN, ESC, ENTER] = ["\u001b[A", "\u001b[B", "\u001b", "\r"];
/** Longer than a list that opened by itself takes for typing that goes on. */
const CALM_MS = 900;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const flat = (frame: string | undefined): string =>
  (frame ?? "").replace(/[\s│╭╮╰╯─]+/gu, " ").trim();

function open(shown: readonly ForgetShown[], isNamed = true) {
  const forgetUserFact = vi.fn(
    async (_query: string, _isWhole?: boolean, ids?: ReadonlySet<string>) =>
      shown
        .filter(({ id }) => (ids === undefined ? isNamed : ids.has(id ?? "")))
        .map(({ content }) => ({ content, proofSha256: "", verified: true })),
  );
  const controller: ChatTuiController = {
    ...createMockTuiController({ schedule: (fn) => fn() }),
    forgetUserFact,
    previewForgetUserFact: async () => shown,
  };
  const app = render(<ChatApp controller={controller} initialStatus={STATUS} columns={90} />);
  const frame = (): string => flat(app.lastFrame());
  const seen = async (text: string): Promise<void> =>
    vi.waitFor(() => expect(frame()).toContain(text), 5_000);
  const press = async (...keys: readonly string[]): Promise<void> => {
    for (const key of keys) {
      app.stdin.write(key);
      await sleep(60);
    }
  };
  const type = async (line: string): Promise<void> => {
    await seen("Ask anything");
    app.stdin.write(line);
    await sleep(120);
    app.stdin.write(ENTER);
  };
  return { forgetUserFact, seen, press, type, frame };
}
const fact = (id: string, content: string): ForgetShown => ({ id, content, derived: false });
const TEAS = [
  fact("t1", "green tea is for Anna"),
  fact("t2", "I like tea"),
  fact("t3", "the tea stands on the shelf"),
];
const CLOSE = [
  { ...fact("m1", "my dog is called Bello"), isClose: true as const },
  { ...fact("m2", "the wifi name is heron"), isClose: true as const },
];

it("marks what goes, and forgets only that", async () => {
  const { forgetUserFact, seen, press, type, frame } = open(TEAS);
  await type("/forget tea");
  await seen("3 saved facts have “tea”. Forget which?");
  await seen("❯ Keep them all");
  await sleep(CALM_MS);
  await press(DOWN, ENTER); // behind the last line comes the first fact
  await seen("[x] green tea is for Anna");
  await press(DOWN, DOWN, ENTER);
  await seen("Forget the 2 marked");
  await press(DOWN);
  await seen("❯ Forget the 2 marked");
  await press(ENTER);
  await seen(
    "✓ Forgotten, 2 facts: • green tea is for Anna • the tea stands on the shelf /forget undo brings them back.",
  );
  expect(forgetUserFact.mock.calls).toEqual([
    ["tea", false, new Set(["t1", "t3"]), new Set(["t2"])],
  ]);
  expect(frame()).not.toContain("Forget which?");
});

it("begins on the line that keeps everything: Enter pressed twice, or Esc, forgets nothing", async () => {
  for (const keys of [[ENTER, ENTER], [ESC]]) {
    const { forgetUserFact, seen, press, type, frame } = open(TEAS);
    await type("/forget tea");
    await seen("Forget which?");
    await press(ENTER); // with the Enter that sent the line
    await sleep(CALM_MS);
    await press(...keys);
    await seen("Ask anything");
    expect(frame()).not.toContain("Forget which?");
    expect(forgetUserFact).not.toHaveBeenCalled();
    cleanup();
  }
});

it("typing searches, and the last line forgets what the search shows", async () => {
  const { forgetUserFact, seen, press, type } = open(TEAS);
  await type("/forget tea");
  await seen("Forget all 3");
  await sleep(CALM_MS);
  await press("s", "h", "e", "l", "f");
  await seen("Search: shelf");
  await seen("Forget this one");
  await press(DOWN, ENTER);
  await seen("✓ Forgotten: the tea stands on the shelf. /forget undo brings it back.");
  expect(forgetUserFact.mock.calls).toEqual([
    ["tea", false, new Set(["t3"]), new Set(["t1", "t2"])],
  ]);
});

it("asks about one fact with No marked", async () => {
  const { forgetUserFact, seen, press, type } = open([
    TEAS[1]!,
    { content: "a note", derived: true },
  ]);
  await type("/forget I like tea");
  await seen("Forget this? “I like tea” What Omega noted down from it goes too.");
  await seen("❯ No, keep it");
  await press(DOWN, ENTER); // at once: nobody has read the question yet
  await seen("❯ Yes, forget it");
  expect(forgetUserFact).not.toHaveBeenCalled();
  await sleep(CALM_MS);
  await press(ENTER);
  await seen("✓ Forgotten: I like tea.");
  expect(forgetUserFact.mock.calls).toEqual([["I like tea", false, new Set(["t2"]), new Set()]]);
});

it("--yes with words that no fact has all of shows the closest to choose from", async () => {
  const { forgetUserFact, seen, press, type, frame } = open(CLOSE, false);
  await type("/forget the name of my dog --yes");
  await seen(
    "No saved fact has all the words of “the name of my dog” Nothing is gone. These come closest. Enter marks one.",
  );
  await sleep(CALM_MS);
  await press(DOWN, ENTER, UP, UP);
  await seen("❯ Forget the marked one");
  await press(ENTER);
  await seen("✓ Forgotten: my dog is called Bello.");
  expect(frame()).not.toContain("nothing remembered matched");
  expect(forgetUserFact.mock.calls).toEqual([
    ["the name of my dog"],
    ["the name of my dog", false, new Set(["m1"]), new Set(["m2"])],
  ]);
});

it("the chat behind the screen erases what was named, or what was marked", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-forget-list-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const memory = new FileMemoryStore(path.join(dir, "memory.json"));
  const chat = { projectId: "shop", sessionId: "s-1", agentId: "omega-chat" };
  const facts = [
    "my dog is called Bello",
    "my sister lives in Porto",
    "the wifi name is heron",
    "Mein Auto ist rot",
  ];
  for (const one of facts) await rememberVerifiedUserFact(memory, one, chat, "test");
  const provider: ModelProvider = {
    ...{ id: "fixture", supports: ["text"] },
    generate: async () => ({ content: "ok" }),
  };
  const controller = createLiveTuiController({
    io: { provider, memory, sessionStore: new InMemoryDurableRunStore(), workspace: dir },
    args: ["--model", "fixture", "--project", "shop", "--brain-dir", path.join(dir, "brain")],
    workspaceRoot: dir,
  });
  const said: string[] = [];
  const nothing = (): void => undefined;
  const left = async (): Promise<string[]> => (await memory.list()).map(({ content }) => content);
  try {
    await controller.start({
      onMessage: (message: TuiMessage) => void said.push(message.text),
      ...{ onStreamDelta: nothing, onStreamEnd: nothing, onTool: nothing, onThinking: nothing },
      ...{ onStatus: nothing, onApproval: nothing, onModelOptions: nothing },
      ...{ onSocietyTree: nothing, onExit: nothing },
    });
    expect(await controller.forgetUserFact!("the name of my dog")).toEqual([]);
    expect((await left()).sort()).toEqual([...facts].sort());
    const shown = await controller.previewForgetUserFact!("the name of my dog", true);
    expect(shown.map(({ content }) => content).sort()).toEqual([facts[0], facts[2]]);
    expect(shown.every(({ isClose }) => isClose === true)).toBe(true);
    expect((await controller.forgetUserFact!("mein Auto")).map(({ content }) => content)).toEqual([
      facts[3],
    ]);
    const [first] = shown;
    await controller.forgetUserFact!("the name of my dog", false, new Set([first!.id!]));
    expect(await left()).not.toContain(first!.content);
    expect(await left()).toHaveLength(2);
    expect((await controller.undoForgetUserFact!()).map(({ content }) => content)).toEqual([
      first!.content,
    ]);
    expect(await controller.undoForgetUserFact!()).toEqual([]);
    expect(await left()).toHaveLength(3);
  } finally {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
}, 60_000);
