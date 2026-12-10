import { describe, expect, it } from "vitest";
import { parseStudioProjectManifest, StudioProtocolError } from "./index.js";

describe("foreignSources project-manifest contract", () => {
  it("preserves explicit foreignSources with no runnable entries", () => {
    const manifest = { entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] };
    expect(parseStudioProjectManifest(manifest)).toEqual(manifest);
    expect(parseStudioProjectManifest({ entries: [], foreignSources: [] })).toEqual({ entries: [], foreignSources: [] });
    expect(parseStudioProjectManifest({ ...manifest, name: "described-project" })).toEqual({ ...manifest, name: "described-project" });
  });

  it("control: rejects malformed foreignSources records and unsafe paths", () => {
    const record = { format: "langgraph", path: "./langgraph.json" };
    for (const foreignSources of [null, {}, "langgraph.json", [null], [[]], ["langgraph.json"], [{}],
      [{ path: record.path }], [{ format: record.format }], [{ ...record, format: "other" }], [{ ...record, extra: true }]]) {
      expect(() => parseStudioProjectManifest({ entries: [], foreignSources })).toThrow(StudioProtocolError);
    }
    for (const value of ["", " ", ".", "./", "/config.json", "../config.json", "./a/../config.json", "C:/config.json",
      "C:\\config.json", "a\\config.json", "https://example.invalid/config.json", "file:config.json", "./config\u0000.json", 7, null]) {
      expect(() => parseStudioProjectManifest({ entries: [], foreignSources: [{ ...record, path: value }] })).toThrow(StudioProtocolError);
    }
  });

  it("control: keeps legacy manifests and bridge parsing unchanged", () => {
    expect(parseStudioProjectManifest({ entries: [] })).toEqual({ entries: [] });
    const bridge = { command: ["node", "./bridge.js"], cwd: ".", env: ["SYNTHETIC_SETTING"] };
    expect(parseStudioProjectManifest({ entries: [], bridge })).toEqual({ entries: [], bridge });
    expect(() => parseStudioProjectManifest({ entries: [], bridge: { command: [] } })).toThrow(StudioProtocolError);
    expect(() => parseStudioProjectManifest({ entries: [], unknown: true })).toThrow(StudioProtocolError);
  });

  it("control: still requires an entries array", () => {
    for (const entries of [undefined, null, {}, "empty"]) {
      expect(() => parseStudioProjectManifest({ entries })).toThrow(StudioProtocolError);
    }
  });
});
