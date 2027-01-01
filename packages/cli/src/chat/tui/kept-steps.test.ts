/** The steps of a chat are there again when it is opened another day: how many are read, what is masked, what goes with the chat. */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { unifiedDiff } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STEPS_FILE_NAME } from "../turn-work.js";
import { registerHeldSecretValues } from "../../connect/known-secret-values.js";
import { chatFiles } from "./file-changes.js";
import { createKeptSteps } from "./kept-steps.js";
import { createRunTally, type RunTally } from "./run-status.js";
import type { StepRow } from "./step-source.js";
import { maskedTexts, type TeamLogPlace } from "./team-log.js";
import { savedToolOutputFiles, toolOutputSessionDirectory } from "./tool-output-artifacts.js";
import type { TuiMessage, TuiTool } from "./types.js";

/** Stands for a key; put together here, so that no search for keys takes it for one. */
const WORD = ["hunter", "hunter"].join("22");
let root: string;
const folderOf = (name: string): string =>
  toolOutputSessionDirectory(path.join(root, "tool-output"), name);
let chat: string;
let mask: (line: string) => string | undefined;
let wipe: (() => void) | undefined;
let tallies: RunTally[] = [];
const place: TeamLogPlace = {
  directory: () => folderOf(chat),
  mask: (line) => mask(line),
  onDeleted: (given) => {
    wipe = given;
  },
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-kept-steps-")));
  chat = "chat-one";
  mask = (line) => line;
  wipe = undefined;
});
afterEach(() => {
  for (const tally of tallies.splice(0)) tally.dispose();
  tallies = [];
  chmodSync(root, 0o700);
  rmSync(root, { recursive: true, force: true });
});

let calls = 0;
/** A window on the chat. Its messages stand in `said`, as the saved chat has them. */
function open(isKept = true) {
  const tally = createRunTally({ place: () => (isKept ? place : undefined) });
  tallies.push(tally);
  const step = (tool: Partial<TuiTool> & { name: string }): void => {
    const id = `call-${(calls += 1)}`;
    tally.step({ detail: "", ...tool, id, state: "running" });
    tally.step({ detail: "", state: "ok", elapsedMs: 5, ...tool, id });
  };
  const said: TuiMessage[] = [];
  return {
    tally,
    said,
    step,
    run: (command: string, output = "ok"): void =>
      step({ name: "shell", detail: command, output, summary: "exit 0" }),
    ask: (text: string): void => {
      said.push({ id: `resumed-${said.length}`, role: "user", text });
      tally.asked(text);
      tally.status({ busy: true, statusLabel: "thinking" });
    },
    answer: (text: string): readonly TuiMessage[] => {
      said.push({ id: `resumed-${said.length}`, role: "assistant", text });
      const rows = tally.message({ id: `a-final-${said.length}`, role: "assistant", text });
      tally.status({ busy: false, statusLabel: "ready" });
      return rows;
    },
    close: (): void => tally.dispose(),
  };
}
const steps = (tally: RunTally): readonly StepRow[] =>
  tally.steps.page(0, Number.MAX_SAFE_INTEGER, false).filter((row) => row.n !== undefined);
const texts = (rows: readonly TuiMessage[]): readonly string[] =>
  rows.map(({ role, text }) => `${role}: ${text}`);
const files = (name = chat): readonly string[] => {
  const folder = folderOf(name);
  return existsSync(folder) ? readdirSync(folder).sort() : [];
};

describe("a chat that is opened again", () => {
  it("has its steps, their outputs and the rows above the answers", () => {
    const first = open();
    first.ask("repair the cart");
    first.run("ls src", "cart.ts\nbasket.ts");
    first.step({
      name: "shell",
      detail: "npm test",
      output: "1 failed",
      state: "failed",
      summary: "exit 1",
    });
    first.run("npm test", "Tests  3 passed (3)");
    const live = first.answer("It works again.");
    first.ask("thanks");
    first.answer("You are welcome.");
    first.close();

    const again = open();
    const rows = again.tally.reopened(first.said);
    const closing = live.find(({ id }) => id.startsWith("run-closed-"))!.text;
    expect(closing).toMatch(/^✓/u);
    expect(texts(rows)).toEqual([
      "user: repair the cart",
      `system: ${closing}`,
      "assistant: It works again.",
      "user: thanks",
      "assistant: You are welcome.",
    ]);
    expect(steps(again.tally).map(({ n, word, what, state }) => [n, word, what, state])).toEqual([
      [1, "ran", "ls src", "ok"],
      [2, "ran", "npm test", "failed"],
      [3, "ran", "npm test", "ok"],
    ]);
    expect([
      again.tally.steps.total(),
      again.tally.steps.failed(),
      again.tally.steps.lost(),
    ]).toEqual([3, 1, 0]);
    expect(again.tally.steps.output(steps(again.tally)[0]!)).toBe("cart.ts\nbasket.ts");
    // The work goes on with the next number, and a third window has all of it.
    again.ask("once more");
    again.run("npm run build");
    again.answer("Built.");
    again.close();
    const third = open();
    third.tally.reopened([...first.said, ...again.said]);
    expect(steps(third.tally).map(({ n }) => n)).toEqual([1, 2, 3, 4]);
    expect(third.tally.steps.isOlder?.()).toBe(false);
  });

  it("knows what was done with its files, with the lines", () => {
    const shop = path.join(root, "shop");
    mkdirSync(shop);
    const before = "one\ntwo\nthree\n";
    const now = "one\n2\nthree\n";
    writeFileSync(path.join(shop, "a.txt"), now);
    const first = open();
    first.ask("change it");
    first.step({ name: "file_edit", detail: "a.txt", output: unifiedDiff("a.txt", before, now) });
    first.answer("Done.");
    first.close();
    const again = open();
    const rows = again.tally.reopened(first.said);
    const [file] = chatFiles(rows, again.tally.files, again.tally.steps.output, {
      folders: () => [shop],
      env: {},
    }).files;
    expect(file).toMatchObject({ name: "a.txt", word: "changed, +1 −1" });
    expect(file!.lines!()).toMatchObject({ hasNumbers: true });
  });

  it("puts each row above its own answer, also when the same words were said twice", () => {
    const first = open();
    for (const file of ["a.ts", "b.ts"]) {
      first.ask("run it");
      first.run(`node ${file}`);
      first.answer("Done.");
    }
    first.close();
    const again = open();
    expect(again.tally.reopened(first.said).map(({ id }) => id.replace(/-\d+$/u, ""))).toEqual([
      "resumed",
      "run-closed",
      "resumed",
      "resumed",
      "run-closed",
      "resumed",
    ]);
    // Only the second one is still in the chat.
    const cut = open();
    expect(texts(cut.tally.reopened(first.said.slice(2)))).toHaveLength(3);
  });

  it("tells messages apart whose answers have the same words, and leaves out the one that was taken back", () => {
    const first = open();
    first.ask("make alpha");
    first.run("echo alpha");
    first.answer("Done.");
    first.ask("thanks");
    first.answer("Done.");
    first.ask("make alpha");
    first.answer("Done.");
    first.ask("make beta");
    first.run("echo beta");
    first.answer("Done.");
    first.ask("good");
    first.answer("Done.");
    first.close();
    const above = (rows: readonly TuiMessage[]): readonly string[] =>
      rows.flatMap((row, at) =>
        row.id.startsWith("run-closed-") ? [`${rows[at - 1]!.text}: ${row.text}`] : [],
      );
    const again = open();
    const both = [/^make alpha: ✓.*echo alpha/u, /^make beta: ✓.*echo beta/u];
    const seen = above(again.tally.reopened(first.said));
    expect(seen).toHaveLength(2);
    for (const [at, one] of both.entries()) expect(seen[at]).toMatch(one);
    expect(
      again.tally.reopened(first.said).findIndex(({ id }) => id.startsWith("run-closed-")),
    ).toBe(1);
    // Back to before beta, and the same words once more, without a step.
    chat = "chat-back";
    again.tally.clear(true);
    const cut = first.said.slice(0, 6);
    expect(above(again.tally.reopened(cut))).toHaveLength(1);
    again.said.push(...cut);
    again.ask("make beta");
    again.answer("Done.");
    again.close();
    const third = open();
    expect(above(third.tally.reopened(again.said))).toHaveLength(1);
  });

  it("finds the message of another window, which counts for itself", () => {
    const [one, two] = [open(), open()];
    one.ask("make alpha");
    one.run("echo alpha");
    one.answer("Done.");
    two.ask("make beta");
    two.run("echo beta");
    two.answer("Done.");
    one.close();
    two.close();
    const rows = open().tally.reopened([...one.said, ...two.said]);
    expect(rows.map(({ id }) => id.replace(/-\d+$/u, ""))).toEqual([
      "resumed",
      "run-closed",
      "resumed",
      "resumed",
      "run-closed",
      "resumed",
    ]);
    expect(rows[4]!.text).toContain("echo beta");
  });

  it("says that a server was stopped after the answer", () => {
    const first = open();
    first.ask("start it");
    first.run("npm start");
    first.answer("The server is running.");
    first.tally.stays("✓ stopped npm start");
    first.close();
    const rows = open().tally.reopened(first.said);
    expect(rows.at(-1)).toMatchObject({ role: "system", text: "✓ stopped npm start" });
  });

  it("of an older version says that no steps are kept, and counts from there", () => {
    const old: TuiMessage[] = [
      { id: "resumed-0", role: "user", text: "hello" },
      { id: "resumed-1", role: "assistant", text: "Hello." },
    ];
    const again = open();
    expect(again.tally.reopened(old)).toEqual(old);
    expect(again.tally.steps.isOlder?.()).toBe(true);
    again.ask("go");
    again.run("ls");
    again.answer("Done.");
    again.close();
    const third = open();
    third.tally.reopened([...old, ...again.said]);
    expect(third.tally.steps.isOlder?.()).toBe(true);
    expect(steps(third.tally)).toHaveLength(1);
  });

  it("reads as much for 10,000 steps as for 2,000", () => {
    const first = open();
    first.ask("work all night");
    for (let n = 0; n < 10_000; n += 1)
      first.run(`node step-${n}.js`, `output ${n}\nsecond line\nthird line`);
    first.answer("Done.");
    first.close();
    const again = open();
    const start = performance.now();
    again.tally.reopened(first.said);
    const took = performance.now() - start;
    expect(took).toBeLessThan(400);
    expect(again.tally.steps.total()).toBe(10_000);
    const kept = steps(again.tally);
    expect(kept.length).toBeGreaterThanOrEqual(2_000);
    expect(kept.at(-1)).toMatchObject({ n: 10_000, what: "node step-9999.js" });
    expect(again.tally.steps.output(kept.at(-1)!)).toBe("output 9999\nsecond line\nthird line");
    expect(again.tally.steps.lost()).toBe(10_000 - kept.length);
  }, 60_000);
});

describe("which chat a step belongs to", () => {
  it("follows /new, /resume and a copy of the chat", () => {
    const window = open();
    window.ask("one");
    window.run("echo one");
    window.answer("One.");
    // A copy: the screen stays, the chat is another one from here on.
    chat = "chat-copy";
    window.ask("two");
    window.run("echo two");
    window.answer("Two.");
    // `/new`
    window.tally.clear();
    chat = "chat-new";
    window.run("echo three");
    window.tally.clear();
    const commands = (name: string): readonly string[] => {
      chat = name;
      const { tally } = open();
      tally.reopened(window.said);
      return steps(tally).map(({ what }) => what);
    };
    expect(commands("chat-one")).toEqual(["echo one"]);
    expect(commands("chat-copy")).toEqual(["echo one", "echo two"]);
    expect(commands("chat-new")).toEqual(["echo three"]);
    // `/rewind`: the chat goes on in a copy, and the steps did run.
    chat = "chat-one";
    window.tally.clear();
    window.tally.reopened(window.said.slice(0, 2));
    chat = "chat-back";
    window.tally.clear(true);
    const back = window.tally.reopened(window.said.slice(0, 2));
    expect(back.map(({ id }) => id).at(-2)).toMatch(/^run-closed-/u);
    expect(steps(window.tally).map(({ what }) => what)).toEqual(["echo one"]);
    window.tally.clear();
    expect(commands("chat-back")).toEqual(["echo one"]);
    // `/resume`: what was typed for the other chat does not come along.
    chat = "chat-one";
    window.tally.clear();
    window.tally.reopened(window.said.slice(0, 2));
    window.run("echo four");
    window.tally.clear();
    expect(commands("chat-one")).toEqual(["echo one", "echo four"]);
    // What the first chat did after the copy was made is not a step of the copy.
    expect(commands("chat-copy")).toEqual(["echo one", "echo two"]);
  });

  it("does not come back when the chat is deleted, here or in another window", () => {
    const window = open();
    window.ask("one");
    window.run("echo one");
    window.answer("One.");
    window.tally.steps.total();
    window.close();
    const other = open();
    other.tally.reopened(window.said);
    other.run("echo two");
    other.tally.dispose();
    wipe!();
    rmSync(folderOf(chat), { recursive: true, force: true });
    other.run("echo three");
    other.tally.dispose();
    const again = open();
    again.tally.reopened(window.said);
    expect(steps(again.tally).map(({ what }) => what)).not.toContain("echo one");
    expect(steps(again.tally).map(({ what }) => what)).not.toContain("echo two");
  });

  it("stands with the files that every way of deleting takes", () => {
    const window = open();
    window.ask("one");
    window.run("echo one", "one");
    window.answer("One.");
    window.close();
    expect(files()).toHaveLength(2);
    // `omega memory erase`, `/delete confirm` and the list that a dry run shows take what is in the folder of the chat.
    const all = savedToolOutputFiles(path.join(root, "tool-output"), chat, {});
    expect(all.map((file) => path.basename(file)).sort()).toEqual(files());
    // An older version looks for its own names only: they are not among these.
    for (const name of files()) {
      expect(name).not.toMatch(STEPS_FILE_NAME);
      expect(name).not.toMatch(/^team-/u);
    }
  });
});

describe("what is written", () => {
  it("nothing for a chat that is not kept, and nothing before the first step", () => {
    const loose = open(false);
    loose.ask("one");
    loose.run("echo one");
    loose.answer("One.");
    loose.close();
    expect(loose.tally.reopened(loose.said)).toEqual(loose.said);
    const talk = open();
    talk.ask("only a question");
    talk.answer("An answer.");
    talk.close();
    expect(readdirSync(root)).toEqual([]);
  });

  it("only what the mask lets through, for the person alone", () => {
    mask = (line) =>
      line.includes("no-keys-known") ? undefined : line.replaceAll(WORD, "[redacted]");
    const window = open();
    window.ask("one");
    window.run(`login --as me --with ${WORD}`, `token ${WORD}\n`);
    window.run("echo no-keys-known", "no-keys-known");
    window.answer("Done.");
    window.close();
    const folder = folderOf(chat);
    expect(files()).toHaveLength(2);
    for (const name of files()) {
      const text = readFileSync(path.join(folder, name), "utf8");
      expect(text).not.toMatch(new RegExp(`${WORD}|no-keys-known`, "u"));
      expect(statSync(path.join(folder, name)).mode & 0o777).toBe(0o600);
    }
    expect(statSync(folder).mode & 0o777).toBe(0o700);
  });

  it.each([
    ["a quote", 'pa"ss-word-of-ann'],
    ["a backslash", "pa\\ss-word-of-ann"],
    ["a tab", "pa\tss-word-of-ann"],
  ])("a password with %s in it, in every text of a step", (_, word) => {
    mask = maskedTexts; // as the program does it
    registerHeldSecretValues([word]);
    const window = open();
    window.ask(`my password is ${word}`);
    window.step({
      name: "shell",
      detail: `login ${word}`,
      output: `${word}\n`,
      summary: `exit 0 · ${word}`,
    });
    window.step({
      name: "shell",
      detail: "login",
      output: `no ${word}`,
      state: "failed",
      summary: "exit 1",
    });
    window.tally.message({
      id: "a-1",
      role: "assistant",
      text: `I use ${word} now.`,
      liveStream: "keep",
    });
    window.answer(`It is ${word}.`);
    window.close();
    const all = files()
      .map((name) => readFileSync(path.join(folderOf(chat), name), "utf8"))
      .join("");
    expect(all).toContain("[redacted]");
    for (const written of [word, JSON.stringify(word).slice(1, -1)])
      expect(all).not.toContain(written);
  });

  it("leaves no piece of a key where a text was cut", () => {
    const key = `${"k9".repeat(60)}-of-ann`;
    registerHeldSecretValues([key]);
    mask = (line) =>
      JSON.stringify(JSON.parse(line), (_key, value: unknown) =>
        typeof value === "string" ? value.replaceAll(key, "[redacted]") : value,
      );
    const window = open();
    window.ask(`${"a".repeat(350)} ${key} and more`);
    window.step({
      name: "shell",
      detail: "x",
      state: "failed",
      summary: "exit 1",
      output: `${"b".repeat(280)}${key}`,
    });
    window.answer("Done.");
    window.close();
    const list = files().find((name) => name.startsWith("list-"))!;
    expect(readFileSync(path.join(folderOf(chat), list), "utf8")).not.toContain("k9k9");
  });

  it("once more with a key that became known before the first writing", () => {
    const key = ["sk", "early", "4f9a8b7c6d5e4f3a2b1c"].join("-");
    let known = false;
    mask = (line) => (known ? line.replaceAll(key, "[redacted]") : line);
    const window = open();
    window.ask("one");
    window.run(`echo ${key}`, key);
    known = true;
    registerHeldSecretValues([key]);
    window.close();
    const all = files()
      .map((name) => readFileSync(path.join(folderOf(chat), name), "utf8"))
      .join("");
    expect(all).not.toContain(key);
  });

  it("once more with a key that became known later", () => {
    const key = ["sk", "later", "4f9a8b7c6d5e4f3a2b1c"].join("-");
    let known = false;
    mask = (line) => (known ? line.replaceAll(key, "[redacted]") : line);
    const window = open();
    window.ask("one");
    window.run(`echo ${key}`, key);
    window.tally.dispose();
    const all = (): string =>
      files()
        .map((name) => readFileSync(path.join(folderOf(chat), name), "utf8"))
        .join("");
    expect(all()).toContain(key);
    known = true;
    registerHeldSecretValues([key]);
    window.run("echo two", "two");
    window.tally.dispose();
    expect(all()).not.toContain(key);
    window.run("echo three", "three");
    window.close();
    const again = open();
    again.tally.reopened([...window.said, { id: "resumed-1", role: "assistant", text: "Done." }]);
    expect(steps(again.tally).map(({ what }) => what)).toEqual([
      "echo [redacted]",
      "echo two",
      "echo three",
    ]);
    expect(steps(again.tally).map((row) => again.tally.steps.output(row))).toEqual([
      undefined,
      undefined,
      "three",
    ]);
    expect(steps(again.tally)[0]!.outputLost).toBe(true);
  });

  it("nothing through a link, and a disk that cannot be written stops no chat", () => {
    mkdirSync(path.join(root, "tool-output"));
    mkdirSync(path.join(root, "elsewhere"));
    symlinkSync(path.join(root, "elsewhere"), folderOf(chat));
    const window = open();
    window.ask("one");
    window.run("echo one");
    window.answer("One.");
    window.close();
    expect(readdirSync(path.join(root, "elsewhere"))).toEqual([]);
    chat = "chat-two";
    chmodSync(path.join(root, "tool-output"), 0o500);
    const full = open();
    full.ask("one");
    full.run("echo one");
    expect(full.answer("One.")).not.toEqual([]);
    full.close();
    expect(steps(full.tally)).toHaveLength(1);
    chmodSync(path.join(root, "tool-output"), 0o700);
  });

  it("not more than a chat may have: the oldest outputs go first, the steps stay", () => {
    const window = open();
    window.ask("a night of builds");
    const long = "x".repeat(63) + "\n";
    for (let n = 0; n < 900; n += 1) window.run(`build ${n}`, `${n}\n${long.repeat(980)}`);
    window.answer("Done.");
    window.close();
    const bytes = files().reduce(
      (sum, name) => sum + statSync(path.join(folderOf(chat), name)).size,
      0,
    );
    expect(bytes).toBeLessThan(42 * 1024 * 1024);
    const again = open();
    again.tally.reopened(window.said);
    const kept = steps(again.tally);
    expect(kept).toHaveLength(900);
    expect(again.tally.steps.output(kept[0]!)).toBeUndefined();
    expect(kept[0]!.outputLost).toBe(true);
    expect(again.tally.steps.output(kept.at(-1)!)).toMatch(/^899\nx/u);
  }, 60_000);

  it("not more than all chats together may have", async () => {
    const fill = (name: string, bytes: number, time: number): void => {
      mkdirSync(folderOf(name), { recursive: true });
      writeFileSync(path.join(folderOf(name), `printed-${time}-0123abcd.txt`), "x".repeat(bytes));
      writeFileSync(path.join(folderOf(name), `list-${time}-0123abcd.jsonl`), "{}\n");
      writeFileSync(path.join(folderOf(name), "of-somebody-else.txt"), "x".repeat(bytes));
    };
    fill("old", 60_000, 1);
    fill("newer", 60_000, 2);
    const kept = createKeptSteps(() => place, undefined, 100_000);
    const row = {
      seq: 1,
      n: 1,
      run: 1,
      at: Date.now(),
      word: "ran",
      what: "ls",
      state: "ok",
    } as const;
    kept.step({ ...row, right: [], tail: [], output: "a" }, 0);
    kept.flush();
    await vi.waitFor(
      () => expect(files("old")).toEqual(["list-1-0123abcd.jsonl", "of-somebody-else.txt"]),
      {
        timeout: 5_000,
      },
    );
    expect(files("newer")).toHaveLength(3);
    expect(files()).toHaveLength(2);
  });

  it("leaves out what makes no sense, and an output that is gone is not kept", () => {
    const window = open();
    window.ask("one");
    window.run("echo one", "one");
    window.answer("One.");
    window.close();
    const folder = folderOf(chat);
    const list = files().find((name) => name.startsWith("list-"))!;
    const whole = readFileSync(path.join(folder, list), "utf8");
    const step = JSON.parse(whole.split("\n").find((line) => line.includes("ran"))!);
    const wrong = [
      "{",
      "null",
      JSON.stringify({ ...step, row: { ...step.row, at: "now" } }),
      JSON.stringify({ ...step, out: undefined, long: "../../../etc/passwd" }),
    ];
    writeFileSync(path.join(folder, list), `${whole}${wrong.join("\n")}\n{"k":"step","ro`);
    rmSync(path.join(folder, files().find((name) => name.startsWith("printed-"))!));
    const again = open();
    again.tally.reopened(window.said);
    const kept = steps(again.tally);
    expect(kept).toHaveLength(2);
    for (const row of kept) {
      expect(again.tally.steps.output(row)).toBeUndefined();
      expect(row.outputPath).toBeUndefined();
      expect(row.outputLost).toBe(true);
    }
  });
});
