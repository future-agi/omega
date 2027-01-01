/** When an Enter counts at a card that has its yes marked: as soon as the card could be read, and never as the second tap of the Enter before. */
import { setTimeout as pause } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import type {
  ChatTuiController,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiStatus,
} from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);
const STATUS = {
  model: "workspace",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
} as TuiStatus;
const ENTER = "\r";
const change = (id: string): TuiApprovalRequest => ({
  id,
  command: `edit ${id}.js`,
  risk: "high",
  factor: "file_edit",
  kind: "file_edit",
  detail: "@@ -1,1 +1,1 @@\n-return [...arr];\n+return [...new Set(arr)];",
  allowedDecisions: ["deny", "once"],
  workspaceContained: true,
  fromLocalGate: true,
});

/** A message is sent with Enter, and the card stands `cardMs` later. Then the keys, at their times (ms) after the card was drawn. */
async function play(
  cardMs: number,
  keys: readonly (readonly [at: number, key: string])[],
  card = change,
) {
  let handlers: TuiEventHandlers | undefined;
  const decided: string[] = [];
  const controller = {
    start(next: TuiEventHandlers) {
      handlers = next;
      next.onStatus({ busy: false, statusLabel: "ready" });
    },
    submit: vi.fn(),
    interrupt: vi.fn(),
    stop: vi.fn(),
    resolveApproval: async (id: string, decision: string) => void decided.push(`${id} ${decision}`),
  } as unknown as ChatTuiController;
  const { lastFrame, stdin } = render(
    <ChatApp controller={controller} initialStatus={STATUS} columns={110} rows={40} />,
  );
  const frame = (): string => lastFrame() ?? "";
  await vi.waitFor(() => expect(frame()).toContain("Ask anything"));
  for (const key of ["h", "i"]) {
    stdin.write(key);
    await pause(90);
  }
  await pause(200);
  const sent = performance.now();
  stdin.write(ENTER);
  await pause(Math.max(0, sent + cardMs - performance.now()));
  handlers!.onApproval(card("one"));
  while (!frame().includes("one.js")) await pause(2);
  const drawn = performance.now();
  const said: string[] = [];
  for (const [at, key] of keys) {
    await pause(Math.max(0, drawn + at - performance.now()));
    stdin.write(key);
    await pause(60);
    said.push(frame());
  }
  await pause(1_000);
  return { decided, said, sinceSent: drawn - sent };
}

it.each([
  [500, 600],
  [500, 350],
  [1_000, 350],
  [1_600, 600],
  [200, 700],
])(
  "one Enter counts: the card %i ms behind the message, the Enter %i ms behind the card",
  async (card, enter) => {
    expect((await play(card, [[enter, ENTER]])).decided).toEqual(["one once"]);
  },
  20_000,
);

it.each([
  [50, 330],
  [20, 120],
  [100, 250],
])(
  "a second tap of the Enter that sent the message is no yes, says so, and the next one counts: %i ms, %i ms",
  async (card, enter) => {
    const first = await play(card, [[enter, ENTER]]);
    expect(first.decided).toEqual([]);
    cleanup();
    const { decided, said } = await play(card, [
      [enter, ENTER],
      [enter + 700, ENTER],
    ]);
    expect(said[0]).toMatch(/Wait a moment, then press Enter once|too early/u);
    expect(decided).toEqual(["one once"]);
  },
  20_000,
);

it("an Enter that is held down never says yes", async () => {
  for (const [first, every] of [
    [250, 33],
    [500, 33],
    [500, 90],
    [1_000, 60],
    [375, 300],
    [500, 450],
    [250, 500],
    [1_020, 330],
    [1_800, 90],
  ] as const) {
    const count = Math.min(30, Math.max(8, Math.ceil(3_500 / every)));
    const keys: [number, string][] = Array.from({ length: count }, (_, k) => [
      Math.max(0, first - 200) + k * every,
      ENTER,
    ]);
    // The key went down with the message and comes again and again.
    expect((await playHeld(200, keys)).decided, `${first} ms, then every ${every} ms`).toEqual([]);
    cleanup();
  }
}, 60_000);

/** In a trusted folder the first change to a file begins with the yes for all of them, and the card marks that itself. */
const forTheChat = (id: string): TuiApprovalRequest =>
  ({
    ...change(id),
    allowedDecisions: ["deny", "once", "session"],
    yes: {
      act: `Omega wants to change ${id}.js`,
      brief: "all edits in this folder",
      chatFirst: true,
      takesBack: true,
    },
  }) as TuiApprovalRequest;

it("the yes for the whole chat that the card marks itself has to be seen first, and the Enter behind a refused one counts", async () => {
  for (const [card, enter] of [
    [700, 400],
    [1_500, 700],
    [2_500, 1_100],
  ] as const) {
    const { decided, said } = await play(
      card,
      [
        [enter, ENTER],
        [Math.max(1_300, enter + 400), ENTER],
      ],
      forTheChat,
    );
    expect(said[0]).toMatch(/❯ (?:1\. )?Yes, and all edits/u);
    expect(said[0]).toContain("Wait a moment, then press Enter once");
    expect(
      decided,
      `the card ${card} ms behind the message, the Enter ${enter} ms behind the card`,
    ).toEqual(["one session"]);
    cleanup();
  }
  expect((await play(1_500, [[500, ENTER]], forTheChat)).decided).toEqual([]);
  cleanup();
  // Who has moved the mark has seen the card.
  expect(
    (
      await play(
        1_500,
        [
          [400, "\u001b[B"],
          [480, ENTER],
        ],
        forTheChat,
      )
    ).decided,
  ).toEqual(["one once"]);
}, 60_000);

it("an Enter that can still be one that is held down is shown as taken at once", async () => {
  const { decided, said } = await play(700, [[400, ENTER]]);
  expect(said[0]).toMatch(/Enter: .*counts in a moment/u);
  expect(decided).toEqual(["one once"]);
}, 20_000);

it("a 1 is seen at once, and an Enter within its wait confirms it and is used up", async () => {
  for (const enter of [80, 300, 600]) {
    const { decided, said } = await play(1_000, [
      [400, "1"],
      [400 + enter, ENTER],
    ]);
    expect(said[0], "the card shows the 1 while it waits").toMatch(/1: .*counts in a moment/u);
    expect(decided, `Enter ${enter} ms behind the 1`).toEqual(["one once"]);
    cleanup();
  }
}, 30_000);

/** As {@link play}, with the keys on time and nothing between them. */
async function playHeld(cardMs: number, keys: readonly (readonly [number, string])[]) {
  let handlers: TuiEventHandlers | undefined;
  const decided: string[] = [];
  const controller = {
    start(next: TuiEventHandlers) {
      handlers = next;
      next.onStatus({ busy: false, statusLabel: "ready" });
    },
    submit: vi.fn(),
    interrupt: vi.fn(),
    stop: vi.fn(),
    resolveApproval: async (id: string, decision: string) => void decided.push(`${id} ${decision}`),
  } as unknown as ChatTuiController;
  const { lastFrame, stdin } = render(
    <ChatApp controller={controller} initialStatus={STATUS} columns={110} rows={40} />,
  );
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
  stdin.write("h");
  await pause(300);
  const sent = performance.now();
  stdin.write(ENTER);
  const card = setTimeout(() => handlers!.onApproval(change("one")), cardMs);
  for (const [at, key] of keys) {
    await pause(Math.max(0, sent + 200 + at - performance.now()));
    stdin.write(key);
  }
  await pause(300);
  clearTimeout(card);
  return { decided };
}
