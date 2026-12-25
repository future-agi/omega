/** An answer of which nothing was shown yet, or a request that brought nothing, is asked for again. */
import { describe, expect, it } from "vitest";
import {
  PART,
  type Reply,
  times,
  VENDOR_NAMES,
  WHOLE,
  world,
} from "./chat-model-retry.test-helper.js";

describe("a script asks again for an answer that broke off part-way", { timeout: 60_000 }, () => {
  for (const vendor of VENDOR_NAMES.filter((name) => name !== "bedrock"))
    it(`${vendor}, a line chat at a terminal: an answer cut before any text is sent again up to --max-retries times`, async () => {
      const cut = "drop after thinking";
      const typed = ["one\n"];
      for (const retries of [0, 1, 2, 3]) {
        const chat = world(vendor, [cut]);
        await chat.line(["--max-retries", String(retries)], typed, true, true);
        expect(chat.sent(), `--max-retries ${retries}`).toBe(retries + 1);
      }
      for (const replies of [
        [cut, cut, cut, "whole"],
        [cut, 503, cut, "whole"],
      ] as const) {
        const chat = world(vendor, replies);
        const { out } = await chat.line([], typed, true, true);
        expect(chat.sent(), replies.join(", then ")).toBe(4);
        expect(out).toContain(WHOLE);
      }
      // Text that was printed cannot be taken back.
      const chat = world(vendor, [cut, "drop after text", "whole"]);
      await chat.line([], typed, true, true);
      expect(chat.sent()).toBe(2);
    });

  // Anthropic runs its own web search in these chats, and the retry wrapper sends no such request again.
  for (const vendor of ["anthropic", "openrouter"] as const)
    for (const isTty of [false, true])
      it(`${vendor}, ${isTty ? "a line chat at a terminal" : "piped input"}: a request that brought nothing is sent again`, async () => {
        const silent = "stall after headers";
        const ask = async (replies: readonly Reply[], args: readonly string[] = []) => {
          const chat = world(vendor, replies);
          const { out } = await chat.line(args, ["one\n"], isTty, isTty);
          return [chat.sent(), out.includes(WHOLE)];
        };
        expect(await ask([silent, "whole"])).toEqual([2, true]);
        expect(await ask([silent, 503, 503, 503, "whole"])).toEqual([5, true]);
        expect(await ask([503, silent, 503, silent, "whole"])).toEqual([5, true]);
        expect(await ask(["drop after thinking", silent, "whole"])).toEqual([3, true]);
        // Two in a row end the message, as in 1.9.0.
        expect(await ask([silent, silent, "whole"])).toEqual([2, false]);
        for (const retries of [0, 1, 2, 3])
          for (const replies of [[silent], [silent, 503], [503, silent, 503, silent]] as const) {
            const [sent] = await ask(replies, ["--max-retries", String(retries)]);
            expect(sent, `${retries}: ${replies.join(", ")}`).toBeLessThanOrEqual(retries + 1);
          }
        expect(await ask([silent, "whole"], ["--max-retries", "0"])).toEqual([1, false]);
        expect(await ask([silent, "whole"], ["--max-retries", "1"])).toEqual([2, true]);
      });

  it("openrouter, full screen: an answer cut while thinking, then a request that brought nothing: both are asked again", async () => {
    const replies = ["drop after thinking", "stall after headers", "whole"] as const;
    const chat = world("openrouter", replies);
    expect((await chat.fullScreen([])).out).toContain(WHOLE);
    expect(chat.sent()).toBe(3);
    for (const retries of [0, 1]) {
      const counted = world("openrouter", replies);
      await counted.fullScreen(["--max-retries", String(retries)]);
      expect(counted.sent(), `--max-retries ${retries}`).toBeLessThanOrEqual(retries + 1);
    }
  });

  for (const vendor of ["openrouter", "anthropic"] as const)
    it(`${vendor}, a line chat at a terminal: a cut answer of which nothing was printed is asked for again`, async () => {
      const cut = "drop after more text";
      const ask = async (args: readonly string[], replies: readonly Reply[], sent: number) => {
        const chat = world(vendor, replies);
        const { out } = await chat.line(args, ["one\n"], true, true, false);
        const what = [...args, ...replies].join(" ");
        expect(chat.sent(), what).toBe(sent);
        expect(times(out, WHOLE), what).toBe(replies[sent - 1] === "whole" ? 1 : 0);
        expect(out, what).not.toContain(PART);
      };
      await ask([], [cut, "whole"], 2);
      await ask([], [cut, 503, cut, "whole"], 4);
      await ask([], [cut], 4);
      await ask(["--max-retries", "0"], [cut, "whole"], 1);
      await ask(["--max-retries", "1"], [cut, "whole"], 2);
      await ask(["--max-retries", "1"], [cut, cut, "whole"], 2);
    });
});
