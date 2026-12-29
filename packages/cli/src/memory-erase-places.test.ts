// The files that an erase of past turns looks into, and how it replaces one: see chat/trajectory-erasure.ts. Temp folders only.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { damagedLineWords, lineNumbers, saidIn } from "./chat/damaged-lines.js";
import { eraseTurnRows, replaceOpenFile } from "./chat/trajectory-erasure.js";

let root = "",
  file = "";
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-erase-places-")));
  file = path.join(root, "trajectories.jsonl");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const row = (id: string, userId: string): string =>
  JSON.stringify({ id, userId, sessionId: "s1", workspace: "/shop", goal: `words of ${id}` });
const erase = (files: readonly string[] = [file]) =>
  eraseTurnRows(files, {
    goes: (one) => one["userId"] === "dana",
    mayGo: (said) => said("userId", new Set(["dana"])) === true,
  });
const lines = (name = file): string[] => readFileSync(name, "utf8").trim().split("\n");
const LEFT = "0a1b2c3d-0000-4000-8000-000000000001.old";

describe("an erase of rows from a file of past turns", () => {
  it("takes them out, gives their ids and words, and removes a file that has nothing else", () => {
    writeFileSync(file, `${row("1", "dana")}\n${row("2", "lee")}\n${row("3", "dana")}\n`);
    expect(erase()).toEqual({
      ...{ ids: ["1", "3"], goals: ["words of 1", "words of 3"], erased: 2, failed: [] },
      taken: ["1", "3"].map((id) => ({ id, file, line: row(id, "dana") })),
    });
    expect(lines()).toEqual([row("2", "lee")]);
    writeFileSync(file, `${row("1", "dana")}\n`);
    expect(erase().erased).toBe(1);
    expect(readdirSync(root)).toEqual([]);
  });

  it("does not touch a file without such a row, and a missing one is none", () => {
    writeFileSync(file, row("2", "lee")); // no end of line
    expect(erase([file, path.join(root, "none", "x.jsonl")])).toMatchObject({
      erased: 0,
      failed: [],
    });
    expect(readFileSync(file, "utf8")).toBe(row("2", "lee"));
  });

  it("reads half a line at the end as damaged, keeps it, and says that it can be one of those", () => {
    writeFileSync(file, `${row("1", "dana")}\n${row("3", "dana").slice(0, 40)}`);
    expect(erase().erased).toBe(1);
    expect(lines()).toEqual([row("3", "dana").slice(0, 40)]);
  });

  it("looks into what a stopped replacement left, and counts a row there once", () => {
    const aside = `${file}.${LEFT}`;
    writeFileSync(file, `${row("1", "dana")}\n${row("2", "lee")}\n`);
    writeFileSync(aside, `${row("1", "dana")}\n${row("2", "lee")}\n${row("4", "lee")}\n`);
    writeFileSync(`${aside}.new`, `${row("2", "lee")}\n${row("5", "dana")}\n`);
    expect(erase().erased).toBe(2);
    expect(lines(aside)).toEqual([row("2", "lee"), row("4", "lee")]); // one of them is nowhere else
    expect(existsSync(`${aside}.new`)).toBe(false); // the file has all of it
  });

  it.skipIf(process.platform === "win32")("follows a link, and does not read a device", () => {
    const real = path.join(root, "real.jsonl");
    writeFileSync(real, `${row("1", "dana")}\n${row("2", "lee")}\n`);
    symlinkSync(real, file);
    symlinkSync("/dev/zero", path.join(root, "zero.jsonl"));
    const { erased, failed } = erase([file, path.join(root, "zero.jsonl")]);
    expect([erased, failed]).toEqual([1, [{ file: "/dev/zero", code: "not a file" }]]);
    expect([lines(real), lines()]).toEqual([[row("2", "lee")], [row("2", "lee")]]);
  });

  it("names a file that it cannot read, and goes on with the others", () => {
    mkdirSync(file);
    const other = path.join(root, "other.jsonl");
    writeFileSync(other, `${row("1", "dana")}\n`);
    expect(erase([file, other])).toMatchObject({
      ...{ erased: 1, failed: [{ file, code: "not a file" }] },
    });
  });
});

describe("a file that is replaced while it is open", () => {
  it.each(["linux", "win32"] as const)(
    "has the new text, and nothing is left beside it (%s)",
    (platform) => {
      writeFileSync(file, "old\n");
      replaceOpenFile(file, "new\n", platform);
      expect([readFileSync(file, "utf8"), readdirSync(root)]).toEqual([
        "new\n",
        ["trajectories.jsonl"],
      ]);
      appendFileSync(file, "more\n");
      expect(lines()).toEqual(["new", "more"]);
    },
  );
});

describe("a damaged line", () => {
  it("says what can still be read whole in it", () => {
    const said = saidIn('{"userId":"da\\"na","sessionId":"s1","goal":"cut');
    expect(said("userId", new Set(['da"na']))).toBe(true);
    expect(said("sessionId", new Set(["s2"]))).toBe(false);
    expect(said("goal", new Set(["cut"]))).toBeUndefined();
  });

  it("is named by its number, with what the person can do", () => {
    expect([lineNumbers([7]), lineNumbers([3, 7]), lineNumbers([1, 2, 3, 4, 5, 6, 9])]).toEqual([
      "line 7",
      "lines 3 and 7",
      "lines 1, 2, 3, 4, 5 and 2 more",
    ]);
    expect(
      damagedLineWords({ file: "f", lines: [1, 4, 5], mayBeErased: [4] }, (name) => name),
    ).toEqual([
      "line 4 of f, which is damaged and still names what was erased",
      "lines 1 and 5 of f, which are damaged: nobody can tell whose they are",
    ]);
  });
});
