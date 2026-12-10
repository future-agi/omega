import { describe, expect, it } from "vitest";
import { decideOrganismWorkflowChoice } from "./organism-workflow-choice.js";
import { resolveChatWorkflowTaskTreeRoute } from "./workflow-task-tree-routing.js";

describe("workflow task-tree routing policy", () => {
  it("maps society and elastic routes to matching task-tree routes when enabled", () => {
    const choice = decideOrganismWorkflowChoice({ text: "hi" });

    expect(resolveChatWorkflowTaskTreeRoute({
      route: { routeMode: "society", source: "operator" },
      choice,
      societyRoutesViaTaskTree: true,
    })).toBe("society");
    expect(resolveChatWorkflowTaskTreeRoute({
      route: { routeMode: "elastic", source: "operator" },
      choice,
      societyRoutesViaTaskTree: true,
    })).toBe("elastic");
  });

  it("lets TUI require an organism-shaped request before diverting explicit society routes", () => {
    const simple = decideOrganismWorkflowChoice({ text: "compare three independent options" });
    const organism = decideOrganismWorkflowChoice({
      text: "wire omega chat organism through memory, tools, society, and task distribution",
      autoRoute: true,
    });

    expect(resolveChatWorkflowTaskTreeRoute({
      route: { routeMode: "elastic", source: "operator" },
      choice: simple,
      societyRoutesViaTaskTree: true,
      requireOrganismChoice: true,
    })).toBeUndefined();
    expect(resolveChatWorkflowTaskTreeRoute({
      route: { routeMode: "elastic", source: "operator" },
      choice: organism,
      societyRoutesViaTaskTree: true,
      requireOrganismChoice: true,
    })).toBe("elastic");
  });

  it("defaults organism task-tree routes to elastic while preserving explicit preferences", () => {
    const simple = decideOrganismWorkflowChoice({ text: "compare three independent options" });
    const organism = decideOrganismWorkflowChoice({
      text: "wire omega chat organism through memory, tools, society, and task distribution",
      autoRoute: true,
    });

    expect(resolveChatWorkflowTaskTreeRoute({
      route: { routeMode: "organism", source: "classifier" },
      choice: organism,
      societyRoutesViaTaskTree: true,
      requireOrganismChoice: true,
      preferredOrganismTaskTreeRoute: "elastic",
    })).toBe("elastic");
    expect(resolveChatWorkflowTaskTreeRoute({
      route: { routeMode: "organism", source: "operator" },
      choice: organism,
      societyRoutesViaTaskTree: true,
      requireOrganismChoice: true,
      preferredOrganismTaskTreeRoute: "auto",
    })).toBe("auto");
    expect(resolveChatWorkflowTaskTreeRoute({
      route: { routeMode: "organism", source: "operator" },
      choice: organism,
      societyRoutesViaTaskTree: true,
      requireOrganismChoice: true,
      preferredOrganismTaskTreeRoute: "society",
    })).toBe("society");
    expect(resolveChatWorkflowTaskTreeRoute({
      route: { routeMode: "organism", source: "classifier" },
      choice: simple,
      societyRoutesViaTaskTree: true,
      requireOrganismChoice: true,
      preferredOrganismTaskTreeRoute: "elastic",
    })).toBeUndefined();
    expect(resolveChatWorkflowTaskTreeRoute({
      route: { routeMode: "organism", source: "classifier" },
      choice: organism,
      societyRoutesViaTaskTree: true,
      requireOrganismChoice: true,
    })).toBe("elastic");
  });

  it("keeps multimodal turns out of task-tree diversion", () => {
    const organism = decideOrganismWorkflowChoice({
      text: "wire omega chat organism through memory, tools, society, and task distribution",
      autoRoute: true,
    });

    expect(resolveChatWorkflowTaskTreeRoute({
      route: { routeMode: "elastic", source: "operator" },
      choice: organism,
      societyRoutesViaTaskTree: true,
      requireOrganismChoice: true,
      multimodalInput: true,
    })).toBeUndefined();
  });
});
