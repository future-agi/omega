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
import { madeUpJobs, type MadeUpScene, sumOf, sumWords } from "./agent-groups.js";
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
    .join("").replace(/ {3,}/gu, " · ");

describe("the permission level at the bottom", () => {
  it.each([
    ["default", "asks first"],
    ["auto-edit", "⏵⏵ accept edits"],
    ["plan", "plan mode"],
    ["read-only", "read only"],
    ["full-access", "⏵⏵ rarely asks"],
  ])("%s: %s", (mode, words) => {
    // The key gives way first, and is not said while anything runs.
    expect(row(80, { mode })).toBe(`${words} (shift+tab) · 62% left`);
    expect(row(28, { mode })).toBe(`${words} · 62% left`);
    expect(row(80, { mode, running: { ...NOTHING_RUNS, scheduled: 1 } })).toBe(`${words} · 1 scheduled · 62% left`);
  });

  it("says how many answers stand beside it, where the level would say too much, and drops that first", () => {
    expect(row(80, { mode: "default", allowedInChat: 1 })).toBe(
      "asks first, 1 allowed (shift+tab) · 62% left",
    );
    expect(row(24, { mode: "default", allowedInChat: 1 })).toBe("asks first · 62% left");
    expect(row(80, { folderTrusted: false, allowedInChat: 1 })).toBe(
      "asks first, 1 allowed, folder not trusted: /trust · 62% left",
    );
    expect(row(56, { folderTrusted: false, allowedInChat: 1 })).toBe(
      "asks first, 1 allowed, folder not trusted · 62% left",
    );
    expect(row(45, { folderTrusted: false, allowedInChat: 1 })).toBe(
      "asks first, folder not trusted · 62% left",
    );
    // The yes to all edits is in the words of the level.
    expect(row(80, { mode: "default", allowedInChat: 1, editsAllowed: true })).toBe(
      "asks before commands (shift+tab) · 62% left",
    );
    expect(row(80, { mode: "default", allowedInChat: 3, editsAllowed: true })).toBe(
      "asks before commands, 2 allowed (shift+tab) · 62% left",
    );
    expect(row(80, { mode: "full-access", allowedInChat: 2 })).toBe(
      "⏵⏵ rarely asks (shift+tab) · 62% left",
    );
  });

  it("stands out only when everything is allowed", () => {
    const loud = ["default", "auto-edit", "plan", "read-only", "full-access"].filter(
      (mode) => levelPart({ mode }).tone === "danger",
    );
    expect(loud).toEqual(["full-access"]);
    expect(levelPart({ mode: "full-access" }).bold).toBe(true);
    expect(levelPart({ mode: "default" }).bold).toBe(false);
        expect(levelPart({ mode: "default", folderTrusted: false }).tone).toBe("warn");
  });

  it("is not guessed before the settings are read", () => {
    expect(row(80, { mode: undefined })).toBe("reading your settings · 62% left");
    expect(row(80, { mode: undefined, start: { loadsFor: 2, checksNewFiles: false } })).toBe("reading your settings · 62% left");
    expect(row(80, { mode: undefined, start: { loadsFor: 4, checksNewFiles: false } })).toBe("still loading, 4 s · 62% left");
    expect(row(90, { mode: undefined, start: { loadsFor: 2, checksNewFiles: true } })).toBe("reading your settings · 62% left");
    expect(row(80, { mode: undefined, start: { loadsFor: 3, checksNewFiles: true } })).toContain("First start: Windows checks the new files, 3 s of up to 30");
    expect(row(90, { mode: undefined, start: { loadsFor: 17, checksNewFiles: true } })).toContain("First start: Windows checks the new files, 17 s of up to 30");
    expect(row(90, { mode: undefined, start: { loadsFor: 41, checksNewFiles: true } })).toContain("First start: Windows checks the new files, 41 s");
    const narrow = (columns: number, loadsFor: number): string => row(columns, { mode: undefined, start: { loadsFor, checksNewFiles: true } });
    expect(narrow(66, 17)).toContain("First start: Windows checks new files, 17 s");
    expect(narrow(52, 17)).toContain("Windows checks new files, 17 s");
    expect(narrow(28, 17)).toContain("still loading, 17 s");
    expect(row(28, { mode: undefined, start: { loadsFor: 4, checksNewFiles: false } })).toContain("still loading, 4 s");
    expect(row(80, { mode: undefined, start: { waitsFor: "the saved chat" } })).toBe("still starting, waits for the saved chat · 62% left");
    expect(row(80, { mode: undefined, start: "ended" })).toBe("not started, /model chooses a model · 62% left");
    expect(row(80, { mode: "default", start: "ended" })).toContain("asks first");
  });

  it("says that nobody said yes to the folder, and what changes it, and not when everything is allowed", () => {
    expect(row(80, { folderTrusted: false })).toBe(
      "asks first, folder not trusted: /trust · 62% left",
    );
    expect(row(46, { folderTrusted: false })).toBe(
      "asks first, folder not trusted · 62% left",
    );
    expect(row(34, { folderTrusted: false })).toBe("asks first, untrusted · 62% left");
    expect(row(20, { folderTrusted: false })).toBe("untrusted · 62% left");
    expect(row(80, { folderTrusted: undefined })).not.toContain("trusted");
    expect(row(80, { mode: "full-access", folderTrusted: false })).toBe(
      "⏵⏵ rarely asks · 62% left",
    );
  });

  it("does not say that it asks first when every edit was allowed for the chat", () => {
    expect(row(80, { editsAllowed: true })).toBe("asks before commands (shift+tab) · 62% left");
    expect(row(25, { editsAllowed: true })).toBe("edits freely · 62% left");
    expect(row(80, { editsAllowed: true, mode: "plan" })).toBe("plan mode (shift+tab) · 62% left");
  });

  it("names a level for one task and what comes back after it", () => {
    const task = { mode: "full-access", restoreTo: "plan" };
    expect(row(80, { temporaryPermissionMode: task })).toBe(
      "rarely asks for this task, then only plans · 62% left",
    );
    expect(row(35, { temporaryPermissionMode: task })).toBe("rarely asks · 62% left");
  });
});

/** What the bottom row is told while these jobs are there. */
function during(scene: MadeUpScene, more: Partial<RunningNow> = {}): RunningNow {
  const { sum } = madeUpJobs(scene);
  const { needsYou, working, stopping, waiting } = sum.numbers;
  return { ...NOTHING_RUNS, helpers: needsYou + working + stopping + waiting, sum: sumWords(sum), ...more };
}
const command = (label: string): RunningNow["works"][number] => ({ label, since: NOW - 63_000, isCommand: true });

describe("what runs, at the bottom", () => {
  const many = during("two swarms", { works: [command("npm run dev"), command("npm run watch")] });

  it("is one thing by its name, or how many, each counted once", () => {
    expect(row(80, { running: { ...NOTHING_RUNS, works: works("npm run dev") } })).toBe(
      "asks first · npm run dev, 1m · 62% left",
    );
    expect(row(36, { running: { ...NOTHING_RUNS, works: works("npm run dev") } })).toBe(
      "asks first · 1 running · 62% left",
    );
    expect(row(80, { running: { ...NOTHING_RUNS, works: works("a", "b", "c") } })).toContain("· a and 2 more ·");
  });

  it("is the sum of all jobs while agents work: first the commands give way, then the word, then the kinds, never how many", () => {
    expect(row(103, { running: many })).toBe("asks first · 2 swarms, 1 workflow, 13 agents working · 2 commands · 62% left");
        expect(row(72, { running: many })).toBe("asks first · 2 swarms, 1 workflow, 13 agents working · 62% left");
    expect(row(62, { running: many })).toBe("asks first · 2 swarms, 1 workflow, 13 working · 62% left");
    expect(row(48, { running: many })).toBe("asks first · 13 agents working · 62% left");
    expect(row(38, { running: many })).toBe("asks first · 13 working · 62% left");
    expect(row(120, { running: during("plan") })).toContain("· 1 plan, 1 agent working ·");
  });

  it("says who needs you before how many work, and says after the end how it ended", () => {
    const hundreds = during("300", { needsYou: 1 });
    expect(row(103, { running: hundreds })).toBe("asks first · 1 needs you · 1 swarm, 31 agents working · 62% left");
    expect(row(103, { running: { ...hundreds, needsYou: 0, isAsked: true } })).toBe(
      "asks first · waiting for your answer · 1 swarm, 31 agents working · 62% left",
    );
    expect(row(103, { running: during("all done") })).toBe("asks first · 2 swarms, 1 workflow ended · 1 failed · 62% left");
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
    // Who needs the person stands in the row above, once.
    expect(words({ needsYou: 2 })).toBeUndefined();
    expect(words({ broken: ["github"] }, "gateway credit $0.40")).toBe("github does not answer");
    expect(words({ broken: ["github", "linear"] })).toBe("2 connected tools do not answer");
    expect(words({}, "gateway credit $0.40")).toBe("gateway credit $0.40");
    expect(words({})).toBeUndefined();
  });

  it("says how many need the person, in the words of the list of the team", () => {
    expect(row(80, { running: { ...NOTHING_RUNS, needsYou: 1 } })).toBe("asks first · 1 needs you · 62% left");
    expect(row(80, { running: { ...NOTHING_RUNS, needsYou: 2 } })).toBe("asks first · 2 need you · 62% left");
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
          /^(?:asks first|⏵⏵ accept edits|plan mode|read only|⏵⏵ rarely asks|untrusted).* · 13 (?:agents )?working · 62% left$/u,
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
    for (let columns = 50; columns <= 200; columns += 1) {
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
  it("says how much is used where nobody knows how much there is, in the same words at every width", () => {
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
    expect(forms.map(([text]) => text)).toEqual(["9k of context used", "9k used"]);
    expect(beside(forms, 80)).toEqual(["asks before commands, 1 allowed", "node server.mjs, 29s", "9k of context used"]);
  });

  const words = (more: Partial<ContextStatus> = {}, parts: Partial<Parts> = {}) =>
    contextNow(window(more, parts))?.words;

  it("is always said, in the same words", () => {
    expect(contextPart(contextNow(window())!, false).forms.map(([text]) => text)).toEqual([
      "62% left",
    ]);
    expect(contextPart(contextNow(window())!, true).forms[0]![0]).toBe(
      "62% of context left (124k of 200k)",
    );
    expect(words({ contextUsed: 260_000 })).toBe("0% of context left");
  });

  it("is the same before and after the first message, until the provider has counted", () => {
    expect(words({ contextUsed: 18_000 }, { history: 0, estimated: true })).toBe(
      "100% of context left",
    );
    expect(words({ contextUsed: 18_020 }, { history: 20, estimated: true })).toBe(
      "~100% of context left",
    );
    // A chat that was opened again.
    expect(words({ contextUsed: 78_000 }, { history: 60_000, estimated: true })).toBe(
      "~70% of context left",
    );
  });

  it("makes up no number", () => {
    // Omega's own part by its own count is larger than the window; the request that is sent is not.
    const small = { contextUsed: 18_000, contextMax: 16_000 };
    expect(words(small, { history: 0, estimated: true })).toBe("context not counted yet");
    expect(words(small, { history: 20, estimated: true })).toBe("context not counted yet");
    expect(words({ contextUsed: 4_300, contextMax: 16_000 }, { history: 100 })).toBe(
      "73% of context left",
    );
    expect(words({}, { windowKnown: false })).toBe("context size not known");
    expect(contextNow({ contextMax: 200_000 })).toBeUndefined();
    expect(contextNow({ contextUsed: 76_000 })).toBeUndefined();
    expect(contextNow(window({ keylessFallback: true }))).toBeUndefined();
  });
});

describe("runningNow", () => {
  const jobsOf = (jobs: Parameters<typeof sumOf>[0]) => {
    const sum = sumOf(jobs);
    return { numbers: sum.numbers, sum: sumWords(sum) };
  };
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
    ...jobsOf([]),
    teams: [],
    cardsHidden: 0,
    cardShown: false,
    scheduled: 0,
    broken: [],
  };

  it("leaves out a task whose helpers stand on a board", () => {
    const now = runningNow({
      ...sources,
      ...jobsOf(madeUpJobs("two swarms").jobs),
      tray: { entries: [entry("task:of-a-team"), entry("shell:9", { kind: "shell" })] },
    });
    // Thirteen work and three wait for their turn.
    expect([now.helpers, now.works]).toEqual([16, [{ label: "shell:9", since: 0, isCommand: true }]]);
    expect(now.sum?.forms[0]).toBe("2 swarms, 1 workflow, 13 agents working");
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

describe("right-aligned row when no left part is present", () => {
  it("keeps all-right parts aligned to the right edge instead of pulling them left", () => {
    const fitted = fitBottomRow(
      [
        { id: "model", tone: "strong", right: true, forms: [["Model A", STAYS]] },
        { id: "effort", tone: "quiet", right: true, forms: [["effort max", 30]] },
        { id: "money", tone: "quiet", right: true, forms: [["$0.12", 40]] },
      ],
      100,
    );
    const rendered = fitted.map(({ before, text }) => `${before}${text}`).join("");
    expect(cellWidth(rendered)).toBe(100);
    expect(rendered.endsWith("Model A · effort max · $0.12")).toBe(true);
    expect(fitted[0]!.before.length).toBe(100 - cellWidth("Model A · effort max · $0.12"));
  });
});
