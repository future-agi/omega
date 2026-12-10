import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TEST_FETCH_WARNING_CODE } from "./model-http-fetch.js";

const fixture = fileURLToPath(new URL("../test/stand-in-warning.fixture.mjs", import.meta.url));

/** Runs the fixture in a fresh process, so the once-per-process warning starts unspent. */
async function run(mode: string): Promise<{ stdout: string; stderr: string }> {
  // A clean environment: no NODE_OPTIONS or NODE_NO_WARNINGS of the caller changes what the process prints.
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NO_COLOR: "1" };
  return promisify(execFile)(process.execPath, ["--import", "tsx", fixture, mode], { env, timeout: 60_000 });
}

const lines = (text: string): string[] => text.split("\n").filter((line) => line.trim() !== "");

describe("the test stand-in warning", () => {
  it("is one line on stderr, once per process, across three model calls through a test's own marked fetch", async () => {
    const { stdout, stderr } = await run("seam");
    expect(JSON.parse(stdout)).toEqual({ mode: "seam", answered: 3 });
    const printed = lines(stderr).filter((line) => line.includes(TEST_FETCH_WARNING_CODE));
    expect(printed).toHaveLength(1);
    // Nothing else on stderr: the line is not followed by Node's own "Use node --trace-warnings" hint.
    expect(lines(stderr)).toEqual(printed);
    expect(printed[0]).toContain("Omega is using a test stand-in for model calls");
    expect(printed[0]).toContain("real providers are not called");
  });

  for (const mode of ["replay", "install", "routed"]) {
    it(`prints no stand-in warning for an offline replay (${mode}), which answers all three model calls`, async () => {
      const { stdout, stderr } = await run(mode);
      expect(JSON.parse(stdout)).toEqual({ mode, answered: 3 });
      expect(stderr).not.toContain(TEST_FETCH_WARNING_CODE);
    });
  }
});
