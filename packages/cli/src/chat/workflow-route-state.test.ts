import { describe, expect, it } from "vitest";
import {
  createChatWorkflowRouteState,
  type ChatWorkflowRouteStateChange,
} from "./workflow-route-state.js";

describe("workflow route state", () => {
  it("stores the current workflow override and emits society routing flags on changes", () => {
    const changes: ChatWorkflowRouteStateChange[] = [];
    const state = createChatWorkflowRouteState({
      onChange: (change) => changes.push(change),
    });

    expect(state.getMode()).toBe("auto");

    const elastic = state.setMode("elastic");
    expect(state.getMode()).toBe("elastic");
    expect(elastic.societyRouting).toEqual({
      societyModeOn: true,
      societyAutoMode: false,
      societyElasticMode: true,
    });

    // Reset is `/workflow auto`: the shipped launch default, no society lane (it used to re-arm
    // society auto + elastic, which routed ordinary tasks to a read-only team — sweep flow f0027).
    const reset = state.reset();
    expect(state.getMode()).toBe("auto");
    expect(reset.societyRouting).toEqual({
      societyModeOn: false,
      societyAutoMode: false,
      societyElasticMode: false,
    });
    expect(changes.map((change) => change.mode)).toEqual(["elastic", "auto"]);
  });
});
