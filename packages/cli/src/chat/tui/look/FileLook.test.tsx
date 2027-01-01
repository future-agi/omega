/** The page for looking at a file: four keys, one height, and a place that stays when Omega asks something over it. */
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Box, Text } from "ink";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import type { FileChoice } from "../open-file.js";
import { defaultTuiTheme } from "../theme.js";
import { bytesSaid, FileLook } from "./FileLook.js";
import { FilePieces } from "./file-pieces.js";
import { type Looking, lookInto } from "./looking.js";
import { type WorkNow, workNow, workOver } from "./work-now.js";

const { render, cleanup } = createTrackedInkRenderer();
const UP = "\u001b[A";
const DOWN = "\u001b[B";
const ENTER = "\r";
const ESC = "\u001b";
const pause = (ms = 30): Promise<void> => new Promise((done) => setTimeout(done, ms));

let shop: string;
let looks: Looking[] = [];
beforeEach(() => {
  shop = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-page-")));
});
afterEach(() => {
  cleanup();
  for (const look of looks.splice(0)) look.close();
  looks = [];
  rmSync(shop, { recursive: true, force: true });
});
const open = async (name: string, text: string, line?: number): Promise<Looking> => {
  const file = path.join(shop, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  const look = await lookInto({ name, path: file, line }, [shop]);
  if ("why" in look) throw new Error(look.why);
  looks.push(look);
  return look;
};
const numbered = (many: number): string =>
  Array.from({ length: many }, (_, at) => `line ${at + 1}\n`).join("");

function show(
  look: Looking,
  {
    columns = 100,
    rows = 20,
    changes,
    why,
    opens = ["Open in VS Code"],
    work,
  }: {
    readonly columns?: number;
    readonly rows?: number;
    readonly changes?: FileChoice;
    readonly why?: string;
    readonly opens?: readonly string[];
    readonly work?: WorkNow;
  } = {},
) {
  const done: string[] = [];
  const onBack = vi.fn(() => void done.push("back"));
  const onAsk = vi.fn((text: string) => void done.push(`ask ${text}`));
  const choice = (text: string): FileChoice => ({ text, run: () => void done.push(text) });
  const draw = (key: string, does = work) => (
    <FileLook
      key={key}
      theme={defaultTuiTheme}
      look={look}
      columns={columns}
      rows={rows}
      motion="full"
      choices={() => [
        ...(why === undefined ? [...opens.map(choice), choice("Show in folder")] : []),
        choice("Copy the path"),
      ]}
      place={{ path: look.file.path, why }}
      changes={changes}
      work={does}
      onAsk={onAsk}
      onBack={onBack}
    />
  );
  const view = render(draw("first"));
  const lines = (): string[] => (view.lastFrame() ?? "").split("\n");
  const press = async (...keys: readonly string[]): Promise<void> => {
    for (const key of keys) {
      view.stdin.write(key);
      await pause(key === ESC ? 60 : 20);
    }
  };
  /** An Enter that comes right behind another key is that of a key held down. */
  const enter = async (): Promise<void> => {
    await pause(320);
    await press(ENTER);
  };
  return {
    view,
    lines,
    press,
    enter,
    done,
    onBack,
    onAsk,
    draw,
    frame: () => view.lastFrame() ?? "",
  };
}

describe("reading", () => {
  it("has the name, how long it is, the text, and one row with the keys, in all of its height", async () => {
    const page = show(await open("src/a.ts", numbered(80), 40));
    await pause();
    const lines = page.lines();
    expect(lines).toHaveLength(20);
    expect(lines[0]).toMatch(/^ {4}src\/a\.ts {3}80 lines · 631 bytes +line 40 · \d+%/u);
    expect(lines.find((line) => line.includes("line 40") && !line.includes("src"))).toMatch(
      /^ {5}40 {2}line 40/u,
    );
    expect(lines.at(-1)?.trim()).toBe("Up and Down read · Type to search · Enter: more · Esc back");
    await page.press(DOWN);
    expect(page.lines()).toHaveLength(20);
    await page.press(ESC);
    expect(page.done).toEqual(["back"]);
  });

  it("keeps its height with little in it, and in a small window", async () => {
    expect(show(await open("a.txt", "one\n")).lines()).toHaveLength(20);
    cleanup();
    expect(show(await open("b.txt", "")).frame()).toContain("This file is empty.");
    cleanup();
    const small = show(await open("a/long/way/to/the/pipeline.ts", numbered(80)), {
      columns: 40,
      rows: 8,
    });
    await pause();
    const lines = small.lines();
    expect(lines).toHaveLength(8);
    // The name gives way at its beginning, and what one can do stays.
    expect(lines[0]).toContain("pipeline.ts");
    expect(lines.at(-1)).toContain("Enter: more · Esc back");
    expect(lines.every((line) => line.trimEnd().length <= 40)).toBe(true);
  });
});

it("gives its rows to what stands below it, and stops when it has none left", async () => {
  const look = await open("a.txt", numbered(80));
  const draw = (window: number, below: number) => (
    <Box flexDirection="column" height={window}>
      <Box flexDirection="column" flexShrink={0}>
        <FileLook
          theme={defaultTuiTheme}
          look={look}
          columns={80}
          rows={window - 2}
          motion="full"
          choices={() => []}
          place={{ path: look.file.path }}
          onAsk={() => {}}
          onBack={() => {}}
        />
      </Box>
      <Box flexDirection="column" flexShrink={0}>
        {Array.from({ length: below }, (_, row) => (
          <Text key={row}>{`below ${row + 1}`}</Text>
        ))}
      </Box>
    </Box>
  );
  const view = render(draw(20, 4));
  await pause();
  const lines = (view.lastFrame() ?? "").split("\n");
  expect([lines.length, lines.at(-1), lines.at(-5)?.trim()]).toEqual([
    20,
    "below 4",
    "Up and Down read · Type to search · Enter: more · Esc back",
  ]);
  // More than it has: it keeps some rows of the text and does not try for ever.
  view.rerender(draw(12, 11));
  await pause();
  expect(view.lastFrame()).toContain("line 1");
});

describe("what one can do", () => {
  it("opens it first, asks about the lines on the screen, and never moves the text", async () => {
    const page = show(await open("src/a.ts", numbered(80)));
    await pause();
    const before = page.lines();
    await page.enter();
    const lines = page.lines();
    expect(lines).toHaveLength(20);
    expect(lines.slice(0, 10)).toEqual(before.slice(0, 10));
    expect(lines.slice(-5).map((line) => line.trim())).toEqual([
      "❯ Open in VS Code",
      "Ask about this  lines 1 to 18",
      `Copy the path  ${path.join(shop, "src/a.ts")}`,
      "Show in folder",
      "Up and Down choose · Enter chooses · Esc back",
    ]);
    await page.press(ESC);
    expect(page.lines()).toEqual(before);
    await page.enter();
    await page.press(DOWN);
    await page.enter();
    expect(page.done).toEqual(["ask @src/a.ts:1-18 "]);
  });

  it("puts a name with a blank in quotes, and of a file elsewhere only its name", async () => {
    const page = show(await open("docs/My Plan.txt", "one\n"));
    await page.enter();
    await page.press(DOWN);
    await page.enter();
    expect(page.done).toEqual(['ask @"docs/My Plan.txt:1" ']);
    cleanup();
    const look = await open("b.txt", "one\ntwo\n");
    const other = await lookInto({ ...look.file, name: "~/b.txt" }, [shop]);
    if ("why" in other) throw new Error(other.why);
    looks.push(other);
    const outside = show(other);
    await outside.enter();
    await outside.press(DOWN);
    await outside.enter();
    expect(outside.done).toEqual(["ask ~/b.txt, lines 1 to 2: "]);
  });

  it("takes no hidden key along: the question gets the name and the lines in words", async () => {
    const page = show(
      await open(
        "config/prod.env",
        ["NAME=shop", `PASSWORD=${["Winter", "In", "Oslo", "77"].join("-")}`, "TAX=on", ""].join(
          "\n",
        ),
      ),
    );
    await pause();
    expect(page.lines()[0]).toContain("keys are hidden here");
    await page.enter();
    await page.press(DOWN);
    await page.enter();
    expect(page.done).toEqual(["ask config/prod.env, lines 1 to 3: "]);
  });

  it("names the lines of a file on Windows as the message box reads them", async () => {
    const { platform } = process;
    const look = await open("b.txt", "one\ntwo\n");
    const there = await lookInto({ ...look.file, name: "src\\b.txt" }, [shop]);
    if ("why" in there) throw new Error(there.why);
    looks.push(there);
    const page = show(there);
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      await page.enter();
      await page.press(DOWN);
      await page.enter();
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
    expect(page.done).toEqual(["ask @src/b.txt:1-2 "]);
  });

  it("copies the path first where nothing can be opened, and says why", async () => {
    const page = show(await open("src/a.ts", numbered(80)), {
      why: "Omega runs on another computer.",
    });
    await page.enter();
    const lines = page.lines().slice(-4);
    expect(lines[0]?.trim()).toBe("Omega runs on another computer.");
    expect(lines[1]).toMatch(/❯ Copy the path {2}\S+a\.ts/u);
    expect(lines[2]).toContain("Ask about this");
  });

  it("shows what Omega changed in it", async () => {
    const run = vi.fn();
    const page = show(await open("a.ts", numbered(5)), {
      changes: { text: "Show all changed lines, +2 −1", run },
    });
    await page.enter();
    expect(page.frame()).toContain("Show all changed lines, +2 −1");
    await page.press(DOWN, DOWN);
    await page.enter();
    expect(run).toHaveBeenCalledOnce();
  });

  it("does nothing for an Enter that is held down", async () => {
    const page = show(await open("a.ts", numbered(5)));
    // The key that opened the page is still down.
    await page.press(ENTER, ENTER, ENTER);
    expect(page.frame()).not.toContain("Open in VS Code");
    await page.enter();
    await page.press(ENTER, ENTER);
    expect([page.done, page.frame().includes("❯ Open in VS Code")]).toEqual([[], true]);
  });
});

describe("looking for words", () => {
  it("finds while one types; Down is the next one, Esc ends it, and Esc again leaves", async () => {
    const page = show(await open("a.txt", `${numbered(40)}the total\n${numbered(40)}total\n`));
    await page.press("t", "o", "t", "a", "l");
    await vi.waitFor(() =>
      expect(page.lines().at(-1)?.trim()).toBe(
        "Find: total▍   1 of 2 · Down next · Up back · Esc ends",
      ),
    );
    expect(page.frame()).toContain("the total");
    await page.press(DOWN);
    expect(page.lines().at(-1)).toContain("2 of 2");
    await page.press("\u007f", "x");
    await vi.waitFor(() =>
      expect(page.lines().at(-1)?.trim()).toBe("Find: totax▍   Nothing found · Esc ends"),
    );
    await page.press(ESC);
    expect(page.lines().at(-1)).toContain("Type to search");
    expect(page.onBack).not.toHaveBeenCalled();
    await page.press(ESC);
    expect(page.onBack).toHaveBeenCalledOnce();
  });

  it("takes letters that are keys elsewhere, a slash first, and one pasted word", async () => {
    const page = show(await open("a.txt", "jk gG/b\nq\n"));
    await page.press("j", "k", " ", "g");
    await vi.waitFor(() => expect(page.lines().at(-1)).toContain("Find: jk g▍   1 of 1"));
    await page.press(ESC, "/", "/", "b");
    await vi.waitFor(() => expect(page.lines().at(-1)).toContain("Find: /b▍   1 of 1"));
    await page.press(ESC, "\u001b[200~gG\u001b[201~");
    await vi.waitFor(() => expect(page.lines().at(-1)).toContain("Find: gG▍   1 of 1"));
  });

  it("says a round number when there are too many to count", async () => {
    const page = show(await open("a.txt", "ee ee\n".repeat(40_000)));
    await page.press("e");
    await vi.waitFor(() =>
      expect(page.lines().at(-1)?.trim()).toBe(
        "Find: e▍   more than 100,000 · Down next · Up back · Esc ends",
      ),
    );
  });

  it("goes to a line by its number, and says when there is none", async () => {
    const page = show(await open("a.txt", numbered(90)));
    await page.press("7", "0");
    expect(page.lines().at(-1)?.trim()).toBe(
      "Line 70▍   Enter goes there · Down finds “70” in the text · Esc ends",
    );
    await page.press(ENTER);
    expect(page.lines()[0]).toMatch(/line 70 · \d+%/u);
    await page.press("9", "1", ENTER);
    expect(page.lines().at(-1)?.trim()).toBe("This file has 90 lines.");
  });

  it("says that there is no such line also when it is only known later", async () => {
    const page = show(await open("many.csv", "line\n".repeat(700_000)));
    await page.press(..."9000000", ENTER);
    await vi.waitFor(() =>
      expect(page.lines().at(-1)?.trim()).toBe("This file has 700,000 lines."),
    );
  });

  it("says that a search did not work, and goes on", async () => {
    const look = await open("app.log", "fine\n".repeat(500));
    const page = show(look);
    const { walk } = FilePieces.prototype;
    FilePieces.prototype.walk = () => Promise.reject(new Error("no"));
    try {
      await page.press("f");
      await vi.waitFor(() =>
        expect(page.lines().at(-1)?.trim()).toBe(
          "Find: f▍   The search did not work here · Esc ends",
        ),
      );
    } finally {
      FilePieces.prototype.walk = walk;
    }
    await page.press(ESC, "i");
    await vi.waitFor(() => expect(page.lines().at(-1)).toMatch(/\d+ of 500 · Down next/u));
  });
});

describe("a log", () => {
  const log = `${"2026-12-27 14:00:01 INFO fine\n".repeat(60)}2026-12-27 14:01:01 ERROR no route\n${"2026-12-27 14:02:01 INFO fine\n".repeat(60)}`;

  it("says that it follows, and lists only the errors", async () => {
    const page = show(await open("app.log", log));
    await pause(60);
    expect(page.lines()[0]).toContain("new lines come by themselves");
    await page.press(UP);
    expect(page.lines()[0]).not.toContain("by themselves");
    expect(page.lines().at(-1)?.trim()).toBe(
      "Up and Down read · End: the newest · Type to search · Enter: more · Esc back",
    );
    await page.enter();
    expect(page.frame()).toContain("Only the errors, 1");
    // The End key goes there, and the row says so.
    expect(page.frame()).not.toContain("To the end");
    await page.press(DOWN, DOWN, DOWN, DOWN);
    await page.enter();
    expect(page.frame()).toMatch(/❯ no route {2}14:01/u);
    expect(page.lines()[0]).toContain("1 error");
    await page.enter();
    expect(page.frame()).toContain("ERROR no route");
    await page.press(ESC);
    expect(page.frame()).toMatch(/❯ no route/u);
    await page.press(ESC, ESC);
    expect(page.done).toEqual(["back"]);
  });
});

describe("a log while one chooses", () => {
  const log = "2026-12-27 14:00:01 INFO fine\n".repeat(60);

  it("goes on by itself when a question has taken the page away meanwhile", async () => {
    const page = show(await open("app.log", log));
    await page.enter();
    expect(page.lines()[0]).not.toContain("by themselves");
    page.view.rerender(<></>);
    await pause();
    appendFileSync(path.join(shop, "app.log"), "2026-12-27 14:09:00 INFO newest\n");
    page.view.rerender(page.draw("second"));
    await vi.waitFor(() => expect(page.frame()).toContain("INFO newest"));
    expect(page.lines()[0]).toContain("new lines come by themselves");
  });

  it("never has more than six things to do, and Open, the path and the errors always", async () => {
    const page = show(await open("app.log", `${log}2026-12-27 14:01:01 ERROR no route\n`), {
      rows: 30,
      opens: ["Open in VS Code", "Open the file"],
      changes: { text: "Show all changed lines, +2 −1", run: () => undefined },
    });
    await page.press(UP);
    // The errors are counted beside the drawing, from the file itself: replaced before that pass read it, the log
    // shown has no count to offer, and "Only the errors" is rightly missing. So the count is there first.
    await page.enter();
    await vi.waitFor(() => expect(page.frame()).toContain("Only the errors, 1"), 3_000);
    await page.press(ESC);
    expect(page.frame()).not.toContain("Only the errors");
    writeFileSync(path.join(shop, "app.log"), "2026-12-27 15:00:00 INFO anew\n");
    await vi.waitFor(() => expect(page.lines()[0]).toContain("changed just now"), 3_000);
    await page.enter();
    const rows = page.lines().map((line) => line.trim());
    expect(rows.slice(-7, -1).map((row) => row.replace(/ {2}.*$/u, ""))).toEqual([
      "❯ Show it as it is now",
      "Open in VS Code",
      "Ask about this",
      "Show all changed lines, +2 −1",
      "Copy the path",
      "Only the errors, 1",
    ]);
    expect(rows.at(-8)).not.toMatch(/Open|Show/u);
  });
});

describe("the mouse", () => {
  it("is the terminal's: no report of it opens anything, moves anything or is typed", async () => {
    const page = show(await open("src/a.ts", numbered(80)));
    await pause(320);
    const before = page.lines();
    // The name, the grey end of its row, a line, let go elsewhere, and where the cursor stands.
    for (const report of ["<0;6;1M", "<0;6;1m", "<0;98;1M", "<0;98;1m", "<0;9;5M", "<32;30;6M"])
      await page.press(`\u001b[${report}`, "\u001b[21;1R");
    await page.press("\u001b[<0;30;6m");
    expect([page.done, page.lines()]).toEqual([[], before]);
  });
});

describe("what Omega does meanwhile", () => {
  const row = (more: object) =>
    ({ first: false, mark: "", text: "", warn: false, ...more }) as const;
  const head = { first: true, mark: "●", end: " · 7s · Esc stops" } as const;
  const runs = [
    row({ text: "Read cart.js", look: "step" }),
    row({ ...head, text: "Running sleep 14 · 7s · Esc stops" }),
  ];

  it("has one place at the end of the last row, and no line of the file moves with it", async () => {
    const page = show(await open("a.ts", numbered(80)));
    await pause();
    const before = page.lines();
    const last = async (work: WorkNow | undefined): Promise<string> => {
      page.view.rerender(page.draw("first", work));
      await pause();
      expect(page.lines().slice(0, -1)).toEqual(before.slice(0, -1));
      return page.lines().at(-1)!;
    };
    const keys = `${" ".repeat(4)}Up and Down read · Type to search · Enter: more · Esc back`;
    const works = await last(workNow(runs));
    expect(works).toBe(`${keys}${"Running sleep 14 · 7s".padStart(96 - keys.length)}`);
    expect(await last(workOver(false))).toBe(
      `${keys}${"Omega is done".padStart(96 - keys.length)}`,
    );
    expect(await last(undefined)).toBe(before.at(-1));
  });

  it("has a short word for it in a narrow window, and what needs the person comes first", () => {
    expect(workNow(runs)?.forms).toEqual([
      "Running sleep 14 · 7s",
      "Omega works · 7s",
      "works · 7s",
      "works",
    ]);
    const stuck = [
      row({ ...head, warn: true, text: "It may be stuck · 7s · Esc stops" }),
      runs[0]!,
    ];
    expect([workNow(stuck)?.tone, workNow(stuck)?.forms[0]]).toEqual([
      "warn",
      "It may be stuck · 7s",
    ]);
    expect(workNow([])).toBeUndefined();
    expect(workOver(true).forms[0]).toBe("Omega stopped, see the chat");
  });

  it("stands there in a window of 60 columns, too", async () => {
    const page = show(await open("a.ts", numbered(80)), { columns: 60, work: workNow(runs)! });
    await pause();
    expect(page.lines().at(-1)).toMatch(/Type to search · Enter: more · Esc back +works · 7s$/u);
  });
});

describe("Omega asks something meanwhile", () => {
  it("is on the same line afterwards, with the words that were looked for", async () => {
    const look = await open("a.txt", numbered(300));
    const page = show(look);
    for (let step = 0; step < 5; step += 1) await page.press("\u001b[6~");
    await page.press("9", "9", DOWN);
    await vi.waitFor(() => expect(page.lines().at(-1)).toContain("Find: 99▍"));
    const before = page.lines();
    // The question takes the place of the page, and the page is put up anew behind it.
    page.view.rerender(<></>);
    await pause();
    expect(page.frame().trim()).toBe("");
    page.view.rerender(page.draw("second"));
    await pause();
    expect(page.lines()).toEqual(before);
    // The Enter that answered the question is none for the page.
    await page.press(ENTER);
    expect(page.lines()).toEqual(before);
  });
});

it("says a size as a person does", () => {
  expect([0, 1, 999, 1_000, 99_600, 1_940_000, 2_016_227_500, 52_000_000].map(bytesSaid)).toEqual([
    "0 bytes",
    "1 byte",
    "999 bytes",
    "1 kB",
    "100 kB",
    "1.9 MB",
    "2 GB",
    "52 MB",
  ]);
});
