import { describe, expect, it } from "vitest";
import { parseStudioProjectManifest, StudioProtocolError, studioManifestBridgeOf } from "./index.js";

const image = `registry.example.com/team/agent@sha256:${"a".repeat(64)}`;
const command = ["/opt/container-go/bridge"];
function refusal(value: unknown): StudioProtocolError {
  try { studioManifestBridgeOf(value); } catch (error) { return error as StudioProtocolError; }
  throw new Error("expected the bridge to be refused");
}

describe("BYOC manifest image", () => {
  it("M1 preserves a digest-pinned image with command and secret names", () => {
    const bridge = { image, command, env: ["MODEL_API_KEY"] };
    expect(parseStudioProjectManifest({ entries: [], bridge }).bridge).toEqual(bridge);
  });

  it("M2 rejects tags and malformed digests with a digest-specific message", () => {
    for (const invalid of ["agent:latest", "agent", `agent@sha256:${"a".repeat(63)}`, `agent@sha256:${"G".repeat(64)}`,
      `${image}\nUSER root`, "", 7, null]) {
      const error = refusal({ image: invalid, command });
      expect(error.details).toEqual({ path: "$.bridge.image" });
      expect(error.message).toMatch(/digest|sha256/i);
    }
  });

  it("M3 an image does not replace the required command", () => {
    for (const value of [{ image }, { image, command: [] }, { image, command: "bridge" }]) {
      expect(refusal(value).details).toEqual({ path: "$.bridge.command" });
    }
  });

  it("M4 an image does not relax reserved secret-name guards", () => {
    for (const name of ["OMEGA_SERVE_TOKEN", "omega_private", "FI_API_KEY", "fi_private"]) {
      const error = refusal({ image, command, env: [name] });
      expect(error.details).toEqual({ path: "$.bridge.env[0]" });
      expect(error.message).toContain("never given to an agent process");
    }
  });

  it("M5 keeps command-only slice1 manifests unchanged", () => {
    const bridge = { command: ["python3", "-I", "server.py"], cwd: "agent", env: ["MODEL_API_KEY"] };
    expect(studioManifestBridgeOf(bridge)).toEqual(bridge);
    expect(refusal({ ...bridge, env: ["NAME=value"] }).details).toEqual({ path: "$.bridge.env[0]" });
  });
});
