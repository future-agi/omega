import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { LocalSandbox } from "./sandbox.js";
import { fieldGlobSegments, matchGlobSegment } from "./shell-line-glob.js";

const read = (text: string) => fieldGlobSegments([{ kind: "lit", text, glob: true }]);
const matches = (pattern: string, name: string): boolean =>
  matchGlobSegment(read(pattern)!.segments[0]!, name, true, false);

describe("a bracket expression in a word", () => {
  it.each([
    ["k[e]ys", "keys", true],
    ["k[!e]ys", "keys", false],
    ["k[^a]ys", "keys", true],
    ["k[a-f]ys", "keys", true],
    ["k[f-z]ys", "keys", false],
    ["k[]e]ys", "keys", true],
    ["k[]e]ys", "k]ys", true],
    ["k[!]]ys", "keys", true],
    ["k[e-]ys", "k-ys", true],
    ["k[[]ys", "k[ys", true],
    ["k[[:alpha:]]ys", "keys", true],
    ["k[[:digit:]]ys", "keys", false],
    ["k[[:digit:]e]ys", "keys", true],
    ["[[k]eys", "keys", true],
  ])("%s and %s: %s", (pattern, name, expected) => {
    expect(matches(pattern, name)).toBe(expected);
  });

  it("may match anything with a class whose name is not known, however long the name is", () => {
    for (const name of [
      "any",
      "letters",
      "constructor",
      "averylongnameofaclass",
      "ALPHA",
      "a-b",
      "",
    ])
      for (const pattern of [
        `k[[:${name}:]e]ys`,
        `k[![:${name}:]]ys`,
        `k[^x[:${name}:]]ys`,
        `k[a-[:${name}:]]ys`,
      ])
        expect(matches(pattern, "keys"), pattern).toBe(true);
  });

  it.each([
    "k[[=e=]]ys",
    "k[[.e.]]ys",
    "k[[.a.]-[.z.]]ys",
    "k[a-[.z.]]ys",
    "k[![=a=]]ys",
    "k[]-[.z.]e]ys",
    "k[![:cntrl:]]ys",
  ])("may match a name where shells read it in different ways: %s", (pattern) => {
    expect(matches(pattern, "keys")).toBe(true);
    expect(matches(pattern, "notes")).toBe(false);
  });

  it("reads a number that is not known as any, or no, character", () => {
    const around = (before: string, after: string): boolean => {
      const lit = (text: string) => ({ kind: "lit", text, glob: true }) as const;
      const found = fieldGlobSegments([lit(before), { kind: "digits" }, lit(after)]);
      return matchGlobSegment(found!.segments[0]!, "keys", true, false);
    };
    expect(around("k[", "[:alpha:]]ys")).toBe(true);
    expect(around("k[!", "]a]ys")).toBe(true);
    expect(around("k[", "e]ys")).toBe(true);
    expect(around("k[]-", "e]ys")).toBe(true);
    expect(around("n[", "][a]ys")).toBe(false);
    expect(around("k[", "eys")).toBe(false);
  });

  it("may have a letter outside ASCII in a class or a range", () => {
    for (const part of ["[[:alpha:]]", "[[:lower:]]", "[![:cntrl:]]", "[a-z]", "[!a-z]"])
      expect(matches(`k${part}y`, "k\u00e9y")).toBe(true);
    expect(matches("k[ab]y", "k\u00e9y")).toBe(false);
    expect(matches("k[!ab]y", "k\u00e9y")).toBe(true);
  });

  it("is a plain word where it does not end before a slash", () => {
    expect(read("k[eys")).toBeUndefined();
    expect(read("k[e/y]s")).toBeUndefined();
  });

  it.each(["[", "[:", "[[:alpha:]", "[[=a=]", "[!", "[a-", "[]"])(
    "looks at each part of a word a few times, however often %s stands in it",
    (part) => {
      const { push, slice } = Array.prototype;
      let handled = 0;
      Array.prototype.push = function (...items: unknown[]) {
        handled += items.length;
        return push.apply(this, items);
      };
      Array.prototype.slice = function (...range) {
        const part = slice.apply(this, range);
        handled += part.length;
        return part;
      };
      const size = 4_000;
      try {
        read(`${part.repeat(size / part.length)}*`);
      } finally {
        Object.assign(Array.prototype, { push, slice });
      }
      expect(handled).toBeGreaterThan(size / 2);
      expect(handled).toBeLessThan(size * 4);
    },
  );
});

describe("a protected file named by a bracket expression", () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-line-glob-"));
    writeFileSync(path.join(root, "keys"), "value\n");
    writeFileSync(path.join(root, "notes"), "text\n");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const refusal = async (line: string): Promise<string | undefined> => {
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      antiLeak: { forbiddenPaths: ["keys"] },
    });
    return (await sandbox.inspectCommand({ command: "bash", args: ["-c", line] })).refusal;
  };

  it.each([
    "cat k[e]ys",
    "cat k[[:alpha:]]ys",
    "cat k[[:letter:]e]ys",
    "cat k[[:letters:]e]ys",
    "cat k[[:lettersandmore:]e]ys",
    "cat k[[:lettersandmore:]e]*",
    "cat k[[:lettersandmore:][:digit:]e]ys",
    "cat k[![:letters:]]ys",
    "cat k[[=e=]]ys",
    "cat k[$?[:alpha:]]ys",
  ])("is refused: %s", async (line) => {
    expect(await refusal(line)).toContain("protected path: keys");
  });

  it.each([
    "cat k[[=e=]]ys",
    "cat ./k[![.e.]]ys",
    "source k[[:letters:]e]ys",
    "for file in k[[=e=]]ys; do cat $file; done",
  ])("is refused with another way to write it: %s", async (line) => {
    expect(await refusal(line)).toMatch(/protected path: keys\. .*`\[abc\]`.*in a script too\.$/u);
  });

  it("names no other way where the pattern is read alike by every shell", async () => {
    expect(await refusal("cat k[e]ys")).toMatch(/protected path: keys$/u);
  });

  it("does not stand in the way of another file", async () => {
    expect(await refusal("cat n[o]tes")).toBeUndefined();
    expect(await refusal("[ -f notes ] && cat notes")).toBeUndefined();
  });
});
