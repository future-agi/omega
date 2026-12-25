import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normaliseMaskCut, normalisedForDisplay } from "./display-normalise.js";
import { LocalSandbox, type SandboxRunCommand } from "./sandbox.js";

/** The shortest of up to three runs, so one pause of a busy machine does not decide. */
async function shortest(run: () => unknown): Promise<number> {
  let best = Number.POSITIVE_INFINITY;
  for (let round = 0; round < 3; round += 1) {
    const start = performance.now();
    await run();
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

/** Four times the text may take about four times as long. Reading it again from every position takes sixteen times. */
async function expectTimeToGrowWithLength(
  size: number,
  text: (size: number) => string,
  read: (text: string) => unknown,
): Promise<void> {
  const [short, long] = [text(size), text(size * 4)];
  const shortTime = await shortest(() => read(short));
  expect(await shortest(() => read(long))).toBeLessThan(shortTime * 8 + 100);
}

describe("long display text", { timeout: 120_000 }, () => {
  it("removes terminal sequences in time that grows with the length of the text", async () => {
    for (const unit of ["\u0090", "\u0090\u009b", "\u009d\u009b0"]) {
      await expectTimeToGrowWithLength(
        10_000,
        (size) => `a${unit.repeat(size / unit.length)}\u001b[0m b`,
        (text) => normalisedForDisplay(text),
      );
    }
  });

  it("masks a registered value that a terminal string without an end splits", () => {
    const value = "sample-" + "value-0123456789-0123456789";
    const masker = {
      spellings: [value],
      mask: (text: string) => text.split(value).join("[masked]"),
    };
    for (const opener of [
      "\u001b]",
      "\u001bP",
      "\u001bX",
      "\u001b^",
      "\u001b_",
      "\u0090",
      "\u0098",
      "\u009d",
      "\u009e",
      "\u009f",
    ]) {
      for (const colour of ["", "\u009b0m", "\u009b0;1m", "\u009b31m"]) {
        const shown = normaliseMaskCut(
          `${value.slice(0, 15)}${opener}${colour}${value.slice(15)}\u001b[0m`,
          masker,
        );
        expect(shown, JSON.stringify(opener + colour)).not.toContain("0123456789");
        expect(["[masked]", "[redacted]"], JSON.stringify(opener + colour)).toContain(shown);
      }
    }
    expect(normalisedForDisplay("a\u001b]title\u001b[0mb")).toBe("atitleb");
  });
});

describe.skipIf(process.platform === "win32")(
  "protected words in a long sandboxed command",
  { timeout: 120_000 },
  () => {
    let root: string;
    let sandbox: LocalSandbox;
    const run = async (command: SandboxRunCommand): Promise<number | null> =>
      (await sandbox.run(command)).exitCode;

    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), "omega-long-command-"));
      sandbox = new LocalSandbox({
        mode: "local",
        root,
        inheritEnv: false,
        env: { HOME: root, PATH: process.env.PATH ?? "" },
        antiLeak: { forbiddenPaths: ["protected"], forbiddenCommandTokens: [".git"] },
        timeoutMs: 60_000,
      });
    });

    afterAll(async () => {
      await sandbox.dispose();
      rmSync(root, { recursive: true, force: true });
    });

    it("reads a word that repeats the protected name once", async () => {
      await expectTimeToGrowWithLength(
        8_000,
        (size) => `https://example.test/${"a.git".repeat(size / 5)}`,
        (address) => run({ command: "true", args: [address] }),
      );
    });

    it("reads ordinary words on standard input once", async () => {
      const words = "the quick brown fox runs home ";
      await expectTimeToGrowWithLength(
        500_000,
        (size) => words.repeat(size / words.length),
        (stdin) => run({ command: "true", args: [], stdin }),
      );
    });

    it("reads a run of quotes inside a word once", async () => {
      await expectTimeToGrowWithLength(
        12_000,
        (size) => `a${"'".repeat(size)}b`,
        (word) => run({ command: "true", args: [word] }),
      );
    });

    it("still allows a repository address and refuses the protected name in any other word", async () => {
      for (const allowed of [
        "https://example.test/a/b.git",
        "'git@example.test:a/b.git'",
        '"ssh://example.test/x.git" https://example.test/c.git',
      ]) {
        expect(await run({ command: "true", args: [allowed] }), allowed).toBe(0);
      }
      for (const refused of [
        ".git",
        "https://example.test/a/b.git .git/config",
        "https://example.test/a.git/config",
        "'.git'",
        "x;.git",
      ]) {
        await expect(sandbox.run({ command: "true", args: [refused] }), refused).rejects.toThrow();
      }
    });
  },
);
