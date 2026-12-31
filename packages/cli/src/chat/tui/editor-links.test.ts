import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addressesOfFile, fileNow, filesOfChat, howToOpen } from "./answer-files.js";
import {
  addressIn,
  clickAddress,
  type Computer,
  EDITORS,
  editorChosen,
  editorChosenIn,
  editorForClicks,
  editorOf,
  editorsHere,
  editorToOpen,
  isEditorChoice,
  isToEdit,
  NO_EDITOR,
  programOf,
  READ_HERE,
  sharesFiles,
  WINDOW_EDITORS,
  wordsForProgram,
} from "./editor-links.js";
import { type FileChoiceSeams, fileChoices } from "./open-file.js";
import { sanitizeTuiPreferences } from "./preferences.js";
import { chosenEditorWords, clickWords, editorWords } from "./run-words.js";

const editor = (id: string) => EDITORS.find((one) => one.id === id)!;
const ITERM = { TERM_PROGRAM: "iTerm.app" };
const VSCODE = {
  TERM_PROGRAM: "vscode",
  TERM_PROGRAM_VERSION: "1.107.0",
  __CFBundleIdentifier: "com.microsoft.VSCode",
};
const CURSOR = {
  TERM_PROGRAM: "vscode",
  TERM_PROGRAM_VERSION: "2.3.21",
  VSCODE_GIT_ASKPASS_MAIN:
    "/Applications/Cursor.app/Contents/Resources/app/extensions/git/dist/askpass-main.js",
};

describe("which editor is known", () => {
  it.each([
    ["nobody said one", {}, undefined, undefined],
    ["the person's choice", { ...VSCODE, OMEGA_EDITOR: "code" }, "zed", "zed"],
    ["none, by choice", { ...VSCODE, EDITOR: "code" }, NO_EDITOR, undefined],
    ["a choice that is none", { EDITOR: "cursor" }, "javascript", "cursor"],
    [
      "OMEGA_EDITOR before the terminal",
      { ...VSCODE, OMEGA_EDITOR: "cursor -g" },
      undefined,
      "cursor",
    ],
    ["the terminal before EDITOR", { ...CURSOR, EDITOR: "code --wait" }, undefined, "cursor"],
    ["VS Code's own terminal", VSCODE, undefined, "vscode"],
    ["Zed's own terminal", { TERM_PROGRAM: "zed" }, undefined, "zed"],
    ["EDITOR with a path", { EDITOR: "/usr/local/bin/code --wait" }, undefined, "vscode"],
    [
      "the program of another one with that name",
      { EDITOR: "/Applications/Cursor.app/Contents/Resources/app/bin/code" },
      undefined,
      "cursor",
    ],
    ["vim in VISUAL", { VISUAL: "vim", EDITOR: "code" }, undefined, undefined],
    [
      "one made from VS Code that does not say which",
      { TERM_PROGRAM: "vscode" },
      undefined,
      undefined,
    ],
    [
      "one that says two",
      { ...CURSOR, __CFBundleIdentifier: "com.microsoft.VSCode" },
      undefined,
      undefined,
    ],
    ["a shell word", { EDITOR: "sh -c 'code'" }, undefined, undefined],
  ])("%s", (_name, env, choice, id) => {
    expect(editorOf(env, choice)?.editor.id).toBe(id);
  });
});

describe("the editor that Omega opens a file in itself", () => {
  it.each([
    ["nobody said one", {}, undefined, undefined],
    ["the person's choice before all", { ...VSCODE, OMEGA_EDITOR: "code" }, "vim", "vim"],
    ["none, by choice", { EDITOR: "vim" }, NO_EDITOR, undefined],
    ["vim in VISUAL", { VISUAL: "vim", EDITOR: "code" }, undefined, "vim"],
    ["a path to nvim", { EDITOR: "/opt/homebrew/bin/nvim -u NONE" }, undefined, "nvim"],
    ["the terminal before EDITOR", { ...CURSOR, EDITOR: "nano" }, undefined, "cursor"],
    ["OMEGA_EDITOR before the terminal", { ...CURSOR, OMEGA_EDITOR: "hx" }, undefined, "helix"],
    ["a script with that name in it", { EDITOR: "sh -c vim" }, undefined, undefined],
  ])("%s", (_name, env, choice, id) => {
    expect(editorToOpen(env, choice)?.id).toBe(id);
  });

  it("is never one behind a link when it needs this window", () => {
    expect(editorOf({ ...VSCODE, EDITOR: "code" }, "vim")).toBeUndefined();
    expect(
      clickAddress({ path: "/shop/a.js", opensByItself: false }, VSCODE, "nano"),
    ).toBeUndefined();
  });
});

describe.skipIf(process.platform === "win32")("which editors are on this computer", () => {
  const computer = (platform: NodeJS.Platform, ...files: readonly string[]): Computer => ({
    platform,
    home: "/Users/you",
    has: (file) => files.includes(file),
  });
  const CODE = "/Applications/Visual Studio Code.app";
  const here = (on: Computer, env: Record<string, string> = {}, hasScreen = true) =>
    editorsHere({ PATH: "/usr/bin:/opt/homebrew/bin", ...env }, hasScreen, on).map(({ id }) => id);

  it("finds the apps of a Mac that have no command, and what stands on the PATH", () => {
    const mac = computer(
      "darwin",
      CODE,
      `${CODE}/Contents/Resources/app/bin/code`,
      "/Users/you/Applications/Zed.app",
      "/usr/bin/vim",
    );
    expect(here(mac)).toEqual(["vscode", "zed", "vim"]);
    expect(programOf(editor("vscode"), {}, mac)).toBe(`${CODE}/Contents/Resources/app/bin/code`);
    expect(programOf(editor("zed"), { PATH: "/usr/bin" }, mac)).toBeUndefined();
    expect(here(computer("linux", "/opt/homebrew/bin/cursor", "/usr/bin/nano"))).toEqual([
      "cursor",
      "nano",
    ]);
    expect(here(computer("darwin"))).toEqual([]);
    expect(here(computer("win32", "/usr/bin/vim"))).toEqual([]);
  });

  it("knows Cursor behind the command `code`, which Cursor can take for itself", () => {
    const inCursor = "/Applications/Cursor.app/Contents/Resources/app/bin/code";
    const ofCursor = (file: string): string => (file === "/usr/bin/code" ? inCursor : file);
    const mac = { ...computer("darwin", "/usr/bin/code"), real: ofCursor };
    expect(here(mac)).toEqual(["cursor"]);
    expect(programOf(editor("cursor"), { PATH: "/usr/bin" }, mac)).toBe("/usr/bin/code");
    expect(programOf(editor("vscode"), { PATH: "/usr/bin" }, mac)).toBeUndefined();
    // On Linux the folder of the program says it. A folder of the person can have any name.
    const linux = (real: string) => ({ ...computer("linux", "/usr/bin/code"), real: () => real });
    expect(here(linux("/usr/share/cursor/bin/code"))).toEqual(["cursor"]);
    expect(here(linux("/usr/share/code/bin/code"))).toEqual(["vscode"]);
    expect(here(linux("/home/you/cursor/bin/code"))).toEqual(["vscode"]);
  });

  it("offers no window where nobody sees one, and at most four", () => {
    const all = computer(
      "darwin",
      ...EDITORS.map(({ app }) => `/Applications/${app}`),
      "/usr/bin/vim",
    );
    expect(here(all)).toHaveLength(4);
    expect(here(all, {}, false)).toEqual(["vim"]);
    expect(here(all, { container: "docker" })).toEqual(["vim"]);
  });

  it("offers nano before vim: it says its own keys", () => {
    const linux = computer("linux", "/usr/bin/vim", "/usr/bin/nvim", "/usr/bin/nano");
    expect(here(linux)).toEqual(["nano", "nvim", "vim"]);
    for (const { back } of WINDOW_EDITORS) expect(back).toMatch(/comes back$/u);
  });

  it("knows no editor for who reads here, whatever the environment names", () => {
    const env = { VISUAL: "vim", EDITOR: "code", TERM_PROGRAM: "zed" };
    expect(isEditorChoice(READ_HERE)).toBe(true);
    expect(editorChosen(READ_HERE)).toBeUndefined();
    expect(editorOf(env, READ_HERE)).toBeUndefined();
    expect(editorToOpen(env, READ_HERE)).toBeUndefined();
    expect(editorForClicks(READ_HERE)).toBe(NO_EDITOR);
    expect(["vim", NO_EDITOR, undefined].map(editorForClicks)).toEqual([
      "vim",
      NO_EDITOR,
      undefined,
    ]);
    expect(sanitizeTuiPreferences({ editor: READ_HERE })).toEqual({ editor: READ_HERE });
  });

  it("takes no program from a folder of the project, nor from one that PATH does not name whole", () => {
    const shop = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-own-code-")));
    mkdirSync(path.join(shop, ".git"));
    mkdirSync(path.join(shop, "bin"));
    writeFileSync(path.join(shop, "bin/code"), "#!/bin/sh\n");
    chmodSync(path.join(shop, "bin/code"), 0o755);
    const before = process.cwd();
    try {
      process.chdir(shop);
      for (const PATH of [`${shop}/bin`, "bin", "./bin:", `/no:${shop}/bin`])
        expect([
          PATH,
          programOf(editor("vscode"), { PATH }, { ...computer("linux"), has: () => true }),
        ]).toEqual([PATH, PATH.startsWith("/no") ? "/no/code" : undefined]);
    } finally {
      process.chdir(before);
      rmSync(shop, { recursive: true, force: true });
    }
  });

  it("gives each its own words for a line", () => {
    expect(wordsForProgram(editor("vscode"), "/a.js", 4)).toEqual(["-g", "/a.js:4"]);
    expect(wordsForProgram(editor("zed"), "/a.js", 4)).toEqual(["/a.js:4"]);
    expect(wordsForProgram(editor("zed"), "/a.js", 0)).toEqual(["/a.js"]);
    expect(wordsForProgram(editor("cursor"), "/a:4.js")).toBeUndefined();
    const takes = (id: string, line: string) =>
      WINDOW_EDITORS.find((one) => one.id === id)!.takes("/a.js", line);
    // nano takes "/a.js:4" for the name of a new file.
    expect([takes("vim", "4"), takes("nano", "4"), takes("nano", ""), takes("helix", "4")]).toEqual(
      [["+4", "/a.js"], ["+4", "/a.js"], ["/a.js"], ["/a.js:4"]],
    );
  });
});

describe("the address in an editor", () => {
  it("names the file and its line, every other sign escaped", () => {
    expect(addressIn(editor("cursor"), "/shop/cart.js", 12)).toBe("cursor://file/shop/cart.js:12");
    expect(addressIn(editor("vscode"), "/my shop/ä#b?c&d='(e).js")).toBe(
      "vscode://file/my%20shop/%C3%A4%23b%3Fc%26d%3D%27%28e%29.js",
    );
  });

  it.each([
    "/shop/a:12",
    "/shop/a:b.js",
    "/shop/a%2Fb.js",
    "/shop/a\\b.js",
    "shop/a.js",
    `/${"a".repeat(2_100)}.js`,
  ])("is not made for %s: another file could open", (file) => {
    for (const one of EDITORS) expect(addressIn(one, file, 3)).toBeUndefined();
  });

  it.each([0, -1, 1.5, Number.NaN, 1e300])("leaves out the line %s", (line) => {
    expect(addressIn(editor("zed"), "/a.js", line)).toBe("zed://file/a.js");
  });

  it("is a plain file address in the editor's own terminal, where that opens it itself", () => {
    const at = (env: Record<string, string>, choice?: string) =>
      clickAddress({ path: "/shop/cart.ts", line: 12, opensByItself: true }, env, choice);
    expect(at(VSCODE)).toBe("file:///shop/cart.ts#12");
    expect(at({ ...VSCODE, TERM: "xterm-256color" })).toBe("file:///shop/cart.ts#12");
    expect(at({ TERM_PROGRAM: "zed" })).toBe("file:///shop/cart.ts:12");
    // Older ones hand it to the computer.
    expect(at({ ...VSCODE, TERM_PROGRAM_VERSION: "1.104.3" })).toBe(
      "vscode://file/shop/cart.ts:12",
    );
    expect(at({ ...VSCODE, TERM_PROGRAM_VERSION: "" })).toBe("vscode://file/shop/cart.ts:12");
    // Its number is not one of VS Code.
    expect(at({ ...CURSOR, TERM_PROGRAM_VERSION: "1.110.0" })).toBe(
      "cursor://file/shop/cart.ts:12",
    );
    expect(at(VSCODE, "zed")).toBe("zed://file/shop/cart.ts:12");
    const strange = { path: "/shop/a:12", line: 3, opensByItself: true };
    expect(clickAddress(strange, VSCODE)).toBeUndefined();
  });

  it("is never a plain one for a script: another terminal can have the name of the editor's", () => {
    for (const terminal of [VSCODE, { TERM_PROGRAM: "zed" }, CURSOR, { TERM_PROGRAM: "iTerm.app" }])
      for (const TERM of ["", "xterm-256color", "xterm-kitty", "foot", "alacritty"])
        for (const choice of [undefined, "vscode", "zed"]) {
          const script = { path: "/shop/run.sh", line: 2, opensByItself: false };
          const address = clickAddress(script, { ...terminal, TERM }, choice);
          expect(address ?? "none", JSON.stringify({ terminal, TERM, choice })).toMatch(
            /^(?:none$|(?:vscode|cursor|zed):\/\/file\/shop\/run\.sh:2$)/u,
          );
        }
    // What opens by itself loses nothing there but the short way.
    const page = { path: "/shop/cart.ts", line: 2, opensByItself: true };
    expect(clickAddress(page, { ...VSCODE, TERM: "xterm-kitty" })).toBe(
      "vscode://file/shop/cart.ts:2",
    );
  });

  it("is not made where the path is another file for the editor", () => {
    for (const name of ["REMOTE_CONTAINERS", "CODESPACES", "VSCODE_IPC_HOOK_CLI"]) {
      const file = { path: "/shop/cart.js", line: 1, opensByItself: false };
      expect(clickAddress(file, { ...VSCODE, [name]: "x" })).toBeUndefined();
    }
    expect(sharesFiles({}, (file) => file === "/.dockerenv")).toBe(false);
    expect(sharesFiles({}, () => false)).toBe(true);
  });
});

it("gives an editor source and text, and nothing that is a program", () => {
  for (const name of [
    "a.js",
    "main.py",
    "run.sh",
    "App.TSX",
    "Makefile",
    ".gitignore",
    "README.md",
    "main.zig",
    "schema.prisma",
    "go.mod",
    "go.sum",
    "flake.nix",
    "gradle.properties",
    ".env.example",
  ])
    expect([name, isToEdit(`/x/${name}`)]).toEqual([name, true]);
  for (const name of [
    ..."command tool app desktop terminal workflow scpt applescript bat cmd ps1 vbs jar exe pkg dmg url webloc code-workspace vsix ipynb pdf csv png"
      .split(" ")
      .map((ending) => `a.${ending}`),
    "a.js.command",
    "program",
    ".env",
  ])
    expect([name, isToEdit(`/x/${name}`, 3)]).toEqual([name, false]);
  expect([isToEdit("/x/index.html"), isToEdit("/x/index.html", 3)]).toEqual([false, true]);
});

describe("a click", () => {
  let shop = "";
  beforeEach(() => {
    shop = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-editor-")));
    for (const name of ["cart.js", "run.sh", "cart.ts", "index.html", "sheet.csv", "go.command"])
      writeFileSync(path.join(shop, name), "one\n");
    chmodSync(path.join(shop, "run.sh"), 0o755);
    mkdirSync(path.join(shop, "src.js"));
  });
  afterEach(() => rmSync(shop, { recursive: true, force: true }));
  const at = (name: string, env: NodeJS.ProcessEnv, chosen?: string) =>
    addressesOfFile(name, {
      folders: () => [shop],
      env,
      editor: () => chosen,
      home: "/nobody",
    }).href?.replaceAll(shop, "…");

  it("opens a script in the known editor, and only its folder without one", () => {
    expect(at("cart.js:12", ITERM, "cursor")).toBe("cursor://file…/cart.js:12");
    expect(at("run.sh", ITERM, "cursor")).toBe("cursor://file…/run.sh");
    expect(at("cart.js:12", ITERM)).toBe("file://…");
    expect(at("run.sh:3", ITERM)).toBe("file://…");
  });

  it("hands no script to the computer from a terminal that was started out of the editor's", () => {
    const kitty = { ...VSCODE, TERM: "xterm-kitty" };
    const foot = { TERM_PROGRAM: "zed", TERM: "foot" };
    for (const [name, env, address] of [
      ["run.sh", kitty, "vscode://file…/run.sh"],
      ["cart.js:3", kitty, "vscode://file…/cart.js:3"],
      ["run.sh", foot, "zed://file…/run.sh"],
      ["cart.js:3", VSCODE, "vscode://file…/cart.js:3"],
    ] as const)
      expect([name, at(name, env)]).toEqual([name, address]);
  });

  it("leaves pages, tables, programs and folders as they are", () => {
    for (const chosen of [undefined, "cursor"]) {
      expect(at("index.html", ITERM, chosen)).toBe("file://…/index.html");
      expect(at("sheet.csv", ITERM, chosen)).toBe("file://…/sheet.csv");
      expect(at("go.command", ITERM, chosen)).toBe("file://…");
      expect(at("src.js", ITERM, chosen)).toBe("file://…");
    }
    expect(at("index.html:9", ITERM, "cursor")).toBe("cursor://file…/index.html:9");
  });

  it("names the line for iTerm2 where the file opens by itself, and for no other terminal", () => {
    expect(at("cart.ts:12", ITERM)).toBe("file://…/cart.ts#12");
    expect(at("cart.ts#L12", ITERM)).toBe("file://…/cart.ts#12");
    expect(at("sheet.csv:2", ITERM)).toBe("file://…/sheet.csv");
    for (const program of ["ghostty", "WezTerm"])
      expect(at("cart.ts:12", { TERM_PROGRAM: program })).toBe("file://…/cart.ts");
  });

  it("is not made over SSH, in tmux, or in a terminal that is not known", () => {
    for (const env of [
      { ...ITERM, SSH_TTY: "/dev/pts/1" },
      { ...ITERM, TMUX: "1" },
      { TERM_PROGRAM: "zed", SSH_CONNECTION: "1" },
      { TERM_PROGRAM: "Apple_Terminal" },
    ])
      expect(at("cart.js", env, "cursor")).toBeUndefined();
  });

  it("opens nothing but text in Zed's own terminal: a folder can bring tasks", () => {
    const zed = { TERM_PROGRAM: "zed" };
    expect(at("cart.ts:4", zed)).toBe("file://…/cart.ts:4");
    expect(at("cart.js:4", zed)).toBe("zed://file…/cart.js:4");
    for (const name of ["src.js", "go.command", "sheet.csv"]) expect(at(name, zed)).toBeUndefined();
  });

  it("is offered in the list of a file, too, and looks once more before it opens", async () => {
    const places = { folders: () => [shop], env: ITERM, home: "/nobody" };
    const [file] = filesOfChat([{ role: "assistant", text: "`cart.js`" }], places).files;
    const [started, said]: [string[][], string[]] = [[], []];
    const seams: FileChoiceSeams = {
      env: ITERM,
      platform: "darwin",
      copy: () => "clipboard",
      say: ([words]) => void said.push(words!),
      start: async (command, args) => (started.push([command, ...args]), { opened: true }),
      now: (one) => fileNow(one, places),
      editor: "cursor",
      programOf: () => undefined,
      editorsHere: () => EDITORS,
    };
    const first = fileChoices(file!, seams)[0]!;
    expect(first.text).toBe("Open in Cursor");
    first.run();
    expect(started).toEqual([["open", `cursor://file${shop}/cart.js`]]);
    rmSync(path.join(shop, "cart.js"));
    first.run();
    expect(started).toHaveLength(1);
    expect(said.at(-1)).toBe("cart.js is not there any more");
    let asked = 0;
    const { editor: _none, ...without } = seams;
    const ask = fileChoices(file!, { ...without, askThenOpen: () => void (asked += 1) })[0]!;
    expect(ask.text).toBe("Open it");
    ask.run();
    expect(asked).toBe(1);
    expect(fileChoices(file!, { ...seams, platform: "win32" }).map(({ text }) => text)).toEqual([
      "Show in Explorer",
      "Copy the path",
    ]);
  });
});

it("says in /help in which editor a click opens a file, and how to choose one", () => {
  const home = mkdtempSync(path.join(tmpdir(), "omega-editor-help-"));
  const env = { ...ITERM, HOME: home, OMEGA_HOME: home };
  expect(clickWords(env)).toBe(
    "Cmd and click opens a file, or its folder. /editor opens scripts in your editor, too.",
  );
  writeFileSync(path.join(home, "tui-preferences.json"), '{"editor":"cursor"}');
  expect(clickWords(env)).toBe("Cmd and click opens a file in Cursor. /editor changes it.");
  expect(clickWords({ ...env, SSH_CONNECTION: "1 2 3 4" })).toBeUndefined();
  rmSync(home, { recursive: true, force: true });
  expect(howToOpen({ TERM_PROGRAM: "zed" }, "linux", "Zed")).toBe(
    "Ctrl and click opens a file in Zed.",
  );
  expect(howToOpen({ TERM_PROGRAM: "zed" }, "linux")).toBeUndefined();
  expect(editorWords(ITERM, "cursor")).toBe("Files open in Cursor. /editor changes it.");
  expect(editorWords(ITERM, undefined)).toContain("/editor chooses the editor");
  expect(chosenEditorWords(editor("cursor"), " (saved)")).toBe(
    "Files open in Cursor now (saved). /editor changes it.",
  );
  expect(chosenEditorWords(editor("vscode"), "")).toBe(
    "Files open in VS Code now. VS Code asks at the first click whether it may open them. /editor changes it.",
  );
  expect(chosenEditorWords(undefined, "")).toBe(
    "A script shows only its folder now. /editor changes it.",
  );
});

it("finds the choice of the full screen in the line chat, too", () => {
  const home = mkdtempSync(path.join(tmpdir(), "omega-editor-home-"));
  const env = { HOME: home, OMEGA_HOME: home };
  expect(editorChosenIn(env)()).toBeUndefined();
  for (const [kept, id] of [
    ['{"editor":"zed"}', "zed"],
    ['{"editor":"javascript"}', undefined],
    ['{"__proto__":{"editor":"zed"}}', undefined],
    ["[", undefined],
  ] as const) {
    writeFileSync(path.join(home, "tui-preferences.json"), kept);
    expect([kept, editorChosenIn(env)()]).toEqual([kept, id]);
  }
  rmSync(home, { recursive: true, force: true });
});

it("keeps the choice, and no word that is none", () => {
  expect(sanitizeTuiPreferences({ editor: "cursor" })).toEqual({ editor: "cursor" });
  expect(sanitizeTuiPreferences({ editor: NO_EDITOR })).toEqual({ editor: NO_EDITOR });
  for (const editor of ["javascript", "file", "", 3, null, "Cursor"])
    expect(sanitizeTuiPreferences({ editor })).toEqual({});
});
