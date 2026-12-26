import { describe, expect, it } from "vitest";
import { askedWaitMs, namedWaitMs, waitInWords } from "./asked-wait.js";
import { world } from "./chat-model-retry.test-helper.js";

const refused = (wait?: string) => ({
  status: 429,
  message: "Too many requests",
  ...(wait === undefined ? {} : { wait }),
});

describe("the wait a provider asks for", () => {
  it.each([
    [1, "1 s"],
    [20_000, "20 s"],
    [59_001, "1 minute"],
    [61_000, "2 minutes"],
    [3_600_000, "1 hour"],
    [5_400_000, "1 hour 30 minutes"],
    [7_200_000, "2 hours"],
  ])("%i ms is %s", (ms, words) => expect(waitInWords(ms)).toBe(words));

  it("is the longest one that an error or its cause names, and 0 without one", () => {
    const inner = Object.assign(new Error("429"), { retryAfterMs: 5_000 });
    expect(askedWaitMs(new Error("failed", { cause: inner }))).toBe(5_000);
    expect(namedWaitMs(new Error("failed", { cause: inner }))).toBe(0);
    expect(askedWaitMs(new Error("429 retry after 20 s"))).toBe(0);
  });

  const FIX = "The provider asks to wait 1 hour. Wait that long, then run this command again.";
  const OLD = "Wait a minute, then run this command again.";
  it("a script: stdout keeps its text, and stderr names the time", async () => {
    const { code, out, err } = await world("openrouter", [refused("3600")]).line([]);
    expect(code).toBe(1);
    expect(out).toContain(OLD);
    expect(out).not.toContain("1 hour");
    expect(err).toContain(FIX);
    const plain = await world("openrouter", [refused()]).line(["--max-retries", "0"]);
    const noId = (text: string) => text.replace(/chat-[0-9a-f-]{36}/gu, "chat");
    expect(noId(out)).toBe(noId(plain.out));
    expect(plain.err).not.toContain("asks to wait");
  });

  it("--json: only the fix names it", async () => {
    const recovery = async (wait?: string) => {
      const { out } = await world("openrouter", [refused(wait)]).line([
        "--json",
        "--max-retries",
        "0",
      ]);
      const row = out.split("\n").find((text) => text.includes('"recovery"')) ?? "{}";
      return (JSON.parse(row) as { recovery: Record<string, unknown> }).recovery;
    };
    const [named, none] = [await recovery("3600"), await recovery()];
    expect(named.fix).toContain(FIX);
    expect(none.fix).toContain(OLD);
    expect(Object.keys(named)).toEqual(Object.keys(none));
  });

  it("a wait of the next try is told: in the line at a terminal, on stderr for a script", async () => {
    const replies = [refused("20"), "whole"] as const;
    const script = await world("openrouter", replies).line([]);
    expect(script.out).toMatch(/retrying 1\/\d+…\n/u);
    expect(script.out).not.toContain("waiting");
    expect(script.err).toMatch(/^omega chat: .*; trying again in 20s \(retry 1 of \d+\)$/mu);
    const terminal = await world("openrouter", replies).line([], ["one\n"], true, true);
    expect(terminal.out).toMatch(/; trying again in 20s \(retry 1 of \d+\)\n/u);
    const unnamed = await world("openrouter", [refused(), "whole"]).line([]);
    expect(unnamed.err).toMatch(/; trying again in [01](\.\d)?s \(/u);
    // The own step is longer than what the provider asked for.
    const short = await world("openrouter", [refused("0.1"), "whole"]).line([]);
    expect(short.err).toMatch(/; trying again in (0\.[2-9]|1(\.\d)?)s \(/u);
  });

  it("a time from the reset of a limit is a guess: it is waited for and not told", async () => {
    const limits = { "x-ratelimit-reset-requests": "120ms", "x-ratelimit-reset-tokens": "6m0s" };
    const reply = { status: 429, message: "Rate limit reached on tokens per min", headers: limits };
    for (const args of [["--max-retries", "0"], [], ["--json", "--max-retries", "0"]]) {
      const { out, err } = await world("openrouter", [reply]).line(args);
      expect(`${out}${err}`).toContain(OLD);
      expect(`${out}${err}`).not.toMatch(/asks to wait|waiting|provider asked/u);
    }
  });
});
