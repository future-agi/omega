import { describe, expect, it } from "vitest";
import { RUN_CONTROL_SCHEMA, studioRunControlActor, studioRunRecordStatus } from "./index.js";

describe("run control on the Studio wire", () => {
  it("re-exports the core model", () => { expect(RUN_CONTROL_SCHEMA).toBe("omega.run-control/v1"); });
  it("derives the actor from the server's receipt actor, never a body", () => {
    expect(studioRunControlActor("local")).toEqual({ kind: "user", display: "you" });
    expect(studioRunControlActor("token")).toEqual({ kind: "operator", display: "operator key" });
    expect(studioRunControlActor("user:u_1", "Nikhil")).toEqual({ kind: "user", display: "Nikhil", id: "u_1" });
    expect(studioRunControlActor("user:channel:slack:T1:U42")).toEqual({ kind: "user", display: "U42 in Slack", id: "channel:slack:T1:U42" });
    expect(studioRunControlActor("revision-control:omega deploy")).toEqual({ kind: "operator", display: "omega deploy" });
    expect(studioRunControlActor("service", "Platform service")).toEqual({ kind: "operator", display: "Future AGI operator", role: "Future AGI operator" });
    expect(studioRunControlActor("dispatch:planner")).toEqual({ kind: "agent", display: "planner", id: "dispatch:planner" });
  });
  it("reads Studio statuses as run-record statuses", () => {
    expect(studioRunRecordStatus("cancelled")).toBe("stopped");
    expect(studioRunRecordStatus("succeeded")).toBe("done");
    expect(studioRunRecordStatus("waiting")).toBe("waiting_approval");
    expect(studioRunRecordStatus("failed", true)).toBe("refused");
    expect(studioRunRecordStatus("paused")).toBe("paused");
  });
});
