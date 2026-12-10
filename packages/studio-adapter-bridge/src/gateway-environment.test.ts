// Environment contract units, not served SDK/model-request evidence.
import { describe, expect, it } from "vitest";
import { bridgeEnvironment, bridgeVariableProblem } from "./process.js";
import { BRIDGE_PROTOCOL, parseDescription } from "./protocol.js";

const controls = {
  OMEGA_BRIDGE_PORT: "41234", OMEGA_BRIDGE_TOKEN: "unit-control-only",
  OMEGA_BRIDGE_PROTOCOL: BRIDGE_PROTOCOL, OMEGA_BRIDGE_DATA: "/unit/data", OMEGA_BRIDGE_SERDE_RESTRICTED: "1"
};

describe("configured gateway environment", () => {
  it.each(["ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"])("passes declared %s, not ambient credentials or an undeclared URL", (name) => {
    const other = name === "ANTHROPIC_BASE_URL" ? "OPENAI_BASE_URL" : "ANTHROPIC_BASE_URL";
    const source = {
      PATH: "/usr/bin", [name]: "http://127.0.0.1:18765", [other]: "http://127.0.0.1:18766",
      FI_API_KEY: "dummy-fi", OMEGA_SERVE_TOKEN: "dummy-omega", PYTHONPATH: "/not-forwarded",
      UNDECLARED_KEY: "dummy-unrelated", OMEGA_BRIDGE_TOKEN: "not-the-protocol-token"
    };
    expect(bridgeVariableProblem(name)).toBeUndefined();
    const env = bridgeEnvironment({ argv: ["python3"], cwd: "/unit", env: [name] }, source,
      { port: 41234, token: controls.OMEGA_BRIDGE_TOKEN }, controls.OMEGA_BRIDGE_DATA);
    expect(Object.getPrototypeOf(env)).toBeNull();
    expect(env).toEqual({ PATH: "/usr/bin", [name]: source[name], ...controls });
    expect(Object.keys(env).filter(key => key.startsWith("OMEGA_")).sort()).toEqual(Object.keys(controls).sort());
  });

  it.each(["FI_API_KEY", "fi_secret", "OMEGA_SERVE_TOKEN", "omega_secret"])("refuses configured application name %s", (name) => {
    expect(bridgeVariableProblem(name)).toContain("never given");
  });

  it.each(["FI_API_KEY", "OMEGA_SERVE_TOKEN", "PYTHONPATH", "pythonhome"])("refuses native optional declaration %s", (name) => {
    expect(() => parseDescription({ protocol: BRIDGE_PROTOCOL, agent: { language: "python" },
      entries: [{ id: "agent", optionalEnv: [name] }] })).toThrow("optionalEnv");
  });
});
