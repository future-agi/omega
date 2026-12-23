/** `--max-retries` is the most one request is sent again: the full screen, which really waits before each resend. Here the
 * stream ends before any text; chat-model-retry-full-screen-refused.test.ts has the refusals and resets. */
import { describe, expect, it } from "vitest";
import { VENDOR_NAMES, WHOLE, world } from "./chat-model-retry.test-helper.js";

describe("--max-retries is the most one request is sent again", { timeout: 60_000 }, () => {
  for (const vendor of VENDOR_NAMES)
    for (const reply of ["end after headers", "end after start", "drop after start"] as const)
      it(`${vendor}, full screen: ${reply}`, async () => {
        for (const retries of [0, 1, 2]) {
          const chat = world(vendor, [reply]);
          await chat.fullScreen(["--max-retries", String(retries)]);
          expect(chat.sent(), `--max-retries ${retries}`).toBe(retries + 1);
        }
        const recovering = world(vendor, [reply, "whole"]);
        expect((await recovering.fullScreen([])).out).toContain(WHOLE);
        expect(recovering.sent()).toBe(2);
      });
  for (const reply of ["drop after headers", "drop after start"] as const)
    for (const vendor of VENDOR_NAMES)
      it(`${vendor}, full screen: also after a ${reply}`, async () => {
        const chat = world(vendor, [reply, "whole"]);
        expect((await chat.fullScreen([])).out).toContain(WHOLE);
        expect(chat.sent()).toBe(2);
        expect(chat.sentAt[1]! - chat.sentAt[0]!).toBeGreaterThan(950);
      });
  it("anthropic, full screen: with its own web tools on, a drop after the headers is sent again too", async () => {
    const chat = world("anthropic", ["drop after headers"]);
    await chat.fullScreen(["--max-retries", "2"]);
    expect(chat.sent()).toBe(3);
  });
});
