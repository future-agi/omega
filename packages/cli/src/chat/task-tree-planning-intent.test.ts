import { describe, expect, it } from "vitest";
import {
  formatOrganismEntryWorkstreamContractSummary,
  organismEntryWorkstreamContract,
  organismEntryWorkstreamPromptLines,
  parseOrganismEntryWorkstreamContract,
  parseTaskTreePlanningIntent,
  taskTreePlanningIntentPromptLines,
} from "./task-tree-planning-intent.js";

describe("task-tree planning intent", () => {
  it("parses only known planning intent values", () => {
    expect(parseTaskTreePlanningIntent("auto")).toBe("auto");
    expect(parseTaskTreePlanningIntent("organism_entry")).toBe("organism_entry");
    expect(parseTaskTreePlanningIntent("society")).toBeUndefined();
    expect(parseTaskTreePlanningIntent(undefined)).toBeUndefined();
  });

  it("keeps organism-entry prompt rules concrete and workstream-aware", () => {
    const prompt = taskTreePlanningIntentPromptLines("organism_entry").join("\n");
    const workstreamPrompt = organismEntryWorkstreamPromptLines().join("\n");
    const contract = organismEntryWorkstreamContract();

    expect(prompt).toContain("Planning intent: deterministic organism entry.");
    expect(prompt).toContain("explicit organism-entry routing is already the escalation decision");
    expect(prompt).toContain(workstreamPrompt);
    expect(prompt).toContain("include the concrete implementation lane before review and final synthesis");
    expect(prompt).toContain("a roadmap-workstream node and a benchmark-workstream node for run/status evidence");
    expect(prompt).toContain("dedicated roadmap/component, memory, and runtime workstream nodes");
    expect(prompt).toContain("not benchmark-specific decomposition modules");
    expect(parseOrganismEntryWorkstreamContract(contract)).toEqual(contract);
    expect(formatOrganismEntryWorkstreamContractSummary(contract)).toContain(
      "roadmap-workstream+benchmark-workstream",
    );
  });

  it("omits organism-entry guidance for ordinary planner turns", () => {
    expect(taskTreePlanningIntentPromptLines()).toEqual([]);
    expect(taskTreePlanningIntentPromptLines("auto")).toEqual([]);
  });
});
