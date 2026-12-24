/** A number named with `--max-retries` holds for 503 too, in the full screen: it really waits, up to 15 s for five tries. */
import { describe, expect, it } from "vitest";
import { VENDOR_NAMES, world } from "./chat-model-retry.test-helper.js";

describe("a number named with --max-retries holds for 502, 503 and 504 too", {
  timeout: 60_000,
}, () => {
  const status = 503;
  for (const vendor of VENDOR_NAMES)
    it(`${vendor}, full screen: ${status}`, async () => {
      for (const [named, requests] of [
        [undefined, 4],
        [0, 1],
        [1, 2],
        [5, 6],
      ] as const) {
        const chat = world(vendor, [status]);
        await chat.fullScreen(named === undefined ? [] : ["--max-retries", String(named)]);
        expect(chat.sent(), `--max-retries ${named}`).toBe(requests);
      }
    });
});
