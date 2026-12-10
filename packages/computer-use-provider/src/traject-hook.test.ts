import { describe, expect, it } from "vitest";
import { createTrajectDB, defineTool } from "@omega/core";
import { wrapComputerUseToolsWithTrajectDB } from "./traject-hook.js";

describe("computer-use-provider TrajectDB capture hook", () => {
  it("hashes screen frame bytes and redacts typed secrets while capturing step-t checkpoints", async () => {
    const db = createTrajectDB();
    const frame = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);

    const typeTool = defineTool({
      name: "computer_type",
      description: "Type text on desktop",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
      execute: async () => ({ typed: true })
    });

    const [wrapped] = wrapComputerUseToolsWithTrajectDB([typeTool], {
      trajectDb: db,
      trajectoryId: "trj_cuse_1",
      readScreenState: () => ({ frameBytes: frame, windowTitle: "Terminal — bash" }),
      readMemoryIds: () => ["mem_desktop_shortcut"],
      readPcaeReceiptId: () => "pcae_cuse_1"
    });

    await wrapped!.execute({ text: "super-secret-password" }, {} as never);

    const trj = db.getTrajectory("trj_cuse_1");
    expect(trj?.surface).toBe("computer_use");
    expect(trj?.steps).toHaveLength(1);
    expect(trj?.steps[0]?.domOrScreenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(trj?.steps[0])).not.toContain("super-secret-password");
    expect(trj?.steps[0]?.action.argsPreview?.["text"]).toBe("[REDACTED_TYPED_LEN_21]");
    expect(trj?.steps[0]?.pcaeReceiptId).toBe("pcae_cuse_1");
  });
});
