import { describe, expect, it } from "vitest";
import {
  CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER,
  applyChatWorkflowRouteOverrideToPrompt,
  describeChatWorkflowRouteOverride,
  parseChatWorkflowRouteOverride,
  resolveChatWorkflowRouteMode,
  workflowOverrideSocietyRouting,
} from "./workflow-route-override.js";

describe("workflow route override", () => {
  it("parses canonical modes and common aliases", () => {
    expect(parseChatWorkflowRouteOverride("auto")).toBe("auto");
    expect(parseChatWorkflowRouteOverride("single-agent")).toBe("direct");
    expect(parseChatWorkflowRouteOverride("run_task_tree")).toBe("organism");
    expect(parseChatWorkflowRouteOverride("fork-join")).toBe("elastic");
    expect(parseChatWorkflowRouteOverride("multi-agent")).toBe("elastic");
    expect(parseChatWorkflowRouteOverride("team")).toBe("elastic");
    expect(parseChatWorkflowRouteOverride("fixed-society")).toBe("society");
    expect(parseChatWorkflowRouteOverride("unknown")).toBeUndefined();
  });

  it("keeps elastic first in discovery while preserving fixed society as an explicit mode", () => {
    expect(CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER).toEqual([
      "elastic",
      "auto",
      "direct",
      "organism",
      "society",
    ]);
    expect(describeChatWorkflowRouteOverride("elastic")).toContain("recommended adaptive team route");
    expect(describeChatWorkflowRouteOverride("auto")).toContain("the model starts agents when you ask for them");
    expect(describeChatWorkflowRouteOverride("auto")).toContain("OMEGA_CHAT_ORGANISM_AUTO=1");
    expect(describeChatWorkflowRouteOverride("organism")).toContain("its society steps run as an elastic team");
    expect(describeChatWorkflowRouteOverride("society")).toContain("fixed-society route");
  });

  it("maps workflow modes to society routing flags", () => {
    // `auto` is the shipped launch default (live-controller resolveDefaultSocietyRouting): no society
    // lane. It used to arm society auto + elastic, so `/workflow auto` sent ordinary tasks to a
    // read-only elastic team while its receipt said "answers directly" (sweep flows f0027/f0012/f0007).
    expect(workflowOverrideSocietyRouting("auto")).toEqual({
      societyModeOn: false,
      societyAutoMode: false,
      societyElasticMode: false,
    });
    expect(workflowOverrideSocietyRouting("organism")).toEqual({
      societyModeOn: false,
      societyAutoMode: false,
      societyElasticMode: false,
    });
    expect(workflowOverrideSocietyRouting("elastic")).toEqual({
      societyModeOn: true,
      societyAutoMode: false,
      societyElasticMode: true,
    });
  });

  it("derives the effective route from explicit society flags only when the override is auto", () => {
    expect(resolveChatWorkflowRouteMode({
      override: "auto",
      societyModeOn: false,
      societyAutoMode: true,
      societyElasticMode: true,
    })).toBe("auto");
    expect(resolveChatWorkflowRouteMode({
      override: "auto",
      societyModeOn: false,
      societyAutoMode: false,
      societyElasticMode: true,
    })).toBe("elastic");
    expect(resolveChatWorkflowRouteMode({
      override: "auto",
      societyModeOn: true,
      societyAutoMode: false,
      societyElasticMode: false,
    })).toBe("society");
    expect(resolveChatWorkflowRouteMode({
      override: "direct",
      societyModeOn: true,
      societyAutoMode: false,
      societyElasticMode: true,
    })).toBe("direct");
  });

  it("adds a transient run_task_tree hint only for the organism override", () => {
    const prompt = "wire the chat organism";
    expect(applyChatWorkflowRouteOverrideToPrompt({ mode: "direct", text: prompt })).toBe(prompt);
    const wrapped = applyChatWorkflowRouteOverrideToPrompt({ mode: "organism", text: prompt });
    expect(wrapped).toContain("Omega workflow override (operator)");
    expect(wrapped).toContain("run_task_tree");
    expect(wrapped).toContain("concrete lane-shape requirements");
    expect(wrapped).toContain("include the concrete implementation lane before review and final synthesis");
    expect(wrapped).toContain("a roadmap-workstream node and a benchmark-workstream node for run/status evidence");
    expect(wrapped).toContain("dedicated roadmap/component, memory, and runtime workstream nodes");
    expect(wrapped).toContain(prompt);
  });
});
