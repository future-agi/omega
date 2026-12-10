// The entry view says a LangGraph bridge entry takes a native state edit (`bridgeStateEdit`), by the same check the
// thread-state route makes; anything else carries no such field. In-process, no worker and no model.
import { describe, expect, it } from "vitest";
import { checkResponse, studioOpenApiDocument } from "@omega/studio-protocol";
import type { StudioProjectEntry } from "../project/types.js";
import { studioEntryView } from "./entries.js";

const NATIVE = { bridgeCheckpointReplay: "idle-root-sdk-v1", bridgeFramework: "langgraph", bridgeState: "native", bridgeStateEdit: "native-update-only-v1" };
const entry = (kind: string): StudioProjectEntry => ({ id: "graph", kind, label: "Graph", source: { module: "./omega.studio.json#bridge", export: "graph" } });
const viewOf = (kind: string, metadata: unknown, app: unknown = {}) => studioEntryView({
  executions: new Map(metadata === undefined ? [] : [["graph", { fixture: { workflow: { metadata }, ...(app === null ? {} : { app }) } }]]), defaultEntryId: null, fingerprints: new Map()
} as unknown as Parameters<typeof studioEntryView>[0], entry(kind));

describe("entry view state-edit flag", () => {
  it("GET entry carries the state-edit flag for a native-update bridge entry", () => {
    const view = viewOf("bridge", NATIVE);
    expect(Object.hasOwn(view, "bridgeStateEdit") ? (view as { bridgeStateEdit?: string }).bridgeStateEdit : undefined).toBe("native-update-only-v1");
    expect(checkResponse(studioOpenApiDocument(), "get", "/studio/v1/entries/{entryId}", 200, "application/json", JSON.stringify(view)).ok).toBe(true);
  });

  it("omits the flag for any other value, a missing capability, or no execution", () => {
    for (const metadata of [
      { ...NATIVE, bridgeStateEdit: "other" }, { ...NATIVE, bridgeStateEdit: undefined }, { ...NATIVE, bridgeCheckpointReplay: undefined },
      { ...NATIVE, bridgeFramework: "other" }, { ...NATIVE, bridgeState: "save" }, undefined, null, {}
    ]) expect(Object.hasOwn(viewOf("bridge", metadata), "bridgeStateEdit"), JSON.stringify(metadata)).toBe(false);
  });

  it("never carries the flag on a non-bridge entry, whatever its workflow metadata says", () => {
    expect(Object.hasOwn(viewOf("workflow", NATIVE), "bridgeStateEdit")).toBe(false);
    expect(Object.hasOwn(viewOf("agent", NATIVE), "bridgeStateEdit")).toBe(false);
  });

  it("no bridge app, no edit flag", () => {
    expect(Object.hasOwn(viewOf("bridge", NATIVE, null), "bridgeStateEdit")).toBe(false);
    expect(Object.hasOwn(viewOf("bridge", NATIVE, {}), "bridgeStateEdit")).toBe(true);
  });

  it("ignores an inherited flag", () => {
    expect(Object.hasOwn(viewOf("bridge", Object.create(NATIVE)), "bridgeStateEdit")).toBe(false);
  });
});

describe("entry view state-edit-continue flag", () => {
  const CAPABLE = { bridgeFramework: "langgraph", bridgeStateEditContinue: "v1" };
  const flag = (kind: string, metadata: unknown) => (viewOf(kind, metadata) as { bridgeStateEditContinue?: unknown }).bridgeStateEditContinue;

  it("the entry view carries the state-edit-continue flag for a capable bridge entry", () => {
    expect(flag("bridge", CAPABLE)).toBe(true);
    expect(flag("bridge", { ...CAPABLE, bridgeStateEditContinue: true })).toBe(true);
    expect(checkResponse(studioOpenApiDocument(), "get", "/studio/v1/entries/{entryId}", 200, "application/json", JSON.stringify(viewOf("bridge", CAPABLE))).ok).toBe(true);
  });

  it("omits it when absent, false or null, for another framework, a non-bridge entry, no execution, or an inherited field", () => {
    for (const metadata of [{ bridgeFramework: "langgraph" }, { ...CAPABLE, bridgeStateEditContinue: false }, { ...CAPABLE, bridgeStateEditContinue: null },
      { ...CAPABLE, bridgeFramework: "other" }, undefined, Object.create(CAPABLE)]) {
      expect(Object.hasOwn(viewOf("bridge", metadata), "bridgeStateEditContinue"), JSON.stringify(metadata)).toBe(false);
    }
    expect(Object.hasOwn(viewOf("workflow", CAPABLE), "bridgeStateEditContinue")).toBe(false);
  });
});
