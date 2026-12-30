import { describe, expect, it } from "vitest";
import {
  AutoCapabilityBridge,
  type CapabilityStatusUpdate,
} from "./auto-capability-bridge.js";

describe("AutoCapabilityBridge", () => {
  it("streams concise TUI/Console status updates for auto-enabled capabilities", async () => {
    const updates: CapabilityStatusUpdate[] = [];
    const bridge = new AutoCapabilityBridge({
      hooks: {
        enableAdapter: async () => true,
        loadSkill: async () => true,
        requestApproval: async () => true,
      },
      sink: {
        emitStatus: (update) => updates.push(update),
      },
    });

    const result = await bridge.prepareForRequest(
      "Open the dashboard in a browser and run the release skill",
      {
        activeTools: [],
        availableAdapters: ["browser"],
        installedSkills: [{ id: "release-skill", name: "release" }],
      },
    );

    expect(result.statusLine).toBe("Auto-enabled browser + release-skill");
    expect(updates.some((u) => u.message === "Auto-enabled browser")).toBe(true);
    expect(updates.some((u) => u.message === "Auto-enabled release-skill")).toBe(true);
    expect(updates.at(-1)?.message).toBe("Auto-enabled browser + release-skill");
  });

  it("emits a warning status line when capabilities are blocked", async () => {
    const updates: CapabilityStatusUpdate[] = [];
    const bridge = new AutoCapabilityBridge({
      hooks: {
        requestApproval: async () => false,
      },
      sink: {
        emitStatus: (update) => updates.push(update),
      },
    });

    const result = await bridge.prepareForRequest("Take a screenshot in the browser", {
      activeTools: [],
      availableAdapters: ["browser"],
    });

    expect(result.statusLine).toBe("Approval or policy required for browser");
    expect(updates.some((u) => u.level === "warn")).toBe(true);
  });
});
