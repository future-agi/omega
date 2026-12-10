import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertAllowedEnumValue,
  assertAllowedEnumValues,
  assertOmegaRuntimeAdapterManifestEnums,
  createOmegaRuntimeAdapterManifest,
  EnumValueError,
  FileOmegaRuntimeAdapterRegistry,
  isEnumValueError
} from "./index.js";

describe("enum write-side admission", () => {
  it("accepts values inside the allowed set", () => {
    expect(() => assertAllowedEnumValues({
      subject: "Thing", field: "colours", values: ["red", "blue"], allowed: ["red", "blue", "green"]
    })).not.toThrow();
  });

  it("names the field, the offending value and the allowed values", () => {
    let caught: unknown;
    try {
      assertAllowedEnumValue({ subject: "Thing", field: "colour", value: "puce", allowed: ["red", "blue"] });
    } catch (error) {
      caught = error;
    }
    expect(isEnumValueError(caught)).toBe(true);
    const error = caught as EnumValueError;
    expect(error.field).toBe("colour");
    expect(error.value).toBe("puce");
    expect(error.allowed).toEqual(["red", "blue"]);
    expect(error.message).toBe('Thing colour is not supported: "puce". Allowed values: red, blue.');
  });

  it("rejects the first offending value in a list", () => {
    expect(() => assertAllowedEnumValues({
      subject: "Thing", field: "colours", values: ["red", "puce"], allowed: ["red", "blue"]
    })).toThrow(/puce/);
  });

  it("accepts an empty list", () => {
    expect(() => assertAllowedEnumValues({ subject: "Thing", field: "colours", values: [], allowed: ["red"] })).not.toThrow();
  });
});

describe("runtime adapter manifest enum admission (WA-CLI2-001)", () => {
  function manifestInput(overrides: Record<string, unknown> = {}) {
    return {
      id: "http_peer",
      name: "HTTP Peer",
      kind: "workflow_runtime",
      endpoint: "http://127.0.0.1:1/run",
      runtimeProtocols: ["a2a"],
      capabilities: ["workflow_run"],
      ...overrides
    } as any;
  }

  it("refuses a manifest whose protocol the loader would drop", () => {
    expect(() => createOmegaRuntimeAdapterManifest(manifestInput({ runtimeProtocols: ["http"] })))
      .toThrow(/runtimeProtocols is not supported: "http"\. Allowed values: omega, a2a, mcp, ag_ui, realtime, openapi, webhook, custom\./);
  });

  it("refuses an unsupported kind, modality and capability by the same rule", () => {
    expect(() => createOmegaRuntimeAdapterManifest(manifestInput({ kind: "quantum_runtime" }))).toThrow(/kind is not supported/);
    expect(() => createOmegaRuntimeAdapterManifest(manifestInput({ modalities: ["hologram"] }))).toThrow(/modalities is not supported/);
    expect(() => createOmegaRuntimeAdapterManifest(manifestInput({ capabilities: ["time_travel"] }))).toThrow(/capabilities is not supported/);
  });

  it("still accepts every supported protocol", () => {
    for (const protocol of ["omega", "a2a", "mcp", "ag_ui", "realtime", "openapi", "webhook", "custom"]) {
      expect(createOmegaRuntimeAdapterManifest(manifestInput({ runtimeProtocols: [protocol] })).runtimeProtocols).toEqual([protocol]);
    }
  });

  it("leaves a manifest that omits the optional enums alone", () => {
    expect(() => assertOmegaRuntimeAdapterManifestEnums({})).not.toThrow();
    expect(createOmegaRuntimeAdapterManifest({ id: "defaults" } as any).runtimeProtocols).toEqual(["custom"]);
  });

  it("means anything the registry saves, the registry can read back", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-adapter-protocol-"));
    try {
      const store = new FileOmegaRuntimeAdapterRegistry(path.join(dir, "adapters.json"));
      // The write is refused, so the store never holds a record it cannot load.
      await expect((async () => {
        await store.saveManifest({ manifest: createOmegaRuntimeAdapterManifest(manifestInput({ runtimeProtocols: ["http"] })) });
      })()).rejects.toThrow(EnumValueError);
      expect(await store.listManifests()).toHaveLength(0);

      await store.saveManifest({ manifest: createOmegaRuntimeAdapterManifest(manifestInput()) });
      expect(await store.listManifests()).toHaveLength(1);
      expect((await store.getManifest("http_peer"))?.manifest.runtimeProtocols).toEqual(["a2a"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
