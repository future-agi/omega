/**
 * `/workflow --json` describes ROUTING, on the real controller.
 *
 * Sweep flow f0027 (flow-workflow-modes): `/workflow --json` printed the backend workflow-guide recipe
 * (`{"workflowGuide":{"id":"context-to-diff",…}}`), because the TUI's `/workflow` (routing control)
 * and the backend `/workflow` (recipe guide) share a name. The TUI now sends it to the backend
 * `/route --json`, and the controller binds that receipt to the route `/workflow` shows.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveTuiSlash } from "./slash.js";
import { runSettleCleanups, startPressureController, systemText } from "./settle-fixture.test-helper.js";

afterEach(runSettleCleanups);

function workflowRouteReceipts(text: string): { mode: string }[] {
  return text
    .split("\n")
    .filter((line) => line.trim().startsWith("{\"workflowRoute\""))
    .map((line) => (JSON.parse(line) as { workflowRoute: { mode: string } }).workflowRoute);
}

describe("/workflow --json reports the routing state", () => {
  it("resolves to the /route receipt and reports the mode /workflow shows, society lane included", async () => {
    const action = resolveTuiSlash("/workflow --json");
    expect(action).toEqual({ kind: "passthrough", text: "/route --json" });
    const { controller, c } = await startPressureController(false);

    controller.setWorkflowMode?.("auto");
    controller.dispatchSlash!("/route --json");
    await vi.waitFor(() => expect(workflowRouteReceipts(systemText(c.messages))).toHaveLength(1), { timeout: 10_000 });
    expect(systemText(c.messages)).not.toContain("workflowGuide");
    expect(workflowRouteReceipts(systemText(c.messages))[0]!.mode).toBe(controller.workflowMode?.());

    // `/society-mode elastic` changes what `/workflow` shows; the JSON receipt must follow it.
    controller.setSocietyElastic?.(true);
    expect(controller.workflowMode?.()).toBe("elastic");
    controller.dispatchSlash!("/route --json");
    await vi.waitFor(() => expect(workflowRouteReceipts(systemText(c.messages))).toHaveLength(2), { timeout: 10_000 });
    expect(workflowRouteReceipts(systemText(c.messages))[1]!.mode).toBe("elastic");
  }, 60_000);
});
