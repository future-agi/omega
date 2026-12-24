/** A refusal for want of credit or quota is asked once; one that names a short wait is waited out. */
import { describe, expect, it } from "vitest";
import {
  LINE_SURFACES,
  type Refusal,
  VENDOR_NAMES,
  WHOLE,
  world,
} from "./chat-model-retry.test-helper.js";

const NO_CREDIT: Readonly<Record<string, Refusal>> = {
  "no quota": {
    status: 429,
    code: "insufficient_quota",
    message: "You exceeded your current quota, please check your plan and billing details.",
  },
  "a billing limit": {
    status: 429,
    code: "billing_hard_limit_reached",
    message: "Billing hard limit has been reached",
  },
  "a low balance": { status: 429, message: "Your credit balance is too low to access the API." },
  "used credits": {
    status: 429,
    message:
      "Your team has either used all available credits or reached its monthly spending limit.",
  },
  "no credits": {
    status: 402,
    message: "This request requires more credits, or fewer max_tokens. You can only afford 12.",
  },
};
describe("an account without credit is asked once, and the chat says so at once", {
  timeout: 60_000,
}, () => {
  for (const vendor of VENDOR_NAMES)
    for (const [name, refusal] of Object.entries(NO_CREDIT)) {
      for (const [surface, ask] of Object.entries(LINE_SURFACES))
        it(`${vendor}, ${surface}: ${name}`, async () => {
          const chat = world(vendor, [refusal, "whole"]);
          const { code } = await ask(chat, []);
          expect(chat.sent()).toBe(1);
          expect(chat.waits).toEqual([]);
          expect(code).toBe(1);
        });
      it(`${vendor}, full screen: ${name}`, async () => {
        const chat = world(vendor, [refusal, "whole"]);
        const { out } = await chat.fullScreen([]);
        expect(chat.sent()).toBe(1);
        expect(out).toContain("your provider account is out of credit");
      });
      it(`${vendor}, a command with --backend: ${name}`, async () => {
        const chat = world(vendor, [refusal, "whole"]);
        await expect(chat.command([])).rejects.toThrow();
        expect(chat.sent()).toBe(1);
      });
    }
  for (const surface of ["line mode", "full screen"] as const)
    it(`${surface}: --retry-window waits for a rate limit, not for credit`, async () => {
      const args = ["--max-retries", "1", "--retry-window", "60"];
      const ask = (chat: ReturnType<typeof world>) =>
        surface === "line mode" ? chat.line(args) : chat.fullScreen(args);
      const spent = world("openrouter", [NO_CREDIT["no quota"]!, "whole"]);
      await ask(spent);
      expect(spent.sent()).toBe(1);
      const limited = world("openrouter", [429, 429, 429, "whole"]);
      expect((await ask(limited)).out).toContain(WHOLE);
      expect(limited.sent()).toBe(4);
    });
  it("the fallback model is asked at once", async () => {
    const chat = world("anthropic", [NO_CREDIT["a low balance"]!]);
    chat.env.OPENROUTER_API_KEY = ["stand", "in", "key"].join("-");
    chat.env.OMEGA_BENCH_FAILOVER = "openrouter:openai/gpt-5.5";
    const { out } = await chat.fullScreen([]);
    expect(chat.sent()).toBe(1);
    expect(out).toContain("switched to openrouter (openai/gpt-5.5)");
    expect(out).toContain(WHOLE);
  });
  it("a plain rate limit is still sent again", async () => {
    const chat = world("openrouter", [
      { status: 429, code: "rate_limit_exceeded", message: "Rate limit reached for requests" },
      "whole",
    ]);
    expect((await chat.fullScreen([])).out).toContain(WHOLE);
    expect(chat.sent()).toBe(2);
  });
});

const QUOTA = "You exceeded your current quota, please check your plan and billing details.";
describe("a spent quota with a wait in the header", { timeout: 60_000 }, () => {
  const surfaces = {
    ...LINE_SURFACES,
    "full screen": (chat: ReturnType<typeof world>, args: readonly string[]) =>
      chat.fullScreen(args),
    "a command with --backend": async (
      chat: ReturnType<typeof world>,
      args: readonly string[],
    ) => ({ code: 0, out: JSON.stringify(await chat.command(args)) }),
  };
  for (const vendor of ["openrouter", "anthropic"] as const)
    for (const [surface, ask] of Object.entries(surfaces)) {
      it(`${vendor}, ${surface}: a wait of seconds is waited out`, async () => {
        const passes = { status: 429, message: QUOTA, wait: "1" };
        const chat = world(vendor, [passes, passes, "whole"]);
        expect((await ask(chat, [])).out).toContain(WHOLE);
        expect(chat.sent()).toBe(3);
      });
      it.each([
        ["the code of an empty account", { code: "insufficient_quota", wait: "1" }],
        ["a quota per day", { code: "GenerateRequestsPerDayPerProject", wait: "1" }],
        ["an hour", { wait: "3600" }],
        ["no wait", {}],
      ])(`${vendor}, ${surface}: %s is asked once`, async (_name, more) => {
        const chat = world(vendor, [{ status: 429, message: QUOTA, ...more }, "whole"]);
        await ask(chat, []).catch(() => undefined);
        expect(chat.sent()).toBe(1);
      });
    }
});
