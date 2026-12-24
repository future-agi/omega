/** A number named with `--max-retries` holds for 502, 503 and 504 too: a command with `--backend`, which really
 * waits. 504 is in chat-model-retry-named-number.test.ts. */
import { describe, expect, it } from "vitest";
import { VENDOR_NAMES, world } from "./chat-model-retry.test-helper.js";

describe("a number named with --max-retries holds for 502, 503 and 504 too", {
  timeout: 60_000,
}, () => {
  for (const vendor of VENDOR_NAMES)
    for (const status of [502, 503] as const) {
      it(`${vendor}, a command with --backend: ${status}`, async () => {
        for (const named of [0, 1, 5]) {
          const chat = world(vendor, [status]);
          await expect(chat.command(["--max-retries", String(named)])).rejects.toThrow();
          expect(chat.sent(), `--max-retries ${named}`).toBe(named + 1);
        }
      });
    }
});
