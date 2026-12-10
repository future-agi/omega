import { describe, expect, it } from "vitest";
import { bridgeWorkflow } from "./kind.js";
import { parseDescription } from "./protocol.js";

const description = (entry: Record<string, unknown>) => ({ protocol: "omega-bridge/1", agent: { language: "python", version: null },
  entries: [{ id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: [], interrupts: true, requiredEnv: [], ...entry }] });

describe("explicit native state-edit capability", () => {
  it("R24R2-STATE-EDIT-DESCRIBE retains the explicit contract in the executable envelope", () => {
    const entry = parseDescription(description({ checkpointReplay: "idle-root-sdk-v1", stateEdit: "native-update-only-v1" })).entries[0]!;
    expect(entry).toHaveProperty("stateEdit", "native-update-only-v1");
    expect(bridgeWorkflow(entry).metadata).toMatchObject({ bridgeStateEdit: "native-update-only-v1" });
    const replayOnly = parseDescription(description({ checkpointReplay: "idle-root-sdk-v1" })).entries[0]!;
    expect(replayOnly).not.toHaveProperty("stateEdit");
    expect(bridgeWorkflow(replayOnly).metadata).not.toHaveProperty("bridgeStateEdit");
  });

  it("R24R2-STATE-EDIT-VERSION refuses unknown capability contracts", () => {
    for (const stateEdit of ["future-v2", true, null, {}, ""]) {
      expect(() => parseDescription(description({ stateEdit }))).toThrow("unsupported stateEdit capability");
    }
  });
});
