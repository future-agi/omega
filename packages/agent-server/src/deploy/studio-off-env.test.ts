import { describe, expect, it } from "vitest";
import { projectDockerfile, projectServeCommand } from "./dockerfile.js";
import { runArgs, type RunPlan } from "./local-docker.js";

const plan: RunPlan = { container: "c", image: "i", port: 1, volume: "v", prefix: "p", name: "n", revision: 1, env: {}, secrets: [] };

describe("a deployment without the Studio page", () => {
  it("a studio-false deployment runs with OMEGA_SERVE_NO_STUDIO=1 and never passes --no-studio", () => {
    const off = runArgs({ ...plan, studio: false });
    const at = off.indexOf("OMEGA_SERVE_NO_STUDIO=1");
    expect(at).toBeGreaterThan(0);
    expect(off[at - 1]).toBe("--env");
    expect(runArgs({ ...plan, studio: true }).join(" ")).not.toContain("OMEGA_SERVE_NO_STUDIO");
    expect(runArgs(plan).join(" ")).not.toContain("OMEGA_SERVE_NO_STUDIO");
    expect(projectServeCommand(false)).not.toContain("--no-studio");
  });

  it("a studio-false project image bakes the opt-out, a studio-true one does not", () => {
    const off = projectDockerfile({ runtimeImage: "r", name: "n", revision: 1, studio: false });
    expect(off).toMatch(/^ENV OMEGA_DEPLOY_NAME=n OMEGA_DEPLOY_REVISION=1 OMEGA_SERVE_NO_STUDIO=1$/m);
    const on = projectDockerfile({ runtimeImage: "r", name: "n", revision: 1, studio: true });
    expect(on).not.toContain("OMEGA_SERVE_NO_STUDIO");
    expect(off).not.toContain("--no-studio");
    expect(on).not.toContain("--no-studio");
  });
});
