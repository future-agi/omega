/** "Files of this chat": what Omega made and changed, by how many lines, and the lines with the numbers they have now. */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { unifiedDiff } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FileOfChat } from "./answer-files.js";
import { chatFiles } from "./file-changes.js";
import { changedFiles, diffRows } from "./diff-rows.js";
import { annotateDiffLines } from "./markdown-format.js";
import { createRunTally, type RunTally } from "./run-status.js";
import type { TuiMessage, TuiTool } from "./types.js";

const LONG_AGO = new Date("2026-01-01T00:00:00Z");

describe.skipIf(process.platform === "win32")("the files of a chat", () => {
  let shop: string;
  let tally: RunTally;
  let messages: TuiMessage[];
  let calls = 0;
  beforeEach(() => {
    shop = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-file-changes-")));
    mkdirSync(path.join(shop, "src"));
    tally = createRunTally();
    messages = [];
    tally.asked("repair the cart");
    tally.status({ busy: true, statusLabel: "thinking" });
  });
  afterEach(() => {
    tally.dispose();
    rmSync(shop, { recursive: true, force: true });
  });

  const at = (name: string): string => path.join(shop, name);
  /** It lay there before the chat. */
  const lay = (name: string, text: string): void => {
    writeFileSync(at(name), text);
    utimesSync(at(name), LONG_AGO, LONG_AGO);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60); // the clock of a disk can be behind
  };
  const step = (tool: Partial<TuiTool> & { name: string }): void => {
    const id = `call-${(calls += 1)}`;
    tally.step({ detail: "", ...tool, id, state: "running" });
    tally.step({ detail: "", state: "ok", elapsedMs: 5, ...tool, id });
  };
  /** A step that writes the file, with the lines that Omega's own tools give back for it. */
  const write = (name: string, text: string): void => {
    let before = "";
    try {
      before = readFileSync(at(name), "utf8");
    } catch {
      // It is new.
    }
    writeFileSync(at(name), text);
    step({ name: "file_edit", detail: name, output: unifiedDiff(name, before, text) });
  };
  const say = (text: string): void =>
    void messages.push({ id: "a-final-1", role: "assistant", text });
  const list = (): readonly FileOfChat[] =>
    chatFiles(messages, tally.files, tally.steps.output, { folders: () => [shop], env: {} }).files;
  const words = (): readonly string[] => list().map(({ name, word }) => `${name} · ${word}`);
  const rows = (name: string): readonly string[] => {
    const lines = list().find((file) => file.name === name)!.lines!()!;
    return diffRows(changedFiles(lines.diff), 80, !lines.hasNumbers)
      .filter(({ kind }) => kind === "add" || kind === "del")
      .map(({ numbers, text }) => `${numbers.trim()} ${text}`.trim());
  };
  const numbered = (from: number, to: number): string =>
    Array.from({ length: to - from + 1 }, (_, index) => `line ${from + index}\n`).join("");

  it("says new, changed and only read, the last change first", () => {
    lay("src/basket.js", "a\n");
    lay("src/cart.js", numbered(1, 20));
    step({ name: "file_read", detail: "src/basket.js", output: "a", summary: "1 line" });
    write("src/cart.js", numbered(1, 20).replace("line 9\n", "line nine\nand a half\n"));
    write("notes.md", "one\ntwo\n");
    say("I changed `src/cart.js`, wrote `notes.md` and read `src/basket.js`.");
    expect(words()).toEqual([
      "notes.md · new",
      "src/cart.js · changed, +2 −1",
      "src/basket.js · only read",
    ]);
    expect(rows("src/cart.js")).toEqual(["9 -line 9", "9 +line nine", "10 +and a half"]);
    expect(rows("notes.md")).toEqual(["1 +one", "2 +two"]);
  });

  it("gives the lines the numbers that they have now, however often a file was changed", () => {
    lay("src/cart.js", numbered(1, 40));
    write("src/cart.js", numbered(1, 40).replace("line 30\n", "LINE 30\n"));
    const first = readFileSync(at("src/cart.js"), "utf8");
    write("src/cart.js", `top 1\ntop 2\n${first}`);
    const second = readFileSync(at("src/cart.js"), "utf8");
    write("src/cart.js", second.replace("top 2\n", "top two\n"));
    expect(rows("src/cart.js")).toEqual(["1 +top 1", "2 +top two", "30 -line 30", "32 +LINE 30"]);
    // What a later step changed back is no change.
    expect(words()).toEqual(["src/cart.js · changed, +3 −1"]);
  });

  it("leaves out what was taken back and what is gone", () => {
    lay("src/cart.js", numbered(1, 5));
    write("src/cart.js", numbered(1, 4));
    write("src/gone.js", "x\n");
    write("src/old.js", "x\n");
    writeFileSync(at("src/cart.js"), numbered(1, 5)); // as `/undo` does
    rmSync(at("src/gone.js"));
    step({ name: "file_delete", detail: "src/old.js", output: "" });
    writeFileSync(at("src/old.js"), "of somebody else\n");
    expect(words()).toEqual([]);
  });

  it("knows the state in between when only the last step was taken back", () => {
    lay("src/cart.js", numbered(1, 5));
    write("src/cart.js", numbered(1, 6));
    const kept = readFileSync(at("src/cart.js"), "utf8");
    write("src/cart.js", numbered(3, 6));
    writeFileSync(at("src/cart.js"), kept);
    expect(words()).toEqual(["src/cart.js · changed, +1 −0"]);
    expect(rows("src/cart.js")).toEqual(["6 +line 6"]);
  });

  it("knows a step that was taken back in the middle of the work", () => {
    const lines = numbered(1, 20);
    lay("a.txt", lines);
    write("a.txt", lines.replace("line 5\n", "line 5 AAA\n"));
    writeFileSync(at("a.txt"), lines); // `/undo`
    write("a.txt", lines.replace("line 15\n", "line 15 BBB\n"));
    expect(words()).toEqual(["a.txt · changed, +1 −1"]);
    expect(rows("a.txt")).toEqual(["15 -line 15", "15 +line 15 BBB"]);
    const kept = readFileSync(at("a.txt"), "utf8");
    write("a.txt", kept.replace("line 9\n", ""));
    writeFileSync(at("a.txt"), kept);
    expect(words()).toEqual(["a.txt · changed, +1 −1"]);
  });

  it("knows a line that was changed, taken back and changed in another way", () => {
    lay("a.txt", numbered(1, 9));
    write("a.txt", numbered(1, 9).replace("line 5\n", "one way\n"));
    writeFileSync(at("a.txt"), numbered(1, 9));
    write("a.txt", numbered(1, 9).replace("line 5\n", "another way\n"));
    expect(rows("a.txt")).toEqual(["5 -line 5", "5 +another way"]);
    // By hand after that: only what still stands there is a change.
    writeFileSync(at("a.txt"), `mine\n${readFileSync(at("a.txt"), "utf8")}`);
    expect(rows("a.txt")).toEqual(["-line 5", "+another way"]);
    expect(words()).toEqual(["a.txt · changed, +1 −1"]);
  });

  it("shows no line that stands nowhere: after /undo the person wrote on by hand", () => {
    const lines = numbered(1, 20);
    lay("b.txt", lines);
    write(
      "b.txt",
      lines.replace("line 3\n", "line 3 DDD\n").replace("line 12\n", "line 12 EEE\nmore\n"),
    );
    writeFileSync(at("b.txt"), `my own\n${lines}`);
    expect(words()).toEqual(["b.txt · changed"]);
    expect(list()[0]!.lines!()).toMatchObject({
      diff: "",
      why: "What Omega changed in it is not there any more.",
    });
    // One step takes a line out. Back again it is no change either.
    lay("c.txt", lines);
    write("c.txt", lines.replace("line 9\n", ""));
    writeFileSync(at("c.txt"), `my own\n${lines}`);
    expect(words()[0]).toBe("c.txt · changed");
    writeFileSync(at("c.txt"), `my own\n${lines.replace("line 9\n", "")}`);
    expect(words()[0]).toBe("c.txt · changed, +0 −1");
  });

  it("counts a change once that was done, taken back and done again", () => {
    const lines = numbered(1, 9);
    lay("a.txt", lines);
    write("a.txt", lines.replace("line 5\n", "line 5 AAA\n"));
    writeFileSync(at("a.txt"), lines);
    write("a.txt", lines.replace("line 5\n", "line 5 AAA\n"));
    expect(words()).toEqual(["a.txt · changed, +1 −1"]);
    writeFileSync(at("a.txt"), `my own\n${readFileSync(at("a.txt"), "utf8")}`);
    expect(words()).toEqual(["a.txt · changed, +1 −1"]);
    expect(rows("a.txt")).toEqual(["-line 5", "+line 5 AAA"]);
  });

  it("calls an empty file new, and one that was written as it was not changed", () => {
    lay("same.txt", "a\n");
    writeFileSync(at("empty.txt"), "");
    const raw = { path: "empty.txt", bytes: 0, evidence: { previousSha256: null } };
    step({ name: "file_write", detail: "empty.txt", output: "", raw: JSON.stringify(raw) });
    const same = { path: "same.txt", bytes: 2, unchanged: true, evidence: {} };
    step({ name: "file_write", detail: "same.txt", output: "", raw: JSON.stringify(same) });
    expect(words()).toEqual(["empty.txt · new"]);
    expect(list()[0]!.lines!()).toMatchObject({ added: 0, removed: 0, why: "It is empty." });
  });

  it("does not trust the date of a file that a command wrote", () => {
    step({ name: "file_read", detail: "a.txt", output: "a", summary: "1 line" });
    lay("a.txt", "from the command\n");
    say("It is in a.txt.");
    expect(words()).toEqual(["a.txt · named in an answer"]);
  });

  it("says no numbers when somebody else has written to the file since", () => {
    lay("src/cart.js", numbered(1, 9));
    write("src/cart.js", numbered(1, 9).replace("line 7\n", "line seven\n"));
    writeFileSync(at("src/cart.js"), `mine\n${readFileSync(at("src/cart.js"), "utf8")}`);
    expect(words()).toEqual(["src/cart.js · changed, +1 −1"]);
    expect(rows("src/cart.js")).toEqual(["-line 7", "+line seven"]);
  });

  it("does not call a file read that a command may have written", () => {
    step({ name: "shell", detail: "python make.py", output: "", summary: "exit 0" });
    writeFileSync(at("chart.csv"), "1\n");
    step({ name: "file_read", detail: "chart.csv", output: "1", summary: "1 line" });
    say("The numbers are in chart.csv.");
    expect(words()).toEqual(["chart.csv · named in an answer"]);
  });

  it("does not know what the steps of a chat did that was opened again", () => {
    lay("src/cart.js", "a\n");
    step({ name: "file_read", detail: "src/cart.js", output: "a", summary: "1 line" });
    say("I changed `src/cart.js`.");
    tally.files.isWhole = false;
    expect(words()).toEqual(["src/cart.js · named in an answer"]);
  });

  it("takes the one with the same name in another folder for another file", () => {
    lay("cart.js", "a\n");
    lay("src/cart.js", "b\n");
    step({ name: "file_read", detail: "cart.js", output: "a", summary: "1 line" });
    say("Look at src/cart.js and at cart.js.");
    expect(new Set(words())).toEqual(
      new Set(["src/cart.js · named in an answer", "cart.js · only read"]),
    );
  });

  it("follows a file that moves, and one that is named in two ways", () => {
    lay("a.js", numbered(1, 3));
    write("a.js", numbered(1, 4));
    renameSync(at("a.js"), at("b.js"));
    step({
      name: "file_move",
      detail: "a.js to b.js",
      raw: JSON.stringify({ from: "a.js", to: "b.js" }),
      output: "",
    });
    writeFileSync(at("b.js"), numbered(1, 5));
    step({
      name: "file_edit",
      detail: at("b.js"),
      output: unifiedDiff(at("b.js"), numbered(1, 4), numbered(1, 5)),
    });
    const all = words();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatch(/b\.js · (?:moved and )?changed, \+2 −0$/u);
  });

  it("keeps a file of JSON as it is written", () => {
    lay("package.json", '{"name": "shop",\n     "private": true}\n');
    write("package.json", '{"name": "shop",\n     "version": "1",\n     "private": true}\n');
    expect(rows("package.json")).toEqual(['2 +     "version": "1",']);
  });

  it("forgets the files with the chat", () => {
    write("a.js", "x\n");
    tally.clear();
    expect(words()).toEqual([]);
  });

  it("is quick for a chat that changed 3,000 files and one that changed one file 3,000 times", () => {
    for (let n = 0; n < 3_000; n += 1) write(`f${n}.txt`, `${n}\n`);
    for (let n = 0; n < 3_000; n += 1) write("same.txt", `${n}\n`);
    const start = performance.now();
    const found = chatFiles(messages, tally.files, tally.steps.output, {
      folders: () => [shop],
      env: {},
    });
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(found.files).toHaveLength(100);
    expect(found.isCut).toBe(true);
    expect(found.files[0]).toMatchObject({ name: "same.txt", word: "new" });
  }, 30_000); // it keeps 6,000 changes first
});

describe("the numbers of changed lines", () => {
  it("are said only when a place says them", () => {
    const text =
      "--- a/x\n+++ b/x\n context\n-old\n+new\n@@ -11,1 +12,1 @@\n-old\n+new\n@@ … @@\n+new";
    expect(annotateDiffLines(text.split("\n")).map(({ oldNo, newNo }) => [oldNo, newNo])).toEqual([
      [undefined, undefined],
      [undefined, undefined],
      [undefined, undefined],
      [undefined, undefined],
      [undefined, undefined],
      [undefined, undefined],
      [11, undefined],
      [undefined, 12],
      [undefined, undefined],
      [undefined, undefined],
    ]);
  });
});
