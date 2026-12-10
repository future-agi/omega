/**
 * An elastic society turn prints its "Team starting" headline once, on the real controller.
 *
 * Sweep flow f0012 (flow-society-elastic-inprocess): two consecutive "Team starting — …" lines. The
 * elastic lane posts the headline before the decomposer returns, then the narrator headlined the root
 * plan event again — whose title is modelInput, so with @-mentions the second copy echoed the expanded
 * file bodies ("Referenced files: <file path=…> export const x = 1; …").
 */
import { afterEach, describe, expect, it } from "vitest";
import { runSettleCleanups, settleTurn, startPressureController } from "./settle-fixture.test-helper.js";

afterEach(runSettleCleanups);

describe("an elastic society turn prints its headline once", () => {
  it("one 'Team starting' line, and it is the operator's request", async () => {
    const { controller, c } = await startPressureController(false);
    controller.setWorkflowMode?.("auto");
    controller.setSocietyElastic?.(true);

    await settleTurn(controller, c, "compare the retry logic in the three HTTP clients");
    const headlines = c.messages.filter((message) => message.role === "system" && message.text.startsWith("Team starting"));
    expect(headlines.map((message) => message.text)).toEqual([
      "Team starting — compare the retry logic in the three HTTP clients",
    ]);
    expect(c.messages.some((message) => message.text.includes("Referenced files"))).toBe(false);
  }, 60_000);
});
