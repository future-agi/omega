// omega.studio.json's `bridge` key (ANY-HARNESS-r2 B.1, runtime contract 5): an agent in a process of its own. Only
// an argument list, a relative working directory and variable names cross here; never a value, and never an Omega or
// Future AGI variable.
import { describe, expect, it } from "vitest";
import { parseStudioProjectManifest, StudioProtocolError, studioManifestBridgeOf } from "./index.js";

function refusal(parse: () => unknown): StudioProtocolError {
  try { parse(); } catch (error) { return error as StudioProtocolError; }
  throw new Error("expected the manifest to be refused");
}

describe("omega.studio.json bridge", () => {
  it("reads the command, its working directory and the variable names it is given", () => {
    const manifest = parseStudioProjectManifest({ entries: [], bridge: { command: ["/opt/sample/bin/python", "-I", "server.py"], cwd: "agent", env: ["ANTHROPIC_API_KEY"] } });
    expect(manifest.bridge).toEqual({ command: ["/opt/sample/bin/python", "-I", "server.py"], cwd: "agent", env: ["ANTHROPIC_API_KEY"] });
    expect(manifest.entries).toEqual([]);
    expect(parseStudioProjectManifest({ entries: [] }).bridge).toBeUndefined();
    expect(studioManifestBridgeOf({ command: ["./agent"] })).toEqual({ command: ["./agent"] });
  });

  it("refuses a bridge it cannot start safely, naming where", () => {
    expect(refusal(() => parseStudioProjectManifest({ entries: [], bridge: "python3 server.py" })).details).toEqual({ path: "$.bridge" });
    expect(refusal(() => parseStudioProjectManifest({ entries: [], bridge: { command: [] } })).details).toEqual({ path: "$.bridge.command" });
    expect(refusal(() => parseStudioProjectManifest({ entries: [], bridge: { command: "python3 server.py" } })).details).toEqual({ path: "$.bridge.command" });
    expect(refusal(() => parseStudioProjectManifest({ entries: [], bridge: { command: ["python3", ""] } })).details).toEqual({ path: "$.bridge.command" });
    expect(refusal(() => parseStudioProjectManifest({ entries: [], bridge: { command: ["x"], shell: true } })).details).toEqual({ path: "$.bridge.shell" });
    expect(refusal(() => parseStudioProjectManifest({ entries: [], bridge: { command: ["x"], cwd: "/etc" } })).details).toEqual({ path: "$.bridge.cwd" });
    expect(refusal(() => parseStudioProjectManifest({ entries: [], bridge: { command: ["x"], env: { KEY: "value" } } })).details).toEqual({ path: "$.bridge.env" });
    expect(refusal(() => parseStudioProjectManifest({ entries: [], bridge: { command: ["x"], env: ["KEY=value"] } })).details).toEqual({ path: "$.bridge.env[0]" });
  });

  it("never gives an agent process an Omega or Future AGI variable, and never repeats a refused value", () => {
    for (const name of ["OMEGA_SERVE_TOKEN", "omega_managed_bearer", "FI_API_KEY", "FI_SECRET_KEY"]) {
      const error = refusal(() => parseStudioProjectManifest({ entries: [], bridge: { command: ["x"], env: ["OK_NAME", name] } }));
      expect(error.code).toBe("invalid_manifest");
      expect(error.details).toEqual({ path: "$.bridge.env[1]" });
      expect(error.message).toContain("never given to an agent process");
    }
    const error = refusal(() => parseStudioProjectManifest({ entries: [], bridge: { command: ["x"], env: ["sk-ant-secret-value"] } }));
    expect(error.message).not.toContain("sk-ant-secret-value");
  });
});
