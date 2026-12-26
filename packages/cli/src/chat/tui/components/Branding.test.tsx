import path from "node:path";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { defaultTuiTheme } from "../theme.js";
import { ALL_NEWS } from "../whats-new.js";
import { Branding, CHAT_ONLY_LINE, FIRST_TRY, placeName, StartGap } from "./Branding.js";

afterEach(cleanup);

const lines = (element: React.ReactElement): readonly string[] =>
  (render(element).lastFrame() ?? "").split("\n").map((line) => line.trimEnd());

describe("the first line of a chat", () => {
  it("names the folder and the branch, without a frame, a list or a sign", () => {
    expect(lines(<Branding theme={defaultTuiTheme} branch="main" cwd="/work/shop" columns={64} />)).toEqual([
      "Omega in shop, main",
    ]);
    expect(lines(<Branding theme={defaultTuiTheme} cwd="/work/shop" columns={64} />)).toEqual(["Omega in shop"]);
    // A chat on another computer has no folder here.
    expect(lines(<Branding theme={defaultTuiTheme} columns={64} />)).toEqual(["Omega"]);
    expect(lines(<Branding theme={defaultTuiTheme} name="ACME" cwd="/work/shop" columns={64} />)).toEqual(["ACME in shop"]);
  });

  it("is one row in a narrow window, and as wide as the page in a wide one", () => {
    const long = `/work/${"long-folder-name-".repeat(9)}`;
    for (const columns of [30, 240]) {
      const [line, ...more] = lines(<Branding theme={defaultTuiTheme} branch="main" cwd={long} columns={columns} />);
      expect(more).toEqual([]);
      expect(line!.length).toBeLessThanOrEqual(Math.min(columns, 100));
      expect(line).toMatch(/^Omega in long-folder-name-.*…$/u);
    }
  });

  it("says below it what a model that only talks cannot do, and the safety line where it stands above the chat", () => {
    expect(
      lines(<Branding theme={defaultTuiTheme} cwd="/work/shop" chatOnly safety="It asks before it changes anything." columns={80} />),
    ).toEqual(["Omega in shop", CHAT_ONLY_LINE, "It asks before it changes anything."]);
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
    expect(after).toEqual(["Omega in shop", safety, "", "New", ...news.map((line) => `  ${line}`), ALL_NEWS]);
    expect(before).toEqual(after.map((line) => (line === safety ? "" : line)));
  });

  it("says what to type on the very first start only, in one line", () => {
    expect(lines(<StartGap theme={defaultTuiTheme} isFirst />).filter((line) => line !== "")).toEqual([FIRST_TRY]);
    expect(lines(<StartGap theme={defaultTuiTheme} isFirst={false} />).join("")).toBe("");
  });
});
