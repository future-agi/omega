import { describe, expect, it } from "vitest";
import * as barrel from "./index.js";

describe("@omega/computer-use-provider barrel", () => {
  it("exports the public surface, and the viewer helpers are live functions, not just names", () => {
    for (const name of [
      "createComputerUseAgent", "DockerDesktop", "spawnCommandRunner", "buildComputerUseImage", "computerUseImageExists",
      "openVncViewer", "vncPassword", "xdotoolCommand", "pngSize", "describeComputerAction", "COMPUTER_ACTION_TYPES"
    ]) {
      expect(barrel, name).toHaveProperty(name);
    }
    expect(barrel.vncPassword()).toHaveLength(8);
    expect(barrel.COMPUTER_ACTION_TYPES).toContain("screenshot");
  });
});
