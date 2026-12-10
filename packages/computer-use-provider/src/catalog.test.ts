import { describe, expect, it } from "vitest";
import { getOmegaConnector, listBuiltInPersonalTools } from "@omega/core";

import { OMEGA_COMPUTER_USE_TOOL_NAMES } from "./tools.js";

describe("the Desktop Control catalog entries", () => {
  it("name exactly the computer tools this package ships", () => {
    expect(getOmegaConnector("tool.desktop-control")?.tools).toEqual([...OMEGA_COMPUTER_USE_TOOL_NAMES]);
    const [desktop] = listBuiltInPersonalTools({ tool: "computer_screenshot" });
    expect(desktop?.id).toBe("personal.desktop");
    expect(desktop?.tools).toEqual([...OMEGA_COMPUTER_USE_TOOL_NAMES]);
    expect(desktop?.status).toBe("adapter-required");
  });
});
