import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { createRetryingModelProvider } from "./model-retry.js";
import { completed, physical, REQUEST } from "./t0-replay.fixture.js";

// The real direct transport witnesses initialization in a fresh process. Instrumenting
// its provider method with a spy would itself change the physical method identity.
const fixture = fileURLToPath(new URL("../test/model-no-send-attempt.fixture.mjs", import.meta.url));
async function run(mode: string) {
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", fixture, mode], { timeout: 20_000 });
  return JSON.parse(stdout) as { code: string; calls: number; retries: number; decorated: number; backingCalls: number };
}

describe("single-POST no-send evidence", () => {
  it("does not retry when only the Node 26-style backing Agent's dispatch was replaced", async () => {
    expect(await run("backing")).toMatchObject({ backingCalls: 1, code: "ECONNREFUSED", calls: 1, retries: 0 });
  }, 25_000);

  it("does not reuse a rejection retained outside the wrapper for the same request tuple", async () => {
    expect(await run("outside")).toMatchObject({ code: "ECONNREFUSED", calls: 1, retries: 0 });
  }, 25_000);

  it("does not carry the first physical attempt's no-send evidence into a second attempt", async () => {
    expect(await run("second")).toMatchObject({ code: "ECONNREFUSED", calls: 2, retries: 1 });
  }, 25_000);

  it("honors explicit replaySafe on a custom transient error's class prototype", async () => {
    class BeforeDispatchError extends Error {
      readonly code = "ECONNREFUSED";
      get replaySafe() { return true; }
    }
    let calls = 0;
    const provider = createRetryingModelProvider(physical(async () => {
      if (++calls === 1) throw new BeforeDispatchError("fixture");
      return completed();
    }), { maxRetries: 1, sleep: async () => {} });
    await expect(provider.generate(REQUEST)).resolves.toEqual(completed());
    expect(calls).toBe(2);
  });

  it.each(["timeout", "status", "aggregate"])("inherited %s evidence vetoes errno-based replay", async (mode) => {
    expect(await run(mode)).toMatchObject({ decorated: 1, code: "ECONNREFUSED", calls: 1, retries: 0 });
  }, 25_000);
});
