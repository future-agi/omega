import { describe, expect, it } from "vitest";
import { STUDIO_COMPONENT_SCHEMAS, validateStudioJsonSchema } from "@omega/studio-protocol";
import type { StudioEntry } from "./manifest.js";

// Structural extension deliberately compiles on the RED base, where these public fields do not exist yet.
type Display = {
  framework?: string | null; state?: "native" | "save" | "replay"; requiredEnv?: readonly string[]; optionalEnv?: readonly string[];
  interrupts?: boolean; streams?: readonly ("message" | "update" | "custom")[]; runtime?: { language: string; version: string | null; path?: string };
};
const legacy: StudioEntry = {
  id: "example", kind: "bridge", label: "Example", source: { module: "./omega.studio.json#bridge", export: "example" },
  status: "ready", loadError: null, runnable: false, default: false, fingerprint: null
};
const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const validate = (value: unknown) => validateStudioJsonSchema({ $ref: "#/components/schemas/StudioEntry" }, value, document);

describe("entry display metadata protocol", () => {
  it("StudioEntry schema accepts populated optional display metadata", () => {
    const value: StudioEntry & Display = { ...legacy, framework: "example-framework", state: "save", requiredEnv: ["DISPLAY_REQUIRED"], optionalEnv: ["DISPLAY_OPTIONAL"] };
    expect(validate(value)).toEqual([]);
  });

  it("StudioEntry schema preserves null empties and all three display tiers", () => {
    for (const state of ["native", "save", "replay"] as const) {
      const value: StudioEntry & Display = { ...legacy, framework: null, state, requiredEnv: [], optionalEnv: [] };
      expect(validate(value)).toEqual([]);
      expect(JSON.parse(JSON.stringify(value))).toEqual(value);
    }
    expect(validate({ ...legacy, framework: "" })).toEqual([]);
  });

  it("StudioEntry schema leaves legacy entries valid and metadata optional", () => {
    expect(validate(legacy)).toEqual([]);
    for (const key of ["framework", "state", "requiredEnv", "optionalEnv"]) {
      expect(STUDIO_COMPONENT_SCHEMAS.StudioEntry!.required).not.toContain(key);
      expect(legacy).not.toHaveProperty(key);
    }
  });

  it("StudioEntry schema accepts and checks what an agent process says about itself", () => {
    const pass: Array<StudioEntry & Display> = [
      { ...legacy, interrupts: true, streams: ["message", "update", "custom"], runtime: { language: "python", version: "3.12.4" } },
      { ...legacy, interrupts: false, streams: [], runtime: { language: "node", version: null } },
      { ...legacy, runtime: { language: "python", version: "3.12.4", path: ".venv/bin/python" } }
    ];
    for (const value of pass) expect(validate(value)).toEqual([]);
    for (const extra of [
      { interrupts: "yes" }, { streams: ["tokens"] }, { runtime: { language: "node" } },
      { runtime: { language: "", version: null } }, { runtime: { language: "node", version: null, path: "" } },
      { runtime: { language: "node", version: null, pid: 1 } }
    ]) expect(validate({ ...legacy, ...extra }).length).toBeGreaterThan(0);
    for (const key of ["interrupts", "streams", "runtime"]) expect(STUDIO_COMPONENT_SCHEMAS.StudioEntry!.required).not.toContain(key);
  });

  it("StudioEntry schema rejects wrong display types and unknown fields", () => {
    for (const extra of [
      { framework: 42 }, { state: "running" }, { state: null }, { requiredEnv: null },
      { requiredEnv: [42] }, { optionalEnv: "NAME" }, { optionalEnv: [null] }, { environment: { KEY: "value" } }
    ]) expect(validate({ ...legacy, ...extra }).length).toBeGreaterThan(0);
  });
});
