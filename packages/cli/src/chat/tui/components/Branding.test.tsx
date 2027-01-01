import { homedir } from "node:os";
import path from "node:path";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { insideMargins, marginOf, placeholderIn } from "../page.js";
import { defaultTuiTheme } from "../theme.js";
import { ALL_NEWS } from "../whats-new.js";
import { ASKS_WHAT_TO_DO, Branding, CHAT_ONLY_LINE, FIRST_TRY, placeName, StartGap } from "./Branding.js";

afterEach(cleanup);

const lines = (element: React.ReactElement): readonly string[] =>
  (render(element).lastFrame() ?? "").split("\n").map((line) => line.trimEnd());

describe("the first line of a chat", () => {
  it("names the folder and the branch, without a frame, a list or a sign", () => {
    expect(lines(<Branding theme={defaultTuiTheme} branch="main" cwd="/work/shop" columns={64} />)).toEqual([
      `${" ".repeat(marginOf(64))}Omega in shop, main`,
    ]);
    expect(lines(<Branding theme={defaultTuiTheme} cwd="/work/shop" columns={64} />)).toEqual([`${" ".repeat(marginOf(64))}Omega in shop`]);
    // A chat on another computer has no folder here.
    expect(lines(<Branding theme={defaultTuiTheme} columns={64} />)).toEqual([`${" ".repeat(marginOf(64))}Omega`]);
    expect(lines(<Branding theme={defaultTuiTheme} name="ACME" cwd="/work/shop" columns={64} />)).toEqual([`${" ".repeat(marginOf(64))}ACME in shop`]);
  });

  it("is one row in a narrow window, and as wide as the page in a wide one", () => {
    const long = `/work/${"long-folder-name-".repeat(12)}`;
    for (const columns of [30, 240]) {
      const [line, ...more] = lines(<Branding theme={defaultTuiTheme} branch="main" cwd={long} columns={columns} />);
      expect(more).toEqual([]);
      expect(line!.length).toBeLessThanOrEqual(marginOf(columns) + insideMargins(columns));
      expect(line).toMatch(columns < 40 ? /^Omega in long-folder-name-.*…$/u : /^ +Omega in long-folder-name-.*…$/u);
    }
  });

  it("says below it what a model that only talks cannot do, and the safety line where it stands above the chat", () => {
    expect(
      lines(<Branding theme={defaultTuiTheme} cwd="/work/shop" chatOnly safety="It asks before it changes anything." columns={80} />),
    ).toEqual(["Omega in shop", CHAT_ONLY_LINE, "It asks before it changes anything."].map((line) => `    ${line}`));
  });

  it("begins every row of a folded line at the same edge, also where the row before was exactly full", () => {
    const safety = "It asks before it edits files and before most commands that change or send something.";
    for (let columns = 30; columns <= 110; columns += 1) {
      const [, ...folded] = lines(<Branding theme={defaultTuiTheme} cwd="/work/shop" safety={safety} columns={columns} />);
      expect(folded.map((row) => row.search(/\S/u)), `${columns} columns`).toEqual(folded.map(() => marginOf(columns)));
      expect(folded.map((row) => row.trim()).join(" ")).toBe(safety);
    }
  });

  it("calls the home folder that, and writes no control character of a name", () => {
    const { posix, win32 } = path;
    expect(placeName("/home/me", "main", "/home/me/", posix)).toBe("your home folder, main");
    expect(placeName("C:\\Users\\me\\shop", undefined, "C:\\Users\\me", win32)).toBe("shop");
    expect(placeName("/", undefined, "/root", posix)).toBe("/");
    expect(placeName("/work/a\u001b[31mb\u202e", "x\u0007", "/root", posix)).toBe("a[31mb, x");
    expect(placeName(undefined, "main")).toBeUndefined();
  });
});

describe("the first line when the star has left", () => {
  it("keeps the version, the folder and the model, and omits bare home folder", () => {
    expect(
      lines(<Branding theme={defaultTuiTheme} branch="main" cwd="/work/shop" version="1.2.3" model="gpt" columns={80} />),
    ).toEqual(["    Omega v1.2.3 in shop, main · gpt"]);
    expect(
      lines(<Branding theme={defaultTuiTheme} cwd={homedir()} version="1.16.0" model="Opus 5.6" columns={80} />),
    ).toEqual(["    Omega v1.16.0 · Opus 5.6"]);
    const narrowStar = lines(
      <Branding
        theme={defaultTuiTheme}
        cwd={homedir()}
        model="Model A"
        picture={{ look: "drawing", phase: "rests", version: "1.16.0", rows: 24 }}
        columns={80}
      />,
    ).join("\n");
    expect(narrowStar).toContain("Model A");
    expect(narrowStar).not.toContain("in Model A");
  });
});

describe("the start, until somebody writes", () => {
  it("keeps the row of the safety line, so that nothing moves when it comes", () => {
    const line = "It asks before it changes anything.";
    const rows = (safety?: string) =>
      lines(<Branding theme={defaultTuiTheme} cwd="/work/shop" columns={64} {...(safety === undefined ? {} : { safety })} />);
    expect(lines(<Branding theme={defaultTuiTheme} cwd="/work/shop" columns={64} safetyComes />)).toHaveLength(rows(line).length);
  });

  it("says below the first lines what is new, and keeps their place too", () => {
    const news = ["You always see what runs and what Omega may do", "Down lists what runs, with a line to stop it"];
    const safety = "It asks before it changes anything.";
    const before = lines(<Branding theme={defaultTuiTheme} cwd="/work/shop" columns={80} news={news} safetyComes />);
    const after = lines(<Branding theme={defaultTuiTheme} cwd="/work/shop" columns={80} news={news} safetyComes safety={safety} />);
    expect(after).toEqual(["Omega in shop", safety, "", "New", ...news.map((line) => `  ${line}`), ALL_NEWS].map((line) => (line === "" ? "" : `    ${line}`)));
    expect(before).toEqual(after.map((line) => (line === `    ${safety}` ? "" : line)));
  });

  it("keeps one row for the last chat of the folder, and is empty without one", () => {
    const rows = (props: Partial<Parameters<typeof StartGap>[0]>) => lines(<StartGap theme={defaultTuiTheme} {...props} />);
    expect(rows({ lastChat: "the login loop, 2h ago" }).filter((line) => line !== "")).toEqual(["    the login loop, 2h ago"]);
    expect(rows({ mayHaveLastChat: true })).toHaveLength(rows({ lastChat: "x" }).length);
    expect(rows({}).join("")).toBe("");
  });

  it("the words of an empty box begin alike at every start, and in a narrow window that beginning stays", () => {
    expect(FIRST_TRY.startsWith(ASKS_WHAT_TO_DO)).toBe(true);
    expect(placeholderIn(FIRST_TRY, 80)).toBe(FIRST_TRY);
    expect(placeholderIn(FIRST_TRY, 30)).toBe(ASKS_WHAT_TO_DO);
  });
});
