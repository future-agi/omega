/** Files that an answer names open with a click: only what Omega has found itself, and nothing that a click would start. */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { renderToString } from "ink";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderInline } from "../../chat-render.js";
import { answerLinks } from "./answer-links.js";
import {
  addressOfFile,
  fileFinder,
  fileOfAddress,
  howToOpen,
  type FilePlaces,
  opensAddresses,
  withFiles,
} from "./answer-files.js";
import { Markdown } from "./components/Markdown.js";
import { plainTuiTheme } from "./theme.js";

const onWindows = process.platform === "win32";
const ITERM = { TERM_PROGRAM: "iTerm.app", TERM: "xterm-256color" };
let root: string;
let home: string;
let shop: string;
let places: FilePlaces;
const put = (file: string, text = "x\n"): string => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-files-")));
  // Not in the folder for temporary files, which is a place to look for itself: `home` and `shop` are named one by one.
  home = path.join(root, "home");
  shop = path.join(home, "shop");
  mkdirSync(shop, { recursive: true });
  places = { folders: () => [shop], home, env: ITERM, platform: "darwin" };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const urlOf = (file: string): string => pathToFileURL(file).href;
const open = (name: string, more: FilePlaces = {}): string | undefined =>
  fileFinder({ ...places, ...more })!(name)?.href;

describe("the name in an address", () => {
  it.each([
    ["sandbox:~/report.csv", "~/report.csv"],
    ["sandbox:/~/report.csv", "~/report.csv"],
    ["sandbox:/mnt/data/report.csv", "/mnt/data/report.csv"],
    ["file:///Users/alice/a%20b.csv", "/Users/alice/a b.csv"],
    ["file://localhost/Users/alice/a.csv", "/Users/alice/a.csv"],
    ["~/report.csv", "~/report.csv"],
    ["./report.csv", "./report.csv"],
    ["<notes of today.md>", undefined],
    ["</Users/alice/notes of today.md>", "/Users/alice/notes of today.md"],
    ["src/a.ts:12", "src/a.ts:12"],
    ["src/a.ts#L12", "src/a.ts:12"],
    ["src/a.ts#L12-L20", "src/a.ts:12"],
    ["report.csv", "report.csv"],
  ])("%s is %s", (address, name) => expect(fileOfAddress(address)).toBe(name));

  it.each([
    ...["https://example.com/a.csv", "mailto:a@b.example", "javascript:alert(1)", "#top", "word"],
    ...["file://server/share/a.csv", "sandbox://server/a.csv"],
    // Signs that nobody sees, as they stand and behind a percent sign.
    ...["~/a\u001b]8;;x\u0007.csv", "~/a\u202egnp.csv", "sandbox:~/a%1B%5D8%3B%3Bx.csv"],
    ...["file:///tmp/a%0Ab.csv", "sandbox:~/a%E2%80%AEgnp.csv"],
  ])("%j names no file here", (address) => expect(fileOfAddress(address)).toBeUndefined());
});

describe("a look", () => {
  it("finds the file of the home, of the open folder and of a helper's folder, and gives the address of the real one", ({
    skip,
  }) => {
    skip(onWindows, "a name has no question mark there");
    const report = put(path.join(home, "report.csv"));
    const source = put(path.join(shop, "src", "a.ts"));
    const lane = path.join(root, "lane");
    const other = put(path.join(lane, "src", "b.ts"));
    expect(open("~/report.csv")).toBe(urlOf(report));
    expect(open(report)).toBe(urlOf(report));
    expect(open("src/a.ts:12")).toBe(urlOf(source));
    expect(open("./src/a.ts")).toBe(urlOf(source));
    expect(open("src/b.ts", { folders: () => [shop, lane] })).toBe(urlOf(other));
    symlinkSync(source, path.join(shop, "latest.ts"));
    expect(open("latest.ts"), "never an address with a link in it").toBe(urlOf(source));
    const odd = put(path.join(home, "a b#c?d%e.csv"));
    expect(open(odd)).toBe(urlOf(odd));
    expect(urlOf(odd)).toMatch(/a%20b%23c%3Fd%25e\.csv$/u);
  });

  it("finds nothing that is not there, that is hidden, or that belongs to somebody else", () => {
    put(path.join(home, ".ssh", "notes.txt"));
    put(path.join(shop, ".github", "ci.yml"));
    symlinkSync(path.join(home, ".ssh"), path.join(shop, "keys"));
    symlinkSync("/etc", path.join(shop, "system"));
    for (const name of [
      ...["~/none.csv", "~/.ssh/notes.txt", "keys/notes.txt", "system/hosts", "/etc/hosts"],
      ...["../.ssh/notes.txt", "~/shop/../.ssh/notes.txt", "~someone/a.csv", "//server/a.csv"],
      ...["/net/server/a.csv", "a\u0007.csv"],
    ])
      expect(fileFinder(places)!(name), name).toBeUndefined();
    expect(open(".github/ci.yml"), "the open folder is open").toBe(
      urlOf(path.join(shop, ".github", "ci.yml")),
    );
    // A chat in the home itself does not open the hidden folders of it.
    const inHome = { folders: () => [home] };
    expect(open(".ssh/notes.txt", inHome)).toBeUndefined();
    expect(open("shop/.github/ci.yml", inHome)).toBeUndefined();
    execFileSync("mkfifo", [path.join(shop, "pipe.txt")]);
    expect(fileFinder(places)!("pipe.txt")).toBeUndefined();
  });

  it.each(
    (
      "run.command run.sh run.terminal run.workflow run.exe run.bat run.lnk run.app run.tool run.scpt run.webloc run.inetloc " +
      "run.fileloc run.url run.desktop run.pkg run.dmg run.jar run.cmd run.ps1 run.js run.py run.rb run.pl run.vbs run.reg run.hta " +
      "a.docm a.xlsm a.pptm a.doc a.xls a.ppt a.rtf a.zip a.iso a.img a.m3u a.pls a.ics a.vcf a.eml a.mobileconfig a.webarchive " +
      "a.mht a.chm RUN.COMMAND Makefile a.unknown"
    ).split(" "),
  )("%s opens its folder", (name) => {
    put(path.join(shop, "out", name));
    expect(open(`out/${name}`)).toBe(urlOf(path.join(shop, "out")));
  });

  it("judges the real file: a name that looks harmless opens the folder of the program behind it", () => {
    put(path.join(shop, "bin", "start.command"));
    symlinkSync(path.join(shop, "bin", "start.command"), path.join(shop, "report.pdf"));
    expect(open("report.pdf")).toBe(urlOf(path.join(shop, "bin")));
  });

  it("a folder opens, and one that can be a program opens the folder around it", () => {
    mkdirSync(path.join(shop, "docs"));
    put(path.join(shop, "Notes.app", "Contents", "MacOS", "Notes"));
    put(path.join(shop, "Notes.app", "Makefile"));
    expect(open("./docs")).toBe(urlOf(path.join(shop, "docs")));
    expect(open("./Notes.app")).toBe(urlOf(shop));
    expect(open("Notes.app/Makefile")).toBe(urlOf(shop));
  });

  it("a web page opens only out of a folder of the chat", () => {
    for (const ending of ["html", "htm", "svg"]) {
      const page = put(path.join(shop, `index.${ending}`));
      const saved = put(path.join(home, "Downloads", `index.${ending}`));
      put(path.join(shop, ".omega-artifacts", `kept.${ending}`));
      expect(open(`index.${ending}`)).toBe(urlOf(page));
      expect(open(saved)).toBe(urlOf(path.dirname(saved)));
      expect(open(`.omega-artifacts/kept.${ending}`)).toBe(
        urlOf(path.join(shop, ".omega-artifacts")),
      );
    }
  });

  it("a document that is marked as a program opens its folder", ({ skip }) => {
    skip(onWindows, "a file has no such mark there");
    for (const mode of [0o755, 0o711, 0o641]) {
      chmodSync(put(path.join(shop, "out", "all.csv")), mode);
      expect(open("out/all.csv")).toBe(urlOf(path.join(shop, "out")));
    }
  });

  it("a folder that is made like a program opens the folder around it, whatever its name", () => {
    put(path.join(shop, "report", "Contents", "Info.plist"));
    put(path.join(shop, "report", "Makefile"));
    expect(open("./report")).toBe(urlOf(shop));
    expect(open("report/Makefile")).toBe(urlOf(shop));
  });

  it("a line of nothing but dots does not hold the screen", () => {
    const start = performance.now();
    for (const sign of [".", ":", "…"])
      expect(withFiles(`${sign.repeat(200_000)}x`, fileFinder(places))).toHaveLength(1);
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it("makes no address over SSH, in tmux, on Windows or in a terminal that is not known; there the whole path is said", () => {
    const report = put(path.join(home, "report.csv"));
    for (const env of [
      { ...ITERM, SSH_CONNECTION: "1" },
      { ...ITERM, TMUX: "/tmp/tmux-501/default,1,0" },
      { TERM_PROGRAM: "Apple_Terminal" },
      {},
    ])
      expect(fileFinder({ ...places, env })!("~/report.csv")).toEqual({ full: report });
    expect(fileFinder({ ...places, platform: "win32" })!("~/report.csv")).toBeUndefined();
    for (const env of [
      { TERM_PROGRAM: "ghostty" },
      { TERM_PROGRAM: "WezTerm" },
      { TERM_PROGRAM: "vscode" },
      { TERM: "xterm-kitty" },
      { VTE_VERSION: "7600" },
    ])
      expect(opensAddresses(env)).toBe(true);
    expect(fileFinder(undefined), "no chat has said its folders").toBeUndefined();
  });

  it("looks at some names of an answer and not at ten thousand", () => {
    const find = fileFinder(places)!;
    for (let at = 0; at < 10_000; at += 1) find(`none-${at}.csv`);
    put(path.join(shop, "late.csv"));
    expect(find("late.csv")).toBeUndefined();
  });
});

it("the keys that open a link are those of the terminal", () => {
  const says = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => howToOpen(env, platform);
  expect(says({ TERM_PROGRAM: "iTerm.app" }, "darwin")).toBe(
    "Cmd and click opens a file, or its folder.",
  );
  expect(says({ TERM_PROGRAM: "vscode" }, "darwin")).toBe(
    "Cmd and click opens a file, or its folder.",
  );
  expect(says({ TERM_PROGRAM: "vscode" }, "linux")).toBe(
    "Ctrl and click opens a file, or its folder.",
  );
  expect(says({ VTE_VERSION: "7600" }, "linux")).toBe(
    "Ctrl and click opens a file, or its folder.",
  );
  expect(says({ TERM: "xterm-kitty" }, "linux")).toBe("A click opens a file, or its folder.");
  expect(says({ TERM_PROGRAM: "rio" }, "linux")).toBeUndefined();
  expect(says({ TERM_PROGRAM: "Apple_Terminal" }, "darwin")).toBeUndefined();
  expect(says({ TERM_PROGRAM: "iTerm.app", SSH_TTY: "/dev/pts/1" }, "darwin")).toBeUndefined();
});

describe("a web address among words", () => {
  const none = () => undefined;
  const linksIn = (text: string) => withFiles(text, none).filter(({ href }) => href !== undefined);
  it("opens as a whole, without the end of the sentence", () => {
    expect(withFiles("See https://example.com/a?b=c&d=e#f.", none)).toEqual([
      { text: "See " },
      { text: "https://example.com/a?b=c&d=e#f", href: "https://example.com/a?b=c&d=e#f" },
      { text: "." },
    ]);
    const texts = linksIn(
      "(https://example.com/a), https://example.com/b_(c) and [https://example.com/d]: https://example.com/e,f;",
    ).map(({ text }) => text);
    expect(texts).toEqual([
      "https://example.com/a",
      "https://example.com/b_(c)",
      "https://example.com/d",
      "https://example.com/e,f",
    ]);
    const tea = "https://example.com/wiki/Tea_(drink)";
    for (const text of [`(${tea})`, `((${tea}))`, `[${tea}].`, `(see ${tea}), then`, tea])
      expect(linksIn(text), text).toEqual([{ text: tea, href: tea }]);
  });
  it("is no link with a password in it, with another beginning, or alone", () => {
    for (const text of [
      "https://ana:pw12@example.com/a",
      "ftp://example.com/a",
      "javascript://example.com",
      "https://",
      "https://example.com\\@example.org/a",
      "https://example.com/\u202egpj.exe",
      "https://example.com/a\u200bb",
    ])
      expect(linksIn(text), text).toEqual([]);
  });
  it("very many signs behind one do not hold the screen", () => {
    const start = performance.now();
    for (const sign of [")", "(", "]", ".", "()"])
      withFiles(`https://example.com/${sign.repeat(100_000)}`, none);
    expect(performance.now() - start).toBeLessThan(1_500);
  });
  it("every piece of a long one opens all of it", () => {
    const address = `https://example.com/sign-in?state=${"abcdefghij".repeat(30)}`;
    const drawn = renderToString(
      createElement(Markdown, { theme: plainTuiTheme, text: `Open ${address} now.`, files: none }),
      { columns: 80 },
    );
    const pieces = drawn.split("\n").filter((row) => /abcdefghij/u.test(row));
    expect(pieces.length).toBeGreaterThan(3);
    for (const row of pieces) expect(row).toContain(`\u001b]8;;${address}\u0007`);
  });
});

describe("what stands on the screen", () => {
  it("in the full screen every kind of line has its files as links: words, code, a list, a heading, a table, bold", () => {
    const at = (name: string): string => `\u001b]8;;${urlOf(put(path.join(shop, name)))}\u0007`;
    const [a, b, c, d, e, f, g] = "abcdefg".split("").map((name) => at(`src/${name}.ts`));
    const text = [
      "I changed src/a.ts:12 and `src/b.ts`, not src/none.ts.",
      "",
      "- the test is [Download it](sandbox:src/c.ts)",
      "",
      "## About src/d.ts",
      "",
      "| file | what |",
      "| --- | --- |",
      "| src/e.ts | new |",
      "",
      "**src/f.ts** costs $x^2$ and src/g.ts",
    ].join("\n");
    const drawn = renderToString(
      createElement(Markdown, { theme: plainTuiTheme, text, files: fileFinder(places) }),
      { columns: 100 },
    );
    for (const link of [a, b, c, d, e, f, g]) expect(drawn).toContain(link);
    expect(drawn).toContain("src/a.ts:12\u001b]8;;\u0007");
    expect(drawn).not.toMatch(/Download|sandbox/u);
    expect(drawn).not.toContain("none.ts\u001b");
  });

  it("the answer of a model that knows other products: the name of the file, and it opens", () => {
    const report = put(path.join(home, "report.csv"));
    const answer =
      "Yes — I created a ready-to-import CSV sheet: [Download report.csv](sandbox:~/report.csv)";
    const link = `\u001b]8;;${urlOf(report)}\u0007~/report.csv\u001b]8;;\u0007`;
    const drawn = renderInline(answer, true, fileFinder(places));
    expect(drawn).toContain(link);
    expect(drawn).not.toMatch(/Download|sandbox/u);
    // The same words without a link where there is none: not there, without colours, in an unknown terminal.
    expect(renderInline(answer, false, fileFinder(places))).toBe(
      `Yes — I created a ready-to-import CSV sheet: ${report}`,
    );
    rmSync(report);
    expect(renderInline(answer, true, fileFinder(places))).toBe(
      "Yes — I created a ready-to-import CSV sheet: ~/report.csv",
    );
  });

  it("names in words, in code and in bold; the words around them stay", () => {
    const [one, two] = [put(path.join(shop, "my_file_1.ts")), put(path.join(shop, "b c.md"))];
    const find = fileFinder(places);
    const text = "See my_file_1.ts:3, `b c.md` and **my_file_1.ts** or not.ts.";
    const drawn = renderInline(text, true, find);
    // eslint-disable-next-line no-control-regex
    expect(drawn.replace(/\u001b\]8;;[^\u0007]*\u0007|\u001b\[[0-9;]*m/gu, "")).toBe(
      "See my_file_1.ts:3, b c.md and my_file_1.ts or not.ts.",
    );
    expect(drawn.split(urlOf(one))).toHaveLength(3);
    expect(drawn.split(urlOf(two))).toHaveLength(2);
    expect(withFiles("a, my_file_1.ts.", find)).toEqual([
      { text: "a, " },
      { text: "my_file_1.ts", href: urlOf(one) },
      { text: "." },
    ]);
  });

  it("/links gives the same addresses: a program opens its folder there, too", ({ skip }) => {
    skip(onWindows, "no link is made there");
    const script = put(path.join(shop, "bin", "run.sh"));
    const notes = put(path.join(shop, "notes.md"));
    const links = answerLinks("See bin/run.sh and notes.md", shop, [], home, ITERM);
    expect(links.map(({ href, filePath }) => [href, filePath])).toEqual([
      [urlOf(path.join(shop, "bin")), script],
      [urlOf(notes), notes],
    ]);
    expect(answerLinks("notes.md", shop, [], home, {})[0]).not.toHaveProperty("href");
    expect(addressOfFile(script, places)).toBe(urlOf(path.join(shop, "bin")));
  });
});
