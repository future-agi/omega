import { describe, expect, it } from "vitest";
import { StudioLaunchRefusal } from "./launch-policy.js";
import { studioBootstrapPacket } from "./native-launch.js";

describe("studioBootstrapPacket projectRoot boundary", () => {
  it("refuses undefined or empty projectRoot with StudioLaunchRefusal (fail closed)", () => {
    expect(() =>
      studioBootstrapPacket({
        generation: 1,
        projectRoot: undefined,
        installedRuntimeDir: "/opt/omega/runtime",
        permittedStartupTokens: [],
        inspect: false
      })
    ).toThrow(StudioLaunchRefusal);

    expect(() =>
      studioBootstrapPacket({
        generation: 1,
        projectRoot: "   ",
        installedRuntimeDir: "/opt/omega/runtime",
        permittedStartupTokens: [],
        inspect: false
      })
    ).toThrow(StudioLaunchRefusal);
  });

  it("collapses admittedRoots to one entry only when projectRoot === installedRuntimeDir", () => {
    const same = studioBootstrapPacket({
      generation: 1,
      projectRoot: "/opt/omega/runtime",
      installedRuntimeDir: "/opt/omega/runtime",
      permittedStartupTokens: [],
      inspect: false
    });
    expect(same.admittedRoots).toEqual(["/opt/omega/runtime"]);

    const distinct = studioBootstrapPacket({
      generation: 1,
      projectRoot: "/opt/project",
      installedRuntimeDir: "/opt/omega/runtime",
      permittedStartupTokens: [],
      inspect: false
    });
    expect(distinct.admittedRoots).toEqual(["/opt/project", "/opt/omega/runtime"]);
  });
});
