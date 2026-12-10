import { describe, expect, it } from "vitest";

// Proto-reads: the saved-workflow name check runs through a regexp captured at load, so a later
// RegExp.prototype.test cannot admit a name outside /^[a-z][a-z0-9-]{0,47}$/.
const workflowJson = JSON.stringify({
  id: "polluted",
  name: "Polluted",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "final", kind: "output", config: { inputFrom: "input" } }
  ],
  edges: [{ id: "input-final", source: "input", target: "final" }]
});

describe("saved workflows under prototype pollution", { timeout: 120_000 }, () => {
  it("a replaced RegExp.prototype.test does not admit an invalid workflow name", async () => {
    const { loadSavedWorkflows, userWorkflowsDir } = await import("./saved-workflows.js");
    const env = { OMEGA_HOME: "/nonexistent-omega-home-proto" };
    const userDir = userWorkflowsDir(env);
    const io = {
      env,
      readDir: (dir: string) => (dir === userDir ? ["Bad_Name.workflow.json"] : []),
      readFile: () => workflowJson
    };
    const original = RegExp.prototype.test;
    RegExp.prototype.test = function (this: RegExp, value: string) {
      if (this.source === "^[a-z][a-z0-9-]{0,47}$") return true;
      return original.call(this, value);
    };
    let loaded: ReturnType<typeof loadSavedWorkflows>;
    try {
      loaded = loadSavedWorkflows("/nonexistent-omega-ws-proto", () => false, io);
    } finally {
      RegExp.prototype.test = original;
    }
    expect(loaded.accepted.map((entry) => entry.command)).toEqual([]);
    expect(loaded.notes.map((note) => note.reason)).toEqual(["invalid_name"]);
  });
});
