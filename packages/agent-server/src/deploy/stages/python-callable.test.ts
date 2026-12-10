import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { dependencyImage } from "./generator.js";
import { planStages } from "./index.js";
import type { StageContext } from "./types.js";

const sample = fileURLToPath(new URL("../../../../../sdks/python/omega_bridge/fixtures/callable/", import.meta.url));

describe("Python callable image using existing build configuration", () => {
  it("plans Python through the system stage without a fictitious build.python field", () => {
    const manifest = JSON.parse(readFileSync(new URL("omega.studio.json", `file://${sample}`), "utf8"));
    const context: StageContext = { root: sample, build: { systemPackages: manifest.build.systemPackages, dockerfileLines: [] } };
    const plans = planStages(context);
    expect(plans.map(({ id }) => id)).toEqual(["system"]);
    const image = dependencyImage({ from: "runtime", fromId: "sha256:test", plans, labels: {} });
    expect(image.dockerfile).toContain("apt-get install --yes --no-install-recommends python3");
    expect(image.dockerfile.trimEnd()).toMatch(/USER node$/);
    expect(manifest.bridge.command).toEqual(["node", "/srv/omega/node_modules/@omega/studio-adapter-bridge/dist/runtimes.js", "agent:answer"]);
  });
});
