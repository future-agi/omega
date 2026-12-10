import { describe, expect, it } from "vitest";
import { createTrajectDB, defineTool } from "@omega/core";
import { wrapBrowserToolsWithTrajectDB } from "./traject-hook.js";

describe("browser-tools-provider TrajectDB capture hook", () => {
  it("records immutable browser step-t checkpoints with DOM hash, memory IDs, and PCAE receipt", async () => {
    const db = createTrajectDB();
    let currentUrl = "https://shop.example.test/cart";
    let currentDom = "<main><button id='checkout'>Pay</button></main>";

    const clickTool = defineTool({
      name: "browser_click",
      description: "Click a selector",
      inputSchema: { type: "object", properties: { selector: { type: "string" } } },
      execute: async (input) => {
        const selector = (input as { selector?: string }).selector;
        if (selector === "#broken") {
          throw new Error("Selector #broken not visible");
        }
        currentUrl = "https://shop.example.test/confirmed";
        currentDom = "<main><h1>Order Confirmed</h1></main>";
        return { clicked: selector };
      }
    });

    const [wrapped] = wrapBrowserToolsWithTrajectDB([clickTool], {
      trajectDb: db,
      trajectoryId: "trj_browser_ui_1",
      readPageState: () => ({ url: currentUrl, domText: currentDom, title: "Shop" }),
      readMemoryIds: () => ["mem_checkout_flow"],
      readPcaeReceiptId: () => "pcae_browser_click_1"
    });

    await wrapped!.execute({ selector: "#checkout" }, {} as never);
    await expect(wrapped!.execute({ selector: "#broken" }, {} as never)).rejects.toThrow("not visible");

    const trj = db.getTrajectory("trj_browser_ui_1");
    expect(trj?.surface).toBe("browser");
    expect(trj?.steps).toHaveLength(2);
    expect(trj?.steps[0]?.outcome.ok).toBe(true);
    expect(trj?.steps[0]?.domOrScreenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(trj?.steps[0]?.memoryIdsRead).toEqual(["mem_checkout_flow"]);
    expect(trj?.steps[0]?.pcaeReceiptId).toBe("pcae_browser_click_1");
    expect(trj?.steps[1]?.outcome.ok).toBe(false);

    // Step-1 counterfactual time-travel fork with 0 prefix replays!
    const fork = await db.forkAtStep(
      "trj_browser_ui_1",
      1,
      { label: "Use valid confirmation selector", kind: "tool_args_override", argsOverride: { selector: "#confirm-ok" } },
      () => ({ ok: true, reward: 1, output: { clicked: "#confirm-ok" } })
    );
    expect(fork.replayedPrefixSteps).toBe(0);
    expect(fork.causalLift).toBe(1);
  });
});
