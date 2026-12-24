/** A number named with `--max-retries` holds for 502, 503 and 504 too: line mode and `--json`, and for 504 a command
 * with `--backend`. That one really waits, so 502 and 503 are in chat-model-retry-named-number-command.test.ts. */
import { describe, expect, it } from "vitest";
import { LINE_SURFACES, VENDOR_NAMES, world } from "./chat-model-retry.test-helper.js";

describe("a number named with --max-retries holds for 502, 503 and 504 too", {
  timeout: 60_000,
}, () => {
  for (const vendor of VENDOR_NAMES)
    for (const status of [502, 503, 504] as const) {
      for (const [surface, ask] of Object.entries(LINE_SURFACES)) {
        it(`${vendor}, ${surface}: ${status}`, async () => {
          for (const [named, requests] of [
            [undefined, 4],
            [0, 1],
            [1, 2],
            [5, 6],
          ] as const) {
            const chat = world(vendor, [status]);
            await ask(chat, named === undefined ? [] : ["--max-retries", String(named)]);
            expect(chat.sent(), `--max-retries ${named}`).toBe(requests);
          }
        });
      }
      if (status !== 504) continue; // the others are in chat-model-retry-named-number-command.test.ts
      it(`${vendor}, a command with --backend: ${status}`, async () => {
        for (const named of [0, 1, 5]) {
          const chat = world(vendor, [status]);
          await expect(chat.command(["--max-retries", String(named)])).rejects.toThrow();
          expect(chat.sent(), `--max-retries ${named}`).toBe(named + 1);
        }
      });
    }

  it("a number above the budget of a whole run holds too", async () => {
    const chat = world("openrouter", [503]);
    await chat.line(["--max-retries", "12"]);
    expect(chat.sent()).toBe(13);
  });
});
