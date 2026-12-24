/** `--max-retries` is the most one request is sent again: the full screen, which really waits before each resend. Here the
 * request is refused or its connection reset; chat-model-retry-full-screen-early-end.test.ts has the streams that end early. */
import { describe, expect, it } from "vitest";
import { VENDOR_NAMES, WHOLE, world } from "./chat-model-retry.test-helper.js";

describe("--max-retries is the most one request is sent again", { timeout: 60_000 }, () => {
  for (const vendor of VENDOR_NAMES)
    for (const reply of [500, 503, "reset"] as const)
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
  for (const vendor of VENDOR_NAMES)
    it(`${vendor}, full screen: the tries after a closed connection are spread, so that a restart passes`, async () => {
      const chat = world(vendor, ["reset", "reset", "whole"]);
      expect((await chat.fullScreen([])).out).toContain(WHOLE);
      expect(chat.sent()).toBe(3);
      const [first, second, third] = chat.sentAt as [number, number, number];
      expect(second - first).toBeLessThan(1_500);
      // At least 2 s; a timer may fire a moment early.
      expect(third - second).toBeGreaterThan(1_950);
    });
  for (const vendor of VENDOR_NAMES)
    it(`${vendor}, full screen: says during each wait that it tries again, and not after it`, async () => {
      const { out, labels } = await world(vendor, ["reset", "reset", "whole"]).fullScreen([]);
      expect(out).toContain(WHOLE);
      const waits = labels.filter((label) => label.includes("reconnecting"));
      expect(waits).toEqual([
        expect.stringContaining("reconnecting 1/3"),
        expect.stringContaining("reconnecting 2/3"),
      ]);
      expect(labels.at(-1)).not.toContain("reconnecting");
    });
});
