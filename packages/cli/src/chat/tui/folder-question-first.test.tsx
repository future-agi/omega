import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { render } from "ink-testing-library";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";
import { buildTrustCeremony, recordDirectoryTrustDecision } from "../directory-trust.js";
import { trustCeremonyNeededAfterArgv } from "../directory-trust-argv.js";
import type { LongLoad } from "./bottom-rows.js";
import { TRUST_MEANS, TrustPrompt } from "./components/TrustPrompt.js";
import { FolderQuestionFirst, folderToAskAbout } from "./folder-question-first.js";
import { ALONE_MS, NO_KEY_YET } from "./folder-question-keys.js";
import {
  START_READABLE_MS,
  TRUST_CHOOSE,
  TRUST_KEY_HELD,
  TRUST_TOO_EARLY,
  waitWords,
  type FolderBegun,
} from "./folder-question-words.js";
import type { FolderRead } from "./use-directory-trust-inventory.js";
import { noAnswerBefore } from "./prompt-ready.test-helper.js";
import { defaultTuiTheme } from "./theme.js";

const settle = (ms = 60): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const ESC = "\u001b";
const DOWN = `${ESC}[B`;
const UP = `${ESC}[A`;

/** The question on the first screen, with a message line. */
function first(
  columns = 80,
  directory = "/work/shop",
  loads: LongLoad = SHORT,
  rows = 24,
  isKept = true,
) {
  noAnswerBefore();
  const box = { text: "" };
  const begun: { current: FolderBegun } = { current: { since: Date.now(), keys: NO_KEY_YET } };
  const did = { onSend: vi.fn(), onChoice: vi.fn(), onLeave: vi.fn() };
  const draft = {
    read: () => box.text,
    edit: (next: string) => void (box.text = next),
    hasNonWhitespace: () => box.text.trim() !== "",
  };
  const question = () => (
    <FolderQuestionFirst
      theme={defaultTuiTheme}
      columns={columns}
      rows={rows}
      directory={directory}
      isKept={isKept}
      draft={draft}
      begun={begun}
      loads={loads}
      {...did}
    />
  );
  const view = render(question());
  /** The folder has been read behind it. */
  const reads = async (brought = "", means = TRUST_MEANS.asks): Promise<void> => {
    begun.current = { ...begun.current, read: readOf(brought, means) };
    view.rerender(question());
    await settle();
  };
  return { ...view, box, begun, did, reads, frame: () => view.lastFrame() ?? "" };
}

/** What stands in each row, without the empty columns behind it. */
const inRows = (frame: string | undefined): readonly string[] =>
  (frame ?? "").split("\n").map((row) => row.trimEnd());

const SHORT: LongLoad = { loadsFor: 0, checksNewFiles: false };
const ITS_OWN = "It has its own instructions for agents (AGENTS.md).";
const readOf = (brought: string, means: readonly string[]): FolderRead => ({
  directory: "/work/shop",
  brings: { state: "read", mayMarkYes: true },
  words: [...means, brought],
});

/** What the whole question knows of the same folder. */
const bringing = (items: readonly string[]): Partial<ComponentProps<typeof TrustPrompt>> => ({
  folder: "read",
  reach: "asks",
  opensOn: "trusted",
  inventory: {
    directory: "/work/shop",
    groups: items.length === 0 ? [] : [{ kind: "instructions", label: "instruction files", items }],
    total: items.length,
  },
});

/** The whole question behind it, before it has read the folder. */
function whole(
  columns: number,
  words: string,
  begun: FolderBegun,
  directory = "/work/shop",
  read: Partial<ComponentProps<typeof TrustPrompt>> = {},
  rows = 24,
) {
  noAnswerBefore();
  return render(
    <TrustPrompt
      theme={defaultTuiTheme}
      ceremony={buildTrustCeremony({ workspaceRoot: directory, homeDir: "/home/dev" })}
      columns={columns}
      rows={rows}
      onDecide={() => undefined}
      onStrayInput={() => undefined}
      onSent={() => undefined}
      onLeave={() => undefined}
      draft={() => words}
      folder="reading"
      reach="unread"
      opensOn="reduced"
      keepsAnswer
      keysWereTaken
      begun={begun}
      {...read}
    />,
  );
}

describe("the question about the folder on the first screen", () => {
  it.each([
    ["nothing typed", []],
    ["Enter, too early", ["\r"]],
    ["2", ["2"]],
    ["1, too early", ["1"]],
    ["Up, too early", [UP]],
    ["Down", [DOWN]],
    ["words", ["fix the login page"]],
    ["words and Down", ["fix it", DOWN]],
    ["words and Up, too early", ["fix it", UP]],
    ["words and Left", ["fix it", `${ESC}[D`]],
    ["a yes in words", ["yes"]],
    ["a no in words", ["n", "o"]],
    ["words longer than the row", ["fix the login page ".repeat(6)]],
    ["修复", ["修复这个错误".repeat(8)]],
  ] as const)(
    "stands in the same rows as the whole question that takes its place: %s",
    async (_what, keys) => {
      for (const columns of [61, 80, 88, 140]) {
        const card = first(columns);
        for (const key of keys) {
          card.stdin.write(key);
          await settle(20);
        }
        const view = whole(columns, card.box.text, card.begun.current);
        await settle();
        expect(card.frame().split("\n"), `${columns}`).toEqual(
          (view.lastFrame() ?? "").split("\n"),
        );
        expect(card.frame()).toContain("Do you trust the folder shop?");
        card.unmount();
        view.unmount();
      }
    },
  );

  it.each([
    [40, 24],
    [50, 22],
    [60, 20],
    [60, 30],
    [61, 18],
    [80, 20],
    [120, 40],
    [40, 17],
    [60, 14],
    [80, 12],
    [120, 17],
  ])(
    "and in every other window, before and after the folder has been read: %i columns, %i rows",
    async (columns, rows) => {
      for (const reach of ["held", "asks", "free"] as const)
        for (const keys of reach === "free" ? [[], ["fix it"], [DOWN], ["\r"]] : [[]]) {
          const card = first(columns, "/work/shop", SHORT, rows);
          for (const key of keys) {
            card.stdin.write(key);
            await settle(20);
          }
          const before = card.begun.current;
          const same = (read?: Partial<ComponentProps<typeof TrustPrompt>>): void => {
            const view = whole(columns, card.box.text, before, "/work/shop", read, rows);
            expect([columns, rows, keys, inRows(card.frame())]).toEqual([
              columns,
              rows,
              keys,
              inRows(view.lastFrame()),
            ]);
            view.unmount();
          };
          same();
          const high = inRows(card.frame()).length;
          await card.reads("", TRUST_MEANS[reach]);
          expect(card.frame().replace(/[\s│▀▄]+/gu, " ")).toContain(TRUST_MEANS[reach].join(" "));
          expect(inRows(card.frame()).length).toBe(high);
          card.unmount();
        }
    },
    20_000,
  );

  it.each([
    [40, 10],
    [60, 8],
  ])(
    "asks also where only the title and the answers have room: %i columns, %i rows",
    async (columns, rows) => {
      const card = first(columns, "/work/shop", SHORT, rows);
      await card.reads("", TRUST_MEANS.free);
      expect(inRows(card.frame()).length).toBeLessThanOrEqual(rows - 1);
      expect(card.frame()).toContain("Do you trust the folder");
      expect(card.frame()).toContain("Not now, allow nothing more");
      await settle(START_READABLE_MS + 200);
      card.stdin.write("1");
      card.stdin.write("\r");
      await settle();
      expect(card.did.onChoice).not.toHaveBeenCalled();
      expect(card.begun.current.isYes ?? false).toBe(false);
    },
  );

  it.each([
    [80, 24],
    [60, 20],
    [80, 14],
    [34, 24],
  ])(
    "says where the answer counts for this chat only, marks no yes, and a no is not kept: %i columns, %i rows",
    async (columns, rows) => {
      const card = first(columns, "/work/shop", SHORT, rows, false);
      const view = whole(
        columns,
        "",
        card.begun.current,
        "/work/shop",
        { keepsAnswer: false },
        rows,
      );
      expect(inRows(card.frame())).toEqual(inRows(view.lastFrame()));
      view.unmount();
      expect(card.frame()).toMatch(/for this chat only\./iu);
      await card.reads("", TRUST_MEANS.free);
      await settle(START_READABLE_MS + 200);
      expect(card.frame()).not.toContain("❯");
      card.stdin.write("2");
      card.stdin.write("\r");
      await settle();
      expect(card.did.onChoice.mock.calls).toEqual([
        [{ kind: "decide", decision: "reduced", remember: false }],
      ]);
    },
  );

  it("a name that cannot be drawn as it is stands only on the whole question, and no yes counts before that", async () => {
    for (const name of ["/work/shöp", `/work/${"a".repeat(90)}`]) {
      const card = first(80, name);
      await card.reads("", TRUST_MEANS.free);
      expect(card.frame()).toContain("Do you trust the folder?");
      expect(card.frame()).not.toContain("/work");
      expect(card.frame()).not.toContain(TRUST_MEANS.free[0]);
      await settle(START_READABLE_MS + 200);
      card.stdin.write("\r");
      await settle();
      expect(card.begun.current.isYes ?? false).toBe(false);
      card.unmount();
    }
  });

  it("nothing moves when the folder has been read, whether it brings something or not", async () => {
    for (const items of [[], ["AGENTS.md"]] as const) {
      for (const [keys, words] of [
        [[], ""],
        [["1"], ""],
        [[DOWN], ""],
        [["fix it"], "fix it"],
      ] as const) {
        const card = first(80);
        for (const key of keys) {
          card.stdin.write(key);
          await settle(20);
        }
        const view = whole(80, words, card.begun.current, "/work/shop", {
          folder: "read",
          reach: "asks",
          opensOn: "trusted",
          inventory: {
            directory: "/work/shop",
            groups:
              items.length === 0
                ? []
                : [{ kind: "instructions", label: "instruction files", items }],
            total: items.length,
          },
        });
        await settle();
        const places = (frame: string): readonly number[] =>
          [/o you trust/u, /shop$/u, /Yes$/u, /Not now, allow/u, /Esc back/u].map((sign) =>
            frame.split("\n").findIndex((row) => sign.test(row)),
          );
        expect(places(view.lastFrame() ?? ""), JSON.stringify([items, keys])).toEqual(
          places(card.frame()),
        );
        expect(view.lastFrame()).toContain("It still asks before it runs a command.");
        card.unmount();
        view.unmount();
      }
    }
  });

  it("gives no yes, says so, and takes what leads away from one", async () => {
    const card = first();
    expect(card.frame()).toContain("Omega is still starting · Esc back"); // nothing is marked, so Enter chooses nothing
    for (const [key, says] of [
      ["\r", "Not yet: Omega is still starting · Esc back"],
      ["1", TRUST_CHOOSE],
      ["\r", TRUST_CHOOSE],
      [UP, TRUST_CHOOSE],
      ["\r", TRUST_CHOOSE],
    ] as const) {
      card.stdin.write(key);
      await settle(20);
      expect(card.frame()).toContain(says);
      expect(card.frame()).toContain("Omega is still starting · Esc back"); // Up and Down do not say yes either
    }
    await settle(START_READABLE_MS);
    for (const key of ["\r", "1", "\r", UP, "\r"]) {
      card.stdin.write(key);
      await settle(20);
    }
    expect(card.did.onChoice).not.toHaveBeenCalled();
    expect(card.begun.current.keys.isOwnGone).toBe(true);
    card.stdin.write("2");
    await settle();
    expect(card.frame()).toContain("❯ Not now, allow nothing more");
    card.stdin.write(ESC);
    await vi.waitFor(() => expect(card.did.onChoice.mock.calls).toEqual([[{ kind: "later" }]]));
  });

  it.each([
    ["Down", DOWN],
    ["2", "2"],
  ])(
    "Not now, marked with %s, is answered with Enter once the question has stood",
    async (_what, key) => {
      const card = first();
      card.stdin.write(key);
      await settle(20);
      card.stdin.write("\r");
      await settle();
      expect(card.did.onChoice).not.toHaveBeenCalled();
      expect(card.frame()).toContain("Wait a moment, then press Enter once · Esc back");
      await settle(1_050); // sooner it could be the first repeat of a key that is held down
      expect(card.frame()).toContain("Now press Enter once · Esc back");
      card.stdin.write("\r");
      await vi.waitFor(() =>
        expect(card.did.onChoice.mock.calls).toEqual([
          [{ kind: "decide", decision: "reduced", remember: true }],
        ]),
      );
    },
  );

  it("an Enter that is held down answers nothing, and one behind it does", async () => {
    const card = first();
    card.stdin.write(DOWN);
    for (let repeat = 0; repeat < 60; repeat += 1) {
      await settle(40);
      card.stdin.write("\r");
    }
    expect(card.did.onChoice).not.toHaveBeenCalled();
    await settle(1_050);
    card.stdin.write("\r");
    await vi.waitFor(() => expect(card.did.onChoice).toHaveBeenCalledTimes(1));
  });

  it("a no in words answers, exit leaves, and other words are sent", async () => {
    const no = first();
    no.stdin.write("no");
    await settle();
    no.stdin.write("\r");
    await vi.waitFor(() =>
      expect(no.did.onChoice.mock.calls).toEqual([
        [{ kind: "decide", decision: "reduced", remember: true }],
      ]),
    );
    expect(no.box.text).toBe("");
    const exit = first();
    exit.stdin.write("exit");
    await settle();
    exit.stdin.write("\r");
    await vi.waitFor(() => expect(exit.did.onLeave).toHaveBeenCalledTimes(1));
    const words = first();
    words.stdin.write("fix it");
    await settle();
    words.stdin.write("\r");
    await vi.waitFor(() => expect(words.did.onSend).toHaveBeenCalledTimes(1));
    expect(words.box.text).toBe("fix it");
  });
});

describe("once the folder has been read behind it", () => {
  it.each([
    ["nothing", "", []],
    ["instructions", ITS_OWN, ["AGENTS.md"]],
  ] as const)(
    "says what a yes means in the same rows as the whole question: %s",
    async (_what, brought, items) => {
      for (const columns of [76, 80, 140]) {
        const card = first(columns);
        await card.reads(brought);
        const view = whole(columns, "", card.begun.current, "/work/shop", bringing(items));
        await settle();
        const rows = (view.lastFrame() ?? "").replace(
          "Show what the folder brings",
          " ".repeat(27),
        );
        expect(inRows(card.frame()), `${columns}`).toEqual(inRows(rows));
        expect(card.frame()).toContain("❯ Yes");
        expect(card.frame()).toContain(TRUST_TOO_EARLY);
        expect(card.frame()).toContain(brought);
        card.unmount();
        view.unmount();
      }
    },
  );

  it("leaves words without a row of their own to the whole question", async () => {
    const card = first(61);
    await card.reads(`${ITS_OWN.slice(0, -1)}, 3 skills and agents of its own.`, TRUST_MEANS.held);
    await settle(START_READABLE_MS + 100);
    expect(card.frame()).not.toContain("tests and scripts");
    expect(card.begun.current.stood).toBeUndefined();
    for (const key of ["\r", "1", "\r"]) {
      card.stdin.write(key);
      await settle(20);
    }
    expect(card.begun.current.isYes).not.toBe(true);
  });

  it("keeps an Enter on Yes for the whole question, once its words have stood", async () => {
    const card = first();
    await card.reads();
    await settle(START_READABLE_MS - 250);
    expect(card.frame()).toContain(waitWords("soon", false));
    card.stdin.write("\r");
    await settle(20);
    expect(card.begun.current.isYes).toBe(false);
    // It was the only key, so the chat gives the yes for it, and nobody has to press again.
    expect(card.frame()).toContain("Yes, as soon as Omega has started · Esc back");
    await settle(1_050);
    expect(card.frame()).toContain("Yes, as soon as Omega has started · Esc back");
    card.stdin.write("\r");
    await settle(20);
    expect(card.begun.current.isYes).toBe(true);
    expect(card.frame()).toContain("❯ Yes");
    expect(card.frame()).toContain("Yes, as soon as Omega has started · Esc back");
    const rows = card.frame().split("\n").length;
    card.stdin.write("\r"); // so the first one was held down
    await settle(20);
    expect(card.begun.current.isYes).toBe(false);
    expect(card.frame()).toContain(`${TRUST_KEY_HELD} · Esc back`);
    expect(card.frame().split("\n")).toHaveLength(rows);
    expect(card.did.onChoice).not.toHaveBeenCalled();
  });

  it("says that Enter counts only when it does: behind an early one, and behind taps in a quick rhythm", async () => {
    const card = first();
    await card.reads();
    await settle(START_READABLE_MS - 250);
    card.stdin.write("\r");
    await settle(700); // a yes counts by now, but an Enter could be the first repeat of a held key
    expect(card.frame()).toContain("Yes, as soon as Omega has started · Esc back");
    for (let tap = 0; tap < 4; tap += 1) {
      card.stdin.write("\r");
      await settle(500);
      expect(card.frame()).toContain(`${TRUST_KEY_HELD} · Esc back`);
    }
    await settle(ALONE_MS - 400);
    expect(card.frame()).toContain("Now press Enter once · Esc back");
    card.stdin.write("\r");
    await settle(20);
    expect(card.begun.current.isYes).toBe(true);
    expect(card.did.onChoice).not.toHaveBeenCalled();
  });

  it("says that Enter marks Yes behind a yes in words only when it does", async () => {
    const card = first();
    await card.reads();
    card.stdin.write("y");
    await settle(20);
    expect(card.frame()).toContain(`${waitWords("soon", false)} · Esc back`);
    card.stdin.write("\r");
    await settle(20);
    expect(card.frame()).toContain(`${waitWords("soon", false)} · Esc back`);
    expect(card.box.text).toBe("y");
    await settle(START_READABLE_MS + 200);
    expect(card.frame()).toContain("Enter marks Yes · Esc back");
    const chat = await taken({ since: Date.now() - 100, stood: undefined }, 10, "y");
    expect(chat.view.lastFrame()).toContain(`${waitWords("soon", false)} · Esc back`);
    await settle(1_400);
    expect(chat.view.lastFrame()).toContain("Enter marks Yes · Esc back");
  });

  it.each([
    [500, 333],
    [500, 450],
    [500, 550],
    [1_000, 400],
  ])(
    "an Enter that is held down since before is given no yes where keys repeat slowly: %i ms, then every %i ms",
    async (delay, rhythm) => {
      const card = first();
      card.stdin.write("\r");
      await card.reads();
      await settle(delay - 60);
      for (let repeat = 0; repeat < 6; repeat += 1) {
        card.stdin.write("\r");
        await settle(rhythm);
      }
      expect(card.begun.current.isYes).toBe(false);
      const { enterRun, enterAt } = card.begun.current;
      expect([enterRun, typeof enterAt]).toEqual(["held", "number"]); // the whole question goes on from there
    },
  );

  it.each([
    [80, 2, false, "Omega is still starting · Esc back"],
    [80, 4, false, "Omega is still starting, 4 s · Esc back"],
    [80, 6, true, "First start: Windows checks the new files, 6 s of up to 30 · Esc back"],
    [61, 16, true, "Omega is still starting, 16 s · Esc back"],
  ])(
    "at %i columns, after %i s, the row says how long it takes",
    async (columns, loadsFor, checksNewFiles, says) => {
      const card = first(columns, "/work/shop", { loadsFor, checksNewFiles });
      expect(card.frame()).toContain(says);
      const rows = card.frame().split("\n").length;
      card.stdin.write("\r");
      await settle(20);
      expect(card.frame()).toMatch(/Not yet[:.] /u);
      expect(card.frame().split("\n")).toHaveLength(rows);
      card.unmount();
    },
  );

  it.each([
    ["Down", DOWN],
    ["2", "2"],
    ["a letter", "x"],
    ["Backspace", "\u007f"],
  ])("another key takes it back: %s", async (_what, key) => {
    const card = first();
    await card.reads();
    await settle(START_READABLE_MS + 100);
    card.stdin.write("\r");
    await settle(20);
    expect(card.begun.current.isYes).toBe(true);
    card.stdin.write(key);
    await settle(20);
    expect(card.begun.current.isYes).toBe(false);
  });

  it("an Enter that is held down since before says no yes", async () => {
    const card = first();
    card.stdin.write("\r");
    await settle(400);
    await card.reads();
    for (let repeat = 0; repeat < 60; repeat += 1) {
      card.stdin.write("\r");
      await settle(30);
      expect(card.begun.current.isYes).not.toBe(true);
    }
  });

  it("counts only time in which keys were read, and none from before a stop", async () => {
    const card = first();
    await card.reads();
    const until = performance.now() + START_READABLE_MS + 100;
    while (performance.now() < until); // the code of the chat is being loaded
    card.stdin.write("\r");
    await settle(20);
    expect(card.begun.current.isYes).toBe(false);
    const stopped = first();
    await stopped.reads();
    await settle(START_READABLE_MS + 100);
    stopped.stdin.write("\r");
    process.emit("SIGCONT", "SIGCONT");
    stopped.stdin.write("\r");
    await settle(20);
    expect(stopped.begun.current.isYes).toBe(false);
  });

  /** The whole question, `after` milliseconds after it took the place of the first one. */
  const taken = async (begun: Partial<FolderBegun>, after: number, ...keys: readonly string[]) => {
    const onDecide = vi.fn();
    const stood = {
      words: [...TRUST_MEANS.asks, ""].join("\n"),
      size: "80x24",
      since: Date.now() - 700,
      isRead: false,
    };
    const start = { since: Date.now() - 1_500, keys: NO_KEY_YET, stood, ...begun };
    let words = "";
    const box = {
      draft: () => words,
      onStrayInput: (text: string) => void (words += text),
      onStrayErase: () => void (words = words.slice(0, -1)),
    };
    const view = whole(80, "", start, "/work/shop", { ...bringing([]), ...box, onDecide });
    await settle(after);
    for (const key of keys) view.stdin.write(key);
    await settle(100);
    return { view, onDecide };
  };
  const YES = [[{ kind: "decide", decision: "trusted", remember: true }]];
  const stood = { words: [...TRUST_MEANS.asks, ""].join("\n"), size: "80x24", isRead: true };

  it("the time of the same words counts for a yes there, but not for a key that can be from before", async () => {
    expect((await taken({}, 250, "\r")).onDecide.mock.calls).toEqual(YES);
    const early = await taken({}, 20, "\r");
    expect(early.onDecide).not.toHaveBeenCalled();
    const read = { stood: { ...stood, since: Date.now() - 700 } };
    const { view, onDecide } = await taken(read, 0);
    for (const frame of view.frames.filter((one) => one.includes("❯ Yes")))
      expect(frame).toContain("Enter chooses");
    view.stdin.write("\r");
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual(YES));
    expect((await taken(read, 20, "\r")).onDecide.mock.calls).toEqual(YES);
  });

  it.each([
    ["other words", { ...stood, words: TRUST_MEANS.held.join("\n"), since: 700 }],
    ["another window", { ...stood, size: "100x24", since: 700 }],
    ["not for long enough", { ...stood, isRead: false, since: 100 }],
  ])("else its own time counts: %s", async (_what, { since, ...said }) => {
    const before = { stood: { ...said, since: Date.now() - since } };
    expect((await taken(before, 250, "\r")).onDecide).not.toHaveBeenCalled();
    const { view, onDecide } = await taken({ ...before, isYes: true }, 1_300);
    expect(onDecide).not.toHaveBeenCalled(); // the Enter from before is void
    view.stdin.write("\r");
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual(YES));
  });

  it("a no counts there from the first picture on, when the question had stood for long enough before", async () => {
    const NOT = [[{ kind: "decide", decision: "reduced", remember: true }]];
    const read = { stood: { ...stood, since: Date.now() - 700 } };
    for (const keys of [
      ["2", "\r"],
      [DOWN, "\r"],
      ["n", "\r"],
    ]) {
      const { onDecide } = await taken({ ...read, hasStood: true }, 10, ...keys);
      expect([keys, onDecide.mock.calls]).toEqual([keys, NOT]);
    }
    const early = await taken({ ...read, since: Date.now() - 300 }, 10, "2", "\r");
    expect(early.onDecide).not.toHaveBeenCalled();
    // A yes in words needs its letter pressed on the chat's own time.
    const word = await taken({ ...read, hasStood: true }, 10, "y", "\r");
    await settle(300);
    expect(word.onDecide).not.toHaveBeenCalled();
    const card = first();
    expect(card.begun.current.hasStood).toBeUndefined();
    await settle(START_READABLE_MS + 100);
    expect(card.begun.current.hasStood).toBe(true);
  });

  it("gives the yes that was taken on the first screen, unless another key comes", async () => {
    const isRead = { isYes: true, stood: { ...stood, since: Date.now() - 700 } };
    const { onDecide } = await taken({ ...isRead, enterAt: Date.now(), enterRun: "first" }, 10);
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual(YES));
    // Behind one that did nothing it has to stay alone, also over the change.
    const alone = await taken({ ...isRead, enterAt: Date.now(), enterRun: "again" }, 200);
    expect(alone.onDecide).not.toHaveBeenCalled();
    await settle(ALONE_MS); // that time counts once, not on each of the two screens
    expect(alone.onDecide.mock.calls).toEqual(YES);
    const held = await taken({ ...isRead, enterAt: Date.now(), enterRun: "again" }, 200, "\r");
    await settle(1_000);
    expect(held.onDecide).not.toHaveBeenCalled();
    const left = await taken(isRead, 0, ESC);
    await settle(300);
    expect(left.onDecide.mock.calls).toEqual([[{ kind: "later" }]]);
    const other = await taken(isRead, 0, DOWN);
    await settle(300);
    expect(other.onDecide).not.toHaveBeenCalled();
  });
});

describe("which folder the first screen asks about", () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-first-")));
  const home = path.join(base, "ada");
  const make = (name: string): string => {
    const folder = path.join(home, name);
    mkdirSync(folder, { recursive: true });
    return folder;
  };
  const env = { HOME: home, OMEGA_HOME: path.join(home, ".omega") };
  const terminal = { isTTY: true, columns: 120, rows: 30 };

  it("asks where the chat behind it asks, and nowhere else", () => {
    const [shop, decided, no] = [make("shop"), make("decided"), make("no")];
    recordDirectoryTrustDecision({
      workspaceRoot: decided,
      decision: "trusted",
      sessionId: "s",
      env,
    });
    recordDirectoryTrustDecision({ workspaceRoot: no, decision: "reduced", sessionId: "s", env });
    for (const folder of [
      shop,
      decided,
      no,
      home,
      path.join(home, "Desktop"),
      path.parse(home).root,
    ]) {
      const asks = trustCeremonyNeededAfterArgv({}, { workspaceRoot: folder, env });
      expect([folder, folderToAskAbout(folder, env, terminal)]).toEqual([
        folder,
        asks ? folder : undefined,
      ]);
    }
    expect(folderToAskAbout(shop, { ...env, CI: "true" }, terminal)).toBeUndefined();
    expect(folderToAskAbout(shop, env, { ...terminal, isTTY: false })).toBeUndefined();
  });

  it("leaves a name or a window to the whole question, where that would look different, but not on a screen of its own", () => {
    const own = { ...terminal, isOwnScreen: true };
    const shop = make("shop");
    for (const size of [{ columns: 60 }, { rows: 21 }, { columns: shop.length + 3 }]) {
      expect(folderToAskAbout(shop, env, { ...terminal, ...size })).toBeUndefined();
      expect(folderToAskAbout(shop, env, { ...own, ...size })).toBe(shop);
    }
    for (const name of ["sh\u200bop", "店", "sk-ant-made-up-FAKEfakeFAKE0000"]) {
      expect(folderToAskAbout(make(name), env, { ...terminal, columns: 200 })).toBeUndefined();
      expect(folderToAskAbout(make(name), env, { ...own, columns: 200 })).toBe(make(name));
    }
    expect(folderToAskAbout(home, env, own)).toBeUndefined();
  });
});
