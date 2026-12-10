import { describe, expect, it } from "vitest";
import { runArgs, type RunPlan } from "./local-docker.js";
import { deployEnvNameProblem } from "./protocol.js";

const plan: RunPlan = { container: "c", image: "i", port: 43123, volume: "v", prefix: "omega", name: "card-origin-fixture", revision: 1, env: { GREETING: "hi" }, secrets: [] };
const pairs = (args: string[]) => args.flatMap((arg, index) => args[index - 1] === "--env" ? [arg] : []);

describe("local Docker public origin", () => {
  it("runArgs passes the user-facing origin as OMEGA_DEPLOY_PUBLIC_ORIGIN", () => {
    const env = pairs(runArgs({ ...plan, publicOrigin: "http://127.0.0.1:43123" }));
    expect(env).toContain("OMEGA_DEPLOY_PUBLIC_ORIGIN=http://127.0.0.1:43123");
    // After every user setting, so a duplicate name cannot override it.
    expect(env.indexOf("OMEGA_DEPLOY_PUBLIC_ORIGIN=http://127.0.0.1:43123")).toBeGreaterThan(env.indexOf("GREETING=hi"));
    expect(pairs(runArgs(plan)).some((pair) => pair.startsWith("OMEGA_DEPLOY_PUBLIC_ORIGIN="))).toBe(false);
  });

  it("OMEGA_DEPLOY_PUBLIC_ORIGIN is reserved", () => {
    expect(deployEnvNameProblem("OMEGA_DEPLOY_PUBLIC_ORIGIN")).toBe("OMEGA_DEPLOY_PUBLIC_ORIGIN is set by the deployment itself; it cannot be a setting or a secret.");
  });
});
