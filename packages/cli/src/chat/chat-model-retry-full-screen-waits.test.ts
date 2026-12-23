/** How long the full screen waits before it sends a refused request again. The waits are real. */
import { describe, expect, it, vi } from "vitest";
import { VENDOR_NAMES, world } from "./chat-model-retry.test-helper.js";

describe("--max-retries is the most one request is sent again", { timeout: 60_000 }, () => {
  for (const vendor of VENDOR_NAMES)
    for (const status of [429, 500, 503] as const)
      it(`${vendor}, full screen: ${status} waits long enough each time for an outage of 2 seconds to pass`, async () => {
        // The lowest wait there is, and the highest. A 503 has a fixed half of its own.
        for (const [random, share] of [
          [0, status === 503 ? 0.8 : 0.6],
          [1 - Number.EPSILON, 1],
        ] as const) {
          vi.spyOn(Math, "random").mockReturnValue(random);
          const chat = world(vendor, [status]);
          await chat.fullScreen([]);
          vi.restoreAllMocks();
          expect(chat.sent()).toBe(4);
          expect(chat.sentAt[3]! - chat.sentAt[0]!).toBeGreaterThan(2_050);
          for (const [index, step] of [500, 1_000, 2_000].entries()) {
            const waited = chat.sentAt[index + 1]! - chat.sentAt[index]!;
            // A timer may fire a moment early, and the machine may be busy.
            expect(waited, `wait ${index + 1}`).toBeGreaterThan(step * share - 10);
            expect(waited, `wait ${index + 1}`).toBeLessThan(step * share + 450);
          }
        }
      });
});
