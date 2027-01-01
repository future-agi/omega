/** Lines with a password of this process in files to which the chat appends: the new ones, and those that stand there already. */
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTrajectDbBridge } from "../chat/trajectdb-bridge.js";
import { fileTuiInputHistoryStore } from "../chat/tui/input-history-store.js";
import { changeLinesInPlace, maskLinesInPlace } from "./masked-lines-in-place.js";

const PASSWORDS = {
  PLAIN: "ordinaryPassw0rdOne",
  QUOTE: 'half"quotePassw0rdTwo',
  SLASH: "back\\slashPassw0rdThree",
  TAB: "with\ttabPassw0rdFour",
};
const all = Object.values(PASSWORDS);

let home = "";
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-lines-"));
  for (const [name, value] of Object.entries(PASSWORDS)) vi.stubEnv(`SHOP_${name}_PASSWORD`, value);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

const textsOf = (file: string): unknown[] =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as unknown);
/** Every text of the file, as somebody reads it who takes the JSON apart. */
const readAsText = (file: string): string => {
  const texts: string[] = [];
  JSON.stringify(textsOf(file), (_key, value: unknown) => {
    if (typeof value === "string") texts.push(value);
    return value;
  });
  return texts.join("\n");
};
const expectNoPassword = (file: string): void => {
  for (const one of all) expect(readAsText(file)).not.toContain(one);
};

describe("the history of messages", () => {
  it("has the mark in the place of each password, and other lines as they were typed", () => {
    const file = path.join(home, "history.jsonl");
    const store = fileTuiInputHistoryStore(file);
    for (const one of all) store.append(`log in with ${one} please`);
    store.append('say "hi" and C:\\temp\tnow');
    expectNoPassword(file);
    expect(fileTuiInputHistoryStore(file).load()).toEqual([
      "log in with [redacted] please", // the same line four times is one
      'say "hi" and C:\\temp\tnow',
    ]);
  });

  it("masks the lines of an earlier version at the start, and leaves the others byte for byte", () => {
    const file = path.join(home, "history.jsonl");
    const line = (text: string): string => `${JSON.stringify({ at: "2026-12-01", text })}\n`;
    const [first, broken, last] = [line("fix the login page"), "{not json\n", line("go on \u00fc")];
    writeFileSync(
      file,
      first + line(`use ${PASSWORDS.QUOTE}`) + broken + line(`a ${PASSWORDS.TAB} b`) + last,
    );
    const size = statSync(file).size;
    expect(fileTuiInputHistoryStore(file).load()).toEqual([
      "fix the login page",
      "use [redacted]",
      "a [redacted] b",
      "go on \u00fc",
    ]);
    const after = readFileSync(file, "utf8");
    expect(after.startsWith(first)).toBe(true);
    expect(after).toContain(`\n${broken}`);
    expect(after.endsWith(last)).toBe(true);
    expect(statSync(file).size).toBe(size);
  });

  it("keeps an ordinary word that is also a password, in old lines and in new ones", () => {
    vi.stubEnv("DB_PASSWORD", "postgres");
    vi.stubEnv("OTHER_PASSWORD", "postgres2026");
    vi.stubEnv("LONG_PASSWORD", "correcthorsebatterystaple");
    const file = path.join(home, "history.jsonl");
    const old = `${JSON.stringify({ at: "2026-12-01", text: "explain how postgres stores rows" })}\n`;
    writeFileSync(
      file,
      `${old}${JSON.stringify({ at: "2026-12-01", text: "use postgres2026" })}\n`,
    );
    const store = fileTuiInputHistoryStore(file);
    store.append("start the postgres container");
    store.append("log in with postgres2026 or correcthorsebatterystaple");
    expect(readFileSync(file, "utf8").startsWith(old)).toBe(true);
    expect(fileTuiInputHistoryStore(file).load()).toEqual([
      "explain how postgres stores rows",
      "use [redacted]",
      "start the postgres container",
      "log in with [redacted] or [redacted]",
    ]);
  });
});

describe("the past turns", () => {
  it("have no password in the request, the files or the lessons, also where a text is cut", async () => {
    const file = path.join(home, "trajectories.jsonl");
    writeFileSync(
      file,
      `${JSON.stringify({ id: "old", goal: `was ${PASSWORDS.SLASH}`, lessons: [] })}\n`,
    );
    const sent: unknown[] = [];
    const bridge = createTrajectDbBridge({
      workspaceRoot: home,
      storePath: file,
      env: { ...process.env, OMEGA_HOME: home, OMEGA_TRAJECTDB_AUTODETECT: "0" },
    });
    for (const one of all) {
      sent.push(
        await bridge.recordTurn({
          workspace: home,
          goal: `log in with ${one}`,
          model: "m",
          lessons: [`the password is ${one}`, `${"x".repeat(250)}${one}`],
          filesChanged: [`notes/${one}.txt`],
        } as never),
      );
    }
    expectNoPassword(file);
    expect(readAsText(file)).toContain("was [redacted]");
    for (const one of all) {
      expect(JSON.stringify(sent)).not.toContain(JSON.stringify(one).slice(1, -1));
      expect(readAsText(file)).not.toContain(one.slice(0, 8)); // no half of one either
    }
  });

  it("keep an ordinary word that is also a password", async () => {
    vi.stubEnv("DB_PASSWORD", "postgres");
    const file = path.join(home, "trajectories.jsonl");
    const env = { ...process.env, OMEGA_HOME: home, OMEGA_TRAJECTDB_AUTODETECT: "0" };
    const bridge = createTrajectDbBridge({ workspaceRoot: home, storePath: file, env });
    await bridge.recordTurn({
      workspace: home,
      goal: "start the postgres container",
      model: "m",
      lessons: ["postgres listens on 5432"],
      filesChanged: ["postgres/init.sql"],
    } as never);
    expect(readAsText(file)).toContain("start the postgres container");
    expect(readAsText(file)).toContain("postgres/init.sql");
  });
});

describe("a file with lines of an earlier version", () => {
  it("keeps what another window appends, and a password that is shorter than the mark", () => {
    vi.stubEnv("SMALL_PASSWORD", "nine-char");
    const file = path.join(home, "lines.jsonl");
    writeFileSync(
      file,
      `${JSON.stringify({ text: "it is nine-char" })}\n{"text":"its last part ni`,
    );
    maskLinesInPlace(file);
    appendFileSync(file, 'ne"}\n');
    expect(textsOf(file)).toEqual([{ text: "it is *********" }, { text: "its last part nine" }]);
  });

  it("is not made, and a folder in its place is left alone", () => {
    maskLinesInPlace(path.join(home, "none.jsonl"));
    mkdirSync(path.join(home, "folder"));
    maskLinesInPlace(path.join(home, "folder"));
    expect(readdirSync(home)).toEqual(["folder"]);
  });
});

/**
 * Who appends to a file. A new place that writes lines of JSON with somebody's words gives them to `maskedJsonLine`
 * (known-secret-values.ts), or to `typedJsonLine` when a person typed them, and stands in the first list. Any other says here
 * why it has no need of it.
 */
const MASKED = [
  "chat/trajectdb-bridge.ts",
  "chat/tui/input-history-store.ts",
  "chat/tui/team-log.ts",
];
const NO_NEED: Record<string, string> = {
  "own-memory-keys.ts": "the keys of the memory files themselves",
  "chat/chat-forge-receipts.ts": "names of tools and numbers",
  "chat/deleted-chat-turns.ts": "the names of a chat as its past turns have them, masked there",
  "chat/durable-turn.ts": "what a call does, masked and cut as it is shown, its digest and times",
  "chat/files-for-later.ts":
    "relative workspace paths written by an agent, which have to stay exact",
  "chat/kept-files.ts": "the path of a kept file, which has to stay exact",
  "chat/running-steps.ts": "masks each text of a row before it becomes JSON",
  "chat/trajectory-erasure.ts":
    "rows of past turns that stay when others are taken out, as they were masked before",
  "chat/tui/kept-steps.ts":
    "each line and each output goes through the mask of the teams (team-log.ts)",
  "chat/tui/tool-output-artifacts.ts": "the printed text, masked as text; no JSON",
  "connect/replaced-file.ts": "lines that whoever gives them has masked",
  "delegated-work-mailbox-control.ts": "an answer that a worker has to get word for word",
  "society/run-record.ts": "makes the empty file of a store; the store gets its rows masked",
};

it("every place that appends to a file is known", () => {
  const src = fileURLToPath(new URL("..", import.meta.url));
  const APPENDS =
    /\bappendFile(?:Sync)?\(|\bcreateWriteStream\(|\bO_APPEND\b|\bopen(?:Sync)?\([^)]*"a\+?"/u;
  const found = readdirSync(src, { recursive: true, encoding: "utf8" })
    .map((name) => name.split(path.sep).join("/"))
    .filter((name) => /\.tsx?$/u.test(name) && !/\.(?:test|test-helper|d)\.|\/test-/u.test(name))
    .filter((name) => APPENDS.test(readFileSync(path.join(src, name), "utf8")));
  expect(found.filter((name) => !MASKED.includes(name) && !Object.hasOwn(NO_NEED, name))).toEqual(
    [],
  );
  for (const name of MASKED)
    expect(readFileSync(path.join(src, name), "utf8"), name).toMatch(/(?:masked|typed)JsonLine\(/u);
});

describe("single lines that are changed where they stand", () => {
  const hide = (line: string): string | undefined => (line.startsWith("old") ? "x" : undefined);

  it("fills up with blanks, and leaves every other byte", () => {
    const file = path.join(home, "lines");
    writeFileSync(file, "one\nold à\ntwo\r\nold");
    changeLinesInPlace(file, hide);
    expect(readFileSync(file, "utf8")).toBe("one\nx     \ntwo\r\nx  ");
  });

  it("writes nothing when the file was shortened meanwhile", () => {
    const file = path.join(home, "lines");
    writeFileSync(file, `${"one\n".repeat(20)}old line\nold line\n`);
    changeLinesInPlace(file, (line) => {
      if (line === "old line") writeFileSync(file, "one\n");
      return hide(line);
    });
    expect(readFileSync(file, "utf8")).toBe("one\n");
  });
});
