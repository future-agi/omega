import { describe, expect, it } from "vitest";
import { CHAT_ORGANISM_FAMILY_TOOL_NAMES, isChatOrganismActionTool } from "./tool-surface.js";
import { TUI_STRICT_TASK_DETACHED_TOOL_NAMES } from "./tui/live-controller.js";

describe("continue_background_task tool surface", () => {
  it("continue_background_task loads with the organism family and counts as an action tool", () => {
    expect(CHAT_ORGANISM_FAMILY_TOOL_NAMES).toContain("continue_background_task");
    expect(isChatOrganismActionTool("continue_background_task")).toBe(true);
    // continuing a lane starts detached work, so a strict task-cap run drops it like start_background_task
    expect(TUI_STRICT_TASK_DETACHED_TOOL_NAMES).toContain("continue_background_task");
  });
});
