// A turn's export (the answer's ⋯ > Export turn): a file name in the agent's words, never an id, and the record as JSON.
import { describe, expect, it } from "vitest";
import { exportName, exportText } from "./turn-actions.js";

describe("Export turn", () => {
  it("names the file by the agent and the turn", () => {
    expect(exportName("Support", 2)).toBe("support-turn-2.json");
    expect(exportName("Research team", 1)).toBe("research-team-turn-1.json");
    expect(exportName("··", 3)).toBe("turn-turn-3.json");
  });
  it("writes the turn's record as indented JSON with a final newline", () => {
    expect(exportText({ status: "succeeded", output: "Hi" })).toBe('{\n  "status": "succeeded",\n  "output": "Hi"\n}\n');
  });
});
