import { describe, expect, it } from "vitest";
import { cellWidth } from "../cell-width.js";
import {
  LIST_BELOW,
  NOTHING_RUNS,
  contextNow,
  type BottomPart,
  contextOnScreen,
  contextPart,
  firstBottomRow,
  fitBottomRow,
  STAYS,
  levelPart,
  needsSentence,
  runningNow,
  type FirstRow,
  type RunningNow,
} from "./bottom-rows.js";
import type { TrayEntry } from "./background-tray.js";
import type { TuiStatus } from "./types.js";

type ContextStatus = Parameters<typeof contextNow>[0];
type Parts = NonNullable<TuiStatus["contextSegments"]>;

const NOW = 100_000_000;
const works = (...labels: string[]): RunningNow["works"] =>
  labels.map((label, index) => ({ label, since: NOW - (index + 1) * 63_000 }));
const window = (more: Partial<ContextStatus> = {}, parts: Partial<Parts> = {}): ContextStatus => ({
  contextUsed: 76_000,
  contextMax: 200_000,
  contextSegments: {
    system: 9_000,
    pins: 0,
    history: 58_000,
    toolSchemas: 9_000,
    estimated: false,
    ...parts,
  },
  ...more,
});
const context = () => contextPart(contextNow(window())!, false);
const row = (columns: number, facts: Partial<FirstRow> = {}): string =>
  fitBottomRow(
    firstBottomRow({
      mode: "default",
      running: NOTHING_RUNS,
      context: context(),
      now: NOW,
      folderTrusted: true,
      ...facts,
    }),
    columns,
  )
    .map(({ before, text }) => `${before}${text}`)
    .join("");

describe("the permission level at the bottom", () => {
  it.each([
    ["default", "asks first"],
    ["auto-edit", "edits without asking"],
    ["plan", "only plans"],
    ["read-only", "read only"],
    ["full-access", "rarely asks"],
  ])("%s: %s", (mode, words) => {
    expect(row(80, { mode })).toBe(`${words} · 62% context left`);
  });

  it("says how many answers stand beside it, where the level would say too much, and drops that first", () => {
    expect(row(80, { mode: "default", allowedInChat: 1 })).toBe(
      "asks first, 1 allowed · 62% context left",
    );
    expect(row(32, { mode: "default", allowedInChat: 1 })).toBe("asks first · 62% context left");
    expect(row(80, { folderTrusted: false, allowedInChat: 1 })).toBe(
      "asks first, 1 allowed, folder not trusted · 62% context left",
    );
    expect(row(50, { folderTrusted: false, allowedInChat: 1 })).toBe(
      "asks first, folder not trusted · 62% context left",
    );
    // The yes to all edits is in the words of the level.
    expect(row(80, { mode: "default", allowedInChat: 1, editsAllowed: true })).toBe(
      "asks before commands · 62% context left",
    );
    expect(row(80, { mode: "default", allowedInChat: 3, editsAllowed: true })).toBe(
      "asks before commands, 2 allowed · 62% context left",
    );
    expect(row(80, { mode: "full-access", allowedInChat: 2 })).toBe(
      "rarely asks · 62% context left",
    );
  });

  it("stands out only when everything is allowed", () => {
    const loud = ["default", "auto-edit", "plan", "read-only", "full-access"].filter(
      (mode) => levelPart({ mode }).tone === "warn",
    );
    expect(loud).toEqual(["full-access"]);
    expect(levelPart({ mode: "full-access" }).bold).toBe(true);
    expect(levelPart({ mode: "default", folderTrusted: false }).tone).toBe("warn");
  });

  it("is not guessed before the settings are read", () => {
    expect(row(80, { mode: undefined })).toBe("reading your settings · 62% context left");
    expect(row(80, { mode: undefined, start: { loadsFor: 2, checksNewFiles: false } })).toBe("reading your settings · 62% context left");
    expect(row(80, { mode: undefined, start: { loadsFor: 4, checksNewFiles: false } })).toBe("still loading, 4 s · 62% context left");
    expect(row(80, { mode: undefined, start: { loadsFor: 0, checksNewFiles: true } })).toContain("First start: Windows checks the new files, up to 30 s");
    expect(row(80, { mode: undefined, start: { loadsFor: 17, checksNewFiles: true } })).toContain("First start: Windows checks the new files, 17 s of up to 30");
    expect(row(80, { mode: undefined, start: { loadsFor: 41, checksNewFiles: true } })).toContain("First start: Windows checks the new files, 41 s");
    const narrow = (columns: number, loadsFor: number): string => row(columns, { mode: undefined, start: { loadsFor, checksNewFiles: true } });
    expect(narrow(66, 17)).toContain("First start: Windows checks new files, 17 s");
    expect(narrow(52, 17)).toContain("Windows checks new files, 17 s");
    expect(narrow(28, 17)).toContain("still loading, 17 s");
    expect(row(28, { mode: undefined, start: { loadsFor: 4, checksNewFiles: false } })).toContain("still loading, 4 s");
    expect(row(80, { mode: undefined, start: { waitsFor: "the saved chat" } })).toBe("still starting, waits for the saved chat · 62% context left");
    expect(row(80, { mode: undefined, start: "ended" })).toBe("not started, / and Enter choose a model · 62% context left");
    expect(row(80, { mode: "default", start: "ended" })).toContain("asks first");
  });

  it("says that nobody said yes to the folder, and not when everything is allowed", () => {
    expect(row(80, { folderTrusted: false })).toBe(
      "asks first, folder not trusted · 62% context left",
    );
    expect(row(41, { folderTrusted: false })).toBe("asks first, untrusted · 62% context left");
    expect(row(20, { folderTrusted: false })).toBe("untrusted · 62% left");
    expect(row(80, { folderTrusted: undefined })).not.toContain("trusted");
    expect(row(80, { mode: "full-access", folderTrusted: false })).toBe(
      "rarely asks · 62% context left",
    );
  });

  it("does not say that it asks first when every edit was allowed for the chat", () => {
    expect(row(80, { editsAllowed: true })).toBe("asks before commands · 62% context left");
    expect(row(30, { editsAllowed: true })).toBe("edits freely · 62% left");
    expect(row(80, { editsAllowed: true, mode: "plan" })).toBe("only plans · 62% context left");
  });

  it("names a level for one task and what comes back after it", () => {
    const task = { mode: "full-access", restoreTo: "plan" };
    expect(row(80, { temporaryPermissionMode: task })).toBe(
      "rarely asks for this task, then only plans · 62% context left",
    );
    expect(row(32, { temporaryPermissionMode: task })).toBe("rarely asks · 62% context left");
  });
});

describe("what runs, at the bottom", () => {
  const many: RunningNow = {
    ...NOTHING_RUNS,
    works: works("npm run dev", "npm run watch"),
    helpers: 5,
  };

  it("is one thing by its name, or how many, each counted once", () => {
    expect(row(80, { running: { ...NOTHING_RUNS, works: works("npm run dev") } })).toBe(
      "asks first · npm run dev, 1m · 62% context left",
    );
    expect(row(40, { running: { ...NOTHING_RUNS, works: works("npm run dev") } })).toBe(
      "asks first · 1 running · 62% left",
    );
    expect(row(80, { running: many })).toBe("asks first · 7 running · 62% context left");
    expect(row(80, { running: { ...NOTHING_RUNS, helpers: 1, helper: "Researcher" } })).toContain(
      "· Researcher works ·",
    );
    expect(row(80, { running: { ...NOTHING_RUNS, helpers: 1 } })).toContain("· 1 running ·");
  });

  it.each([
    [12_000, "12s"],
    [12 * 60_000 + 5_000, "12m"],
    [3 * 3_600_000 + 5 * 60_000, "3h 05m"],
  ])("after %i ms it says %s", (ms, words) => {
    expect(
      row(80, { running: { ...NOTHING_RUNS, works: [{ label: "npm run dev", since: NOW - ms }] } }),
    ).toContain(`npm run dev, ${words} ·`);
  });

  it("asks for the person in one sentence, the most pressing one", () => {
    const words = (more: Partial<RunningNow>, credit?: string): string | undefined =>
      needsSentence({ ...NOTHING_RUNS, ...more }, credit)?.forms[0]?.[0];
    expect(words({ needsYou: 1, broken: ["github"] }, "$0.40 credit left")).toBe(
      "1 question waits for your answer",
    );
    expect(words({ needsYou: 2 })).toBe("2 questions wait for your answer");
    expect(words({ broken: ["github"] }, "$0.40 credit left")).toBe("github does not answer");
    expect(words({ broken: ["github", "linear"] })).toBe("2 connected tools do not answer");
    expect(words({}, "$0.40 credit left")).toBe("$0.40 credit left");
    expect(words({})).toBeUndefined();
  });

  it("has level, number and context at 40 columns, for every level", () => {
    for (const mode of ["default", "auto-edit", "plan", "read-only", "full-access"])
      for (const folderTrusted of [true, false]) {
        const words = row(40, {
          mode,
          folderTrusted,
          running: { ...many, toLookAt: 2, scheduled: 3 },
        });
        expect(cellWidth(words), words).toBeLessThanOrEqual(40);
        expect(words).toMatch(
          /^(?:asks first|edits freely|only plans|read only|rarely asks|untrusted).* · 7 running · 62% (?:context )?left$/u,
        );
      }
  });

  it("never gets wider than the window, and names no key and no command", () => {
    const running = {
      ...many,
      needsYou: 1,
      toLookAt: 1,
      scheduled: 1,
      ended: { label: "npm test", words: "ended after 12s", tone: "quiet" } as const,
    };
    for (let columns = 47; columns <= 200; columns += 1) {
      const words = row(columns, { running });
      expect(cellWidth(words)).toBeLessThanOrEqual(columns);
      expect(words).not.toMatch(/[()/◇⚠⌂⑂◌⟳]|shift|ctrl|esc/iu);
    }
  });

  it("says what ended a moment ago", () => {
    const ended = { label: "npm test", words: "failed after 12s", tone: "danger" } as const;
    expect(row(100, { running: { ...NOTHING_RUNS, ended } })).toContain(
      "· npm test failed after 12s ·",
    );
  });

  it("cuts a long name, and keeps it on one line", () => {
    expect(
      row(120, { running: { ...NOTHING_RUNS, works: works(`node\n${"x".repeat(200)}`) } }),
    ).toMatch(/· node x+…, 1m ·/u);
    expect(
      row(120, { running: { ...NOTHING_RUNS, works: works("bash -lc npm run dev | tee log") } }),
    ).toContain("· npm run dev | tee log, 1m ·");
  });
});

describe("how much context is left", () => {
  it("gives up its longer words before anything about the level or about what runs", () => {
    const now = contextOnScreen({
      contextUsed: 28_000,
      contextMax: 128_000,
      contextSegments: {
        system: 9_000,
        pins: 0,
        history: 4,
        toolSchemas: 9_000,
        estimated: true,
        windowKnown: false,
        request: { tokens: 9_000, isCounted: true },
      },
    })!;
    const beside = (forms: BottomPart["forms"], columns: number): readonly string[] =>
      fitBottomRow(
        [
          {
            id: "level",
            tone: "quiet",
            forms: [
              ["asks before commands, 1 allowed", 20],
              ["asks before commands", 60],
              ["asks first", STAYS],
            ],
          },
          {
            id: "running",
            tone: "strong",
            forms: [
              ["node server.mjs, 29s", 55],
              ["1 running", STAYS],
            ],
          },
          { id: "context", tone: "context", forms },
          LIST_BELOW,
        ],
        columns,
      ).map(({ text }) => text);
    const { forms } = contextPart(now, false);
    expect(forms.map(([text]) => text)).toEqual(["9k tokens of context used", "9k context used", "9k used"]);
    for (let columns = 20; columns < 140; columns += 1)
      expect(beside(forms, columns).filter((text) => !text.includes("used"))).toEqual(
        beside(forms.slice(1), columns).filter((text) => !text.includes("used")),
      );
    expect(beside(forms, 80)).toEqual(["asks before commands, 1 allowed", "node server.mjs, 29s", "9k context used"]);
  });

  const words = (more: Partial<ContextStatus> = {}, parts: Partial<Parts> = {}) =>
    contextNow(window(more, parts))?.words;

  it("is always said, in the same words", () => {
    expect(contextPart(contextNow(window())!, false).forms.map(([text]) => text)).toEqual([
      "62% context left",
      "62% left",
    ]);
    expect(contextPart(contextNow(window())!, true).forms[0]![0]).toBe(
      "62% context left (124k of 200k)",
    );
    expect(words({ contextUsed: 260_000 })).toBe("0% context left");
  });

  it("is the same before and after the first message, until the provider has counted", () => {
    expect(words({ contextUsed: 18_000 }, { history: 0, estimated: true })).toBe(
      "100% context left",
    );
    expect(words({ contextUsed: 18_020 }, { history: 20, estimated: true })).toBe(
      "~100% context left",
    );
    // A chat that was opened again.
    expect(words({ contextUsed: 78_000 }, { history: 60_000, estimated: true })).toBe(
      "~70% context left",
    );
  });

  it("makes up no number", () => {
    // Omega's own part by its own count is larger than the window; the request that is sent is not.
    const small = { contextUsed: 18_000, contextMax: 16_000 };
    expect(words(small, { history: 0, estimated: true })).toBe("context not counted yet");
    expect(words(small, { history: 20, estimated: true })).toBe("context not counted yet");
    expect(words({ contextUsed: 4_300, contextMax: 16_000 }, { history: 100 })).toBe(
      "73% context left",
    );
    expect(words({}, { windowKnown: false })).toBe("context size not known");
    expect(contextNow({ contextMax: 200_000 })).toBeUndefined();
    expect(contextNow({ contextUsed: 76_000 })).toBeUndefined();
    expect(contextNow(window({ keylessFallback: true }))).toBeUndefined();
  });
});

describe("runningNow", () => {
  const entry = (id: string, more: Partial<TrayEntry> = {}): TrayEntry => ({
    id,
    kind: "task",
    label: id,
    since: 0,
    status: "running",
    ...more,
  });
  const sources = {
    onBoard: (task: string) => task === "of-a-team",
    helpers: 0,
    teams: [],
    cardsHidden: 0,
    cardShown: false,
    scheduled: 0,
    broken: [],
  };

  it("leaves out a task whose helpers stand on a board", () => {
    const now = runningNow({
      ...sources,
      helpers: 4,
      tray: { entries: [entry("task:of-a-team"), entry("shell:9", { kind: "shell" })] },
    });
    expect([now.helpers, now.works.map(({ label }) => label)]).toEqual([4, ["shell:9"]]);
  });

  it("does not call a command done that is only gone: Esc may have stopped it", () => {
    const over = { status: "done", endedAt: 2_000 } as const;
    const ended = (more: Partial<TrayEntry>) =>
      runningNow({ ...sources, tray: { entries: [entry("x", { ...over, ...more })] } }).ended;
    expect(ended({ kind: "shell" })).toEqual({
      label: "x",
      words: "ended after 2s",
      tone: "quiet",
    });
    expect(ended({ kind: "task" })).toEqual({ label: "x", words: "done after 2s", tone: "quiet" });
    expect(ended({ kind: "task", status: "failed" })).toEqual({
      label: "x",
      words: "failed after 2s",
      tone: "danger",
    });
  });

  it("names a team that is being put together", () => {
    expect(
      runningNow({ ...sources, teams: [5], tray: { entries: [entry("task:9", { since: 9 })] } })
        .works,
    ).toEqual([
      { label: "team", since: 5 },
      { label: "task:9", since: 9 },
    ]);
  });

  it("counts a question once: on the screen it is seen, behind it it is named", () => {
    const attention = { needsYou: 1, readyToReview: 0 };
    expect(
      runningNow({ ...sources, cardShown: true, tray: { entries: [], attention } }).needsYou,
    ).toBe(0);
    expect(
      runningNow({ ...sources, cardsHidden: 1, tray: { entries: [], attention } }).needsYou,
    ).toBe(1);
    expect(runningNow({ ...sources, cardsHidden: 2, tray: { entries: [] } }).needsYou).toBe(2);
  });
});
