// Image stage `system`: one concern. The system packages and extra Dockerfile lines omega.studio.json's
// `build` key names, added to the shared base as root, so dependency installs (a native module's compiler, git
// for a git dependency) and the served project both have them. Validation is build-config.ts's; this stage
// only lays the instructions out.

import type { ImageStage, StagePlan } from "./types.js";

export const systemStage: ImageStage = {
  id: "system",
  plan({ build }): StagePlan | undefined {
    if (build.systemPackages.length === 0 && build.dockerfileLines.length === 0) return undefined;
    const wolfi = build.imageDistro === "wolfi";
    const install = build.systemPackages.length === 0 ? [] : wolfi ? [
      `RUN apk add --no-cache ${build.systemPackages.join(" ")}`
    ] : [
      "RUN apt-get update \\",
      ` && DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends ${build.systemPackages.join(" ")} \\`,
      " && rm -rf /var/lib/apt/lists/*"
    ];
    const parts = [
      ...(build.systemPackages.length === 0 ? [] : [`${build.systemPackages.length} system package(s) (${build.systemPackages.join(", ")})${wolfi ? " via apk" : ""}`]),
      ...(build.dockerfileLines.length === 0 ? [] : [`${build.dockerfileLines.length} extra Dockerfile line(s)`])
    ];
    return {
      id: "system", files: {}, base: [...install, ...build.dockerfileLines],
      // Leave Debian's serialized inputs unchanged so existing cached stages remain reusable.
      key: JSON.stringify({ systemPackages: build.systemPackages, dockerfileLines: build.dockerfileLines,
        ...(wolfi ? { imageDistro: "wolfi" } : {}) }),
      summary: `system: ${parts.join(" and ")}`
    };
  }
};
