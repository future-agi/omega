// The app's files in portions, as the bundle writes them for the first screen of the chat.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LARGEST_FILE, loadPortions, writeChatParts } from "./bundle-chat-parts.mjs";

/** A bundle's record: file -> [size, files it needs at once, files it loads later]. */
function record(files, modules) {
  const outputs = {};
  for (const [name, [bytes, needs = [], later = []]] of Object.entries(files))
    outputs[`out/${name}`] = {
      bytes,
      inputs: { [modules[name] ?? `packages/core/dist/${name}`]: { bytesInOutput: bytes } },
      imports: [
        ...needs.map((to) => ({ path: `out/${to}`, kind: "import-statement" })),
        ...later.map((to) => ({ path: `out/${to}`, kind: "dynamic-import" })),
        { path: "node:fs", kind: "import-statement", external: true },
      ],
    };
  const inputs = Object.fromEntries(
    Object.values(outputs).flatMap(({ inputs: held }) => Object.keys(held).map((key) => [key, {}])),
  );
  return { inputs, outputs };
}

const MODULES = {
  "index.mjs": "packages/cli/dist/index.js",
  "dispatch.mjs": "packages/cli/dist/cli-fast-dispatch.js",
  "screen.mjs": "packages/cli/dist/chat/tui/fast-boot.js",
  "folder.mjs": "packages/cli/dist/chat/tui/use-directory-trust-inventory.js",
  "question.mjs": "packages/cli/dist/chat/tui/folder-question-first.js",
  "key.mjs": "packages/cli/dist/chat-command/env-key-question.js",
  "main.mjs": "packages/cli/dist/cli-main.js",
  "command.mjs": "packages/cli/dist/chat-command.js",
  "app.mjs": "packages/cli/dist/chat/tui/App.js",
  "entry.mjs": "packages/cli/dist/chat/tui/entry.js",
};
const FILES = {
  "index.mjs": [1, [], ["dispatch.mjs"]],
  "dispatch.mjs": [1, [], ["screen.mjs"]],
  "screen.mjs": [1, ["ink.mjs"], ["folder.mjs", "entry.mjs"]],
  "ink.mjs": [5],
  "folder.mjs": [1, ["base.mjs"]],
  "question.mjs": [1, ["base.mjs"]],
  "key.mjs": [1, ["base.mjs"]],
  "main.mjs": [1, ["base.mjs"], ["command.mjs"]],
  "command.mjs": [2, ["big.mjs", "small.mjs"]],
  "app.mjs": [2, ["ink.mjs", "small.mjs"]],
  "entry.mjs": [2, ["app.mjs", "late-user.mjs"], ["later.mjs"]],
  "big.mjs": [9, ["base.mjs"]],
  "small.mjs": [1, ["base.mjs"]],
  "base.mjs": [1],
  "late-user.mjs": [1],
  "later.mjs": [50],
};
const metafile = record(FILES, MODULES);

describe("the portions of the app", () => {
  const [command, app, entry] = [
    "cli/dist/chat-command.js",
    "cli/dist/chat/tui/App.js",
    "cli/dist/chat/tui/entry.js",
  ];
  const ahead = ["cli/dist/index.js", "cli/dist/chat/tui/fast-boot.js"];

  it("hold each file once, after the files it needs, and nothing that loads later or is there already", () => {
    expect(loadPortions(metafile, [command, app, entry], ahead, 1)).toEqual(
      ["base", "big", "small", "command", "app", "late-user", "entry"].map((name) => [
        `out/${name}.mjs`,
      ]),
    );
  });

  it("are as large as they may be, and name no file that another one of the portion loads", () => {
    expect(loadPortions(metafile, [command, app, entry], ahead, 5, 0)).toEqual([
      ["out/base.mjs"],
      ["out/big.mjs"],
      ["out/command.mjs", "out/app.mjs"],
      ["out/entry.mjs"],
    ]);
  });

  it("weigh each file for itself too: a hundred small ones take their time", () => {
    const count = (perFile) =>
      loadPortions(metafile, [command, app, entry], ahead, 100, perFile).length;
    expect([count(0), count(50)]).toEqual([1, 7]);
  });

  it("no file of a start is larger than one piece of work may be, and the message says what to do", () => {
    const files = { ...FILES, "big.mjs": [LARGEST_FILE, ["base.mjs"]] };
    const portions = (more) =>
      loadPortions(
        record({ ...files, "big.mjs": [LARGEST_FILE + more, ["base.mjs"]] }, MODULES),
        [command, app, entry],
        ahead,
      );
    expect(portions(0).flat()).toContain("out/big.mjs");
    expect(() => portions(1)).toThrow(
      /out\/big\.mjs of 2\.2 MB in one piece .*bundle-chat-cuts\.mjs/u,
    );
  });
});

describe("writing them", () => {
  let root;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-chat-parts-")));
    mkdirSync(path.join(root, "out"));
    for (const name of Object.keys(FILES))
      writeFileSync(path.join(root, "out", name), "export {};\n");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("replaces the words by imports of files beside each: the first screen, the two questions, what reads the folder, the rest", async () => {
    const [dispatch, screen] = ["dispatch.mjs", "screen.mjs"].map((name) =>
      path.join(root, "out", name),
    );
    writeFileSync(dispatch, 'var S = ["omega-packed-screen"];\n');
    writeFileSync(
      screen,
      'var K = ["omega-packed-key-question"], F = ["omega-packed-full-start"], Q = ["omega-packed-question"], A = ["omega-packed-folder"], B = ["omega-packed-app"];\n',
    );
    expect(await writeChatParts(metafile, root)).toBe(6);
    expect(readFileSync(dispatch, "utf8")).toBe('var S = [() => import("./screen.mjs")];\n');
    expect(readFileSync(screen, "utf8")).toBe(
      'var K = [() => import("./key.mjs")], F = [() => Promise.all([import("./main.mjs"), import("./command.mjs")])], Q = [() => import("./question.mjs")], A = [() => import("./folder.mjs")], B = [() => Promise.all([import("./command.mjs"), import("./entry.mjs")])];\n',
    );
  });

  it("fails when a word is gone, so the first screen cannot fall back unnoticed", async () => {
    await expect(writeChatParts(metafile, root)).rejects.toThrow("found 0");
    writeFileSync(path.join(root, "out", "dispatch.mjs"), 'var S = ["omega-packed-screen"];\n');
    writeFileSync(
      path.join(root, "out", "screen.mjs"),
      'var K = ["omega-packed-key-question"], F = ["omega-packed-full-start"], Q = ["omega-packed-question"], B = ["omega-packed-app"];\n',
    );
    await expect(writeChatParts(metafile, root)).rejects.toThrow("omega-packed-folder");
  });
});
