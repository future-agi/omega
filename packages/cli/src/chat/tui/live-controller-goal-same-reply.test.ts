/** `/goal run` with turns that each finish a new step and answer with nearly the same words: the loop goes on to its limit. */
import { afterEach, expect, it, vi } from "vitest";
import {
  runSettleCleanups,
  startPressureController,
  systemText,
} from "./settle-fixture.test-helper.js";

afterEach(runSettleCleanups);

/** Runs `/goal run` over turns of one `remember` call and one reply; returns what the loop said. */
async function goalRun(fact: (turn: number) => string): Promise<string> {
  const { controller, provider, c } = await startPressureController(false);
  // The controller holds the provider's own methods, so the fixture's private reply step is replaced.
  const fixture = provider as unknown as { reply: () => Promise<unknown> };
  const usage = { inputTokens: 100, outputTokens: 5 };
  let calls = 0;
  fixture.reply = async () => {
    calls += 1;
    return calls % 2 === 1
      ? {
          content: "",
          toolCalls: [
            { id: `t${calls}`, name: "remember", arguments: { fact: fact((calls + 1) / 2) } },
          ],
          usage,
        }
      : {
          content: `The next parcel of the list went out without any trouble and the register holds it now together with all the earlier ones, so number ${calls / 2} is done while the rest of this list is still open.`,
          usage,
        };
  };
  controller.dispatchSlash!('/goal run "keep the facts" --max-iterations 3');
  await vi.waitFor(() => expect(systemText(c.messages)).toMatch(/goal loop.*stopped/i), {
    timeout: 60_000,
  });
  return systemText(c.messages);
}

it("new steps with nearly the same reply are progress", async () => {
  const said = await goalRun((turn) => `The parcel number ${turn} went out`);
  expect(said).toMatch(/3\/3/);
  expect(said).not.toMatch(/stalled/i);
}, 90_000);

it("the same step with nearly the same reply still stops the loop", async () => {
  expect(await goalRun(() => "The parcel went out")).toMatch(/stalled/i);
}, 90_000);
