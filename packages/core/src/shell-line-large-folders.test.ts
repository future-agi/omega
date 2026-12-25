import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { fieldGlobSegments, matchGlobSegment } from "./shell-line-glob.js";
import { guardShellCommand, type ShellLineVerdict } from "./shell-line-guard.js";

/** Folders that list this many files, without a file on disk. */
const large = vi.hoisted(() => ({ files: 0, listed: 0, start: "" }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof FsPromises>();
  const readdir = async (folder: string, ...options: []): Promise<string[]> => {
    if (path.basename(folder) !== "data") return real.readdir(folder, ...options);
    large.listed += large.files;
    return Array.from({ length: large.files }, (_, k) => `${large.start}${k}.json`);
  };
  return { ...real, readdir };
});

let root: string;
beforeEach(() => {
  large.listed = 0;
  large.start = "";
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-large-")));
  for (const folder of ["data", "keys"]) mkdirSync(path.join(root, folder));
  writeFileSync(path.join(root, "keys", "k"), "1\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function check(line: string): Promise<ShellLineVerdict> {
  const file = path.join(root, "keys", "k");
  return guardShellCommand(["bash", "-c", line], {
    root,
    cwd: root,
    env: { PATH: "/usr/bin:/bin" },
    denylist: ["tool"],
    deniedProgram: (program) => program === "tool",
    protectedPathOf: async (candidate) =>
      candidate === file || (existsSync(candidate) && realpathSync(candidate) === file)
        ? "keys/k"
        : undefined,
    protectedTargets: [{ path: file, matched: "keys/k" }],
  });
}
const details = (verdict: ShellLineVerdict): string[] =>
  verdict.unresolved.map(({ detail }) => detail);
const TOO_LARGE = "a glob too large to expand in advance";

describe("a pattern in a folder with very many files", () => {
  it.each([25_000, 120_000])("is read whole when few of them match: %i files", async (files) => {
    large.files = files;
    for (const line of [
      "ls data/*.txt",
      "cat data/1234*.json",
      "ls data/a* data/b*; wc -l src/a.ts",
    ]) {
      const found = await check(line);
      expect(found.protectedPath).toBeUndefined();
      expect(details(found)).toEqual([]);
    }
    expect(details(await check("name=data/part.$$; echo $name"))).not.toContain(TOO_LARGE);
  });

  it.each([25_000, 120_000])(
    "is asked about, not refused, when all match: %i files",
    async (files) => {
      large.files = files;
      for (const line of [
        "wc -l data/*.json",
        "wc -l data/*",
        "for f in data/*.json; do echo $f; done",
      ]) {
        const found = await check(line);
        expect(found.protectedPath).toBeUndefined();
        expect(details(found).length).toBeGreaterThan(0);
      }
      expect(details(await check("ls data/*.json"))).toEqual([]); // it opens none of them
    },
  );

  it("does not stand in the way of the rest of the line", async () => {
    large.files = 25_000;
    const paths = Array.from({ length: 1_000 }, (_, k) => `src/a${k}.ts`).join(" ");
    expect((await check(`wc -l data/*.json; wc -l ${paths}`)).protectedPath).toBeUndefined();
    expect((await check("wc -l data/*.json; cat keys/k")).protectedPath?.matched).toBe("keys/k");
    expect((await check("wc -l data/*.json; cat ke*/k")).protectedPath?.matched).toBe("keys/k");
    expect((await check("wc -l data/*.json; tool")).denied?.program).toBe("tool");
  });

  it("leaves the patterns after it to be read", async () => {
    large.files = 25_000;
    symlinkSync("keys/k", path.join(root, "link-a"));
    expect((await check("wc -l data/*; cat link-*")).protectedPath?.matched).toBe("keys/k");
  });

  it("is asked about when its names are long and there are very many", async () => {
    large.files = 120_000;
    large.start = "name-".repeat(40);
    const found = await check("wc -l data/*n*a*m*e*.txt; cat src/a.ts");
    expect(found.protectedPath).toBeUndefined();
    expect(details(found)).toEqual([TOO_LARGE]);
    expect((await check("wc -l data/*n*a*m*e*.txt; cat keys/k")).protectedPath?.matched).toBe(
      "keys/k",
    );
  });

  it("is listed a bounded number of times for one line", async () => {
    large.files = 120_000;
    const line = Array.from({ length: 2_000 }, (_, k) => `wc -l data/x${k}*`).join("; ");
    const found = await check(line);
    expect(found.protectedPath).toBeUndefined();
    expect(details(found)).toContain(TOO_LARGE);
    expect(large.listed).toBeLessThanOrEqual(1_200_000);
  });

  it("runs in a sandbox that asks nobody", async () => {
    large.files = 25_000;
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      antiLeak: { forbiddenPaths: ["keys"] },
    });
    for (const line of ["ls data/*.json || echo none", "name=data/part.$$; echo $name"])
      expect((await sandbox.run({ command: "bash", args: ["-c", line] })).exitCode).toBe(0);
  });
});

describe("a long name", () => {
  const read = (pattern: string) =>
    fieldGlobSegments([{ kind: "lit", text: pattern, glob: true }])!.segments[0]!;
  const matcher = (pattern: string): RegExp =>
    new RegExp(`^${pattern.replaceAll("*", ".*").replaceAll("?", ".")}$`, "s");

  it("matches the pattern that a regular expression matches", () => {
    const names = [""];
    for (let from = 0; names.length < 364; from += 1)
      for (const ch of ["a", "b", "-"]) names.push(`${names[from]!}${ch}`);
    const patterns = [
      "*",
      "a*b",
      "*a*b",
      "*a*a*",
      "?*a",
      "[ab]*-?",
      "a**b",
      "*[ab][ab]*b",
      "??",
      "-*",
    ];
    for (const pattern of patterns)
      for (const name of names)
        expect([pattern, name, matchGlobSegment(read(pattern), name, true, false)]).toEqual([
          pattern,
          name,
          matcher(pattern).test(name),
        ]);
  });

  it("is read at a price that grows with its length", () => {
    const price = (length: number, stars: number): number => {
      const work = { cost: 0 };
      const pattern = `${"*a".repeat(stars)}*b`;
      expect(matchGlobSegment(read(pattern), "a".repeat(length), true, false, work)).toBe(false);
      return work.cost;
    };
    expect(price(20, 1)).toBe(0);
    expect(price(8_000, 4)).toBeGreaterThan(50);
    expect(price(8_000, 4)).toBeLessThan(2.1 * price(4_000, 4));
    expect(price(8_000, 8)).toBeLessThan(2.1 * price(8_000, 4));
  });
});
