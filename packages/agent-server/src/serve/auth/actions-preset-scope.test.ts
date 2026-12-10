// Presets are stamped and scoped like threads: the decision's stamp rides a preset create, and a filter scopes the preset
// lists and the by-id preset operations. Whole-chain verifyReceipts stays unscopable.
import { describe, expect, it } from "vitest";
import { serveThreadScopeOf, serveThreadStampOf } from "./actions.js";

const PRESET_LISTS = ["listPresets", "searchPresets", "countPresets"];
const PRESET_BY_ID = ["getPreset", "deletePreset", "createPresetVersion", "activatePresetVersion", "diffPresetVersions", "setDefaultPreset"];

describe("serve presets stamp and scope", () => {
  it("stamps a preset create with the allow's bounded metadata", () => {
    expect({ ...serveThreadStampOf("createPreset", { allow: true, metadata: { owner: "a" } }) }).toEqual({ owner: "a" });
    expect(serveThreadStampOf("createPreset", { allow: true, metadata: { owner: 5 as unknown as string } })).toBeNull();
    expect(serveThreadStampOf("createPreset", { allow: true })).toBeUndefined();
  });

  it("scopes the preset lists and the by-id preset operations by the allow's filter", () => {
    for (const operationId of [...PRESET_LISTS, ...PRESET_BY_ID]) {
      expect({ [operationId]: { ...serveThreadScopeOf(operationId, { allow: true, filter: { owner: "a" } }) } }).toEqual({ [operationId]: { owner: "a" } });
      expect(serveThreadScopeOf(operationId, { allow: true })).toBeUndefined();
      expect(serveThreadScopeOf(operationId, { allow: true, filter: { owner: 5 as unknown as string } })).toBeNull();
    }
  });

  it("scopes the operations that resolve a preset for a run", () => {
    for (const operationId of ["createRun", "createRunStream", "createThreadRun", "createThreadRunStream", "createRunBatch", "sendChatMessage", "rerunRun", "forkRun", "startExperiment"]) {
      expect({ [operationId]: { ...serveThreadScopeOf(operationId, { allow: true, filter: { owner: "a" } }) } }).toEqual({ [operationId]: { owner: "a" } });
    }
  });

  it("keeps the whole-chain check unscopable", () => {
    expect(serveThreadScopeOf("verifyReceipts", { allow: true, filter: { owner: "a" } })).toBeNull();
  });
});
