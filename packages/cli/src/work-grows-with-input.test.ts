import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stackFrames } from "./model-network-error.js";
import { otherOwnerOf } from "./update/other-owner.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** The best of three times of `run`, in ms. */
function best(run: () => void): number {
  return Math.min(
    ...[0, 1, 2].map(() => {
      const start = performance.now();
      run();
      return performance.now() - start;
    }),
  );
}

/** Four times the input may take about four times as long. Work that grows with the square takes sixteen times as long. */
function expectToGrowWithTheInput(prepare: (size: number) => () => void, size: number): void {
  const once = best(prepare(size));
  const four = best(prepare(size * 4));
  // Below 50 ms the clock and the machine decide, not the input.
  expect(four < 50 || four / once < 9, `${once} ms, then ${four} ms`).toBe(true);
}

const failure = (frame: string): Error =>
  Object.assign(new Error("x"), {
    stack: `Error: x\n    at ${frame}\n    at mine (/work/app.ts:1:1)`,
  });

describe("the lines of a stack", () => {
  it("are read in a time that grows with their length", () => {
    for (const part of ["(", "at ", "/packages/", "/node_modules", "at async ", "(/packages/a/"]) {
      expectToGrowWithTheInput((size) => {
        const error = failure(part.repeat(Math.ceil(size / part.length)));
        return () => void stackFrames(error);
      }, 20_000);
    }
  });

  it("belong to Node, to a package or to the person as before", () => {
    const before =
      /(?:\(|at (?:async )?)(?:node:|.*[\\/]node_modules[\\/]|.*[\\/]packages[\\/][^\\/]+[\\/](?:dist|src)[\\/])/u;
    const parts = [
      "(",
      ")",
      "at ",
      "async ",
      "node:",
      "/",
      "\\",
      "node_modules",
      "packages",
      "dist",
      "src",
      "a",
      " ",
      ":1",
      "file://",
      "x.ts",
    ];
    let seed = 7;
    const next = (below: number): number => (seed = (seed * 48_271) % 2_147_483_647) % below;
    for (let round = 0; round < 20_000; round += 1) {
      const frame = Array.from({ length: 1 + next(9) }, () => parts[next(parts.length)]!).join("");
      const line = `    at ${frame}`;
      // The caller's own frame is the first one that is not internal: with this line alone in front, it is shown second.
      const [, second] = stackFrames(
        Object.assign(new Error("x"), {
          stack: `Error: x\n    at a (node:x)\n${line}\n    at mine (/work/app.ts:1:1)`,
        }),
      );
      expect(second, line).toBe(before.test(line) ? "    at mine (/work/app.ts:1:1)" : line);
    }
  });
});

describe("a lock file of Yarn", () => {
  const ownerIn = (lock: string) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lock-")));
    roots.push(root);
    const copy = path.join(root, "node_modules", "@future-agi", "omega");
    mkdirSync(copy, { recursive: true });
    writeFileSync(path.join(root, "yarn.lock"), lock);
    return () => otherOwnerOf(copy);
  };

  it("is read in a time that grows with its length", () => {
    expectToGrowWithTheInput((size) => ownerIn(`__metadata:\n${" ".repeat(size)}\nx`), 20_000);
    expectToGrowWithTheInput(
      (size) => ownerIn(`__metadata:\n${"    a: b\n".repeat(size / 10)}x`),
      20_000,
    );
  });

  it("tells the Yarn that wrote it as before", () => {
    const yarn = (waits: boolean) => ({ manager: "Yarn", global: false, waits });
    expect(ownerIn("# yarn lockfile v1\n")()).toEqual(yarn(false));
    for (const end of ["\n", "\r\n"]) {
      const lock = (version: number): string =>
        ["__metadata:", "  cacheKey: 10", "", `  version: ${version}`, ""]
          .join(end)
          .replace(`${end}${end}`, end);
      expect(ownerIn(lock(8))()).toEqual(yarn(true));
      expect(ownerIn(lock(6))()).toEqual({ ...yarn(false), yarnUp: true });
    }
  });
});
