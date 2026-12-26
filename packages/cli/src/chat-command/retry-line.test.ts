import { describe, expect, it } from "vitest";
import { modelRetryReason, tellRetryWait } from "./retry-line.js";

const refusedAt = (address: string, port: number): Error => {
  const cause = Object.assign(new Error(`connect ECONNREFUSED ${address}:${port}`), {
    code: "ECONNREFUSED",
    address,
    port,
  });
  return new TypeError("fetch failed", { cause });
};
const reply = (status: number, body: string): Error =>
  Object.assign(new Error(`Model provider m failed: ${status} ${body}`), { status });
const VENDOR = 'sk-stubkey-1234567890abcdef {"error":{"message":"VENDOR WORDS"}}';

describe("modelRetryReason", () => {
  it.each([
    [refusedAt("127.0.0.1", 11434), "nothing is listening at 127.0.0.1:11434 (connection refused)"],
    [refusedAt("203.0.113.7", 443), "203.0.113.7:443 refused the connection"],
    [reply(429, VENDOR), "the model provider's rate limit is reached (429)"],
    [reply(503, VENDOR), "the model provider is busy (503)"],
    [reply(529, VENDOR), "the model provider is busy (529)"],
    [reply(500, VENDOR), "the model provider has a server error (500)"],
    [new TypeError("fetch failed"), "the connection to the model provider failed"],
    [new Error(`request timed out ${VENDOR}`), "the model provider did not answer in time"],
    [new Error(VENDOR), "the model request failed"],
  ])("%s reads %s", (error, reason) => {
    expect(modelRetryReason(error, {})).toBe(reason);
  });
});

describe("tellRetryWait", () => {
  const tell = (isTTY: boolean, json = false, windowRemainingMs?: number) => {
    let out = "";
    let err = "";
    const io = {
      env: {},
      stdout: { isTTY, write: (text: string) => ((out += text), true) },
      stderr: { write: (text: string) => ((err += text), true) },
    };
    const wait = { error: reply(429, "slow down"), retry: 1, delayMs: 500, windowRemainingMs };
    return { detail: tellRetryWait({ io, json, maxRetries: 3 }, wait), out, err };
  };
  const PLAIN =
    "the model provider's rate limit is reached (429); trying again in 0.5s (retry 1 of 3)";

  it("keeps the line a script reads on stdout, and says why and how long on stderr", () => {
    const told = tell(false);
    expect(told.out).toBe(
      "\n  ↻ transient error (Model provider m failed: 429 slow down); retrying 1/3…\n  ",
    );
    expect(told.err).toBe(`omega chat: ${PLAIN}\n`);
    expect(tell(false, false, 3500).out).toContain("; retrying 1 (3.5s left)…");
    expect(tell(false, false, 3500).err).toContain("in 0.5s (retry 1, 3.5s left)");
  });

  it("says it once at a terminal, without the vendor's words", () => {
    const told = tell(true);
    expect(told.out).toBe(`\n  ↻ ${PLAIN}\n  `);
    expect(told.err).toBe("");
    expect(told.detail).toBe("the model provider's rate limit is reached (429)");
  });

  it("prints nothing with --json", () => {
    expect(tell(false, true)).toMatchObject({ out: "", err: "" });
  });
});
