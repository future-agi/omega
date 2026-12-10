import { describe, expect, it } from "vitest";
import { decideOrganismWorkflowChoice } from "./organism-workflow-choice.js";
import {
  applyChatWorkflowTurnSteeringToPrompt,
  chatWorkflowTurnRouteControlMessage,
  parseChatWorkflowTurnRouteControl,
  resolveChatWorkflowTurnRoute,
} from "./workflow-turn-route.js";

describe("workflow turn route", () => {
  it.each(["auto", "organism", "elastic", "society"] as const)("merges directly without changing the next %s task route", (override) => {
    const input = {
      override,
      choice: decideOrganismWorkflowChoice({ text: "Inspect memory and MCP seams, wire modules, and add acceptance tests." }),
      societyModeOn: true,
      societyAutoMode: true,
      societyElasticMode: true,
    };
    const ordinary = resolveChatWorkflowTurnRoute(input);
    const merge = resolveChatWorkflowTurnRoute({ ...input, backgroundMerge: true });
    expect(merge).toEqual({ routeMode: "direct", source: "continuation" });
    expect(chatWorkflowTurnRouteControlMessage(merge)).toBeUndefined();
    expect(applyChatWorkflowTurnSteeringToPrompt({ route: merge, text: "Review this background-lane artifact" }))
      .toBe("Review this background-lane artifact");
    expect(resolveChatWorkflowTurnRoute(input)).toEqual(ordinary);
    expect(ordinary.routeMode).not.toBe("direct");
  });

  it("promotes classifier organism choices to the organism route before society auto routing when signal auto-routing is opted in", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Inspect memory and MCP seams, wire modules, and add acceptance tests.",
      autoRoute: true,
    });

    expect(resolveChatWorkflowTurnRoute({
      override: "auto",
      choice,
      societyModeOn: false,
      societyAutoMode: true,
      societyElasticMode: false,
    })).toEqual({ routeMode: "organism", source: "classifier" });
  });

  it.each(["thanks!", "hi", "what's the progress?", "ok", "what's the status?", "where are we?", "how's it going?", "status?"])(
    "keeps a conversational or status turn direct under /workflow organism: %s",
    (text) => {
      const choice = decideOrganismWorkflowChoice({ text });
      const route = resolveChatWorkflowTurnRoute({
        override: "organism",
        text,
        choice,
        societyModeOn: false,
        societyAutoMode: false,
        societyElasticMode: false,
      });

      expect(route).toEqual({ routeMode: "direct", source: "operator" });
      expect(chatWorkflowTurnRouteControlMessage(route, choice)).toBeUndefined();
    },
  );

  // "yes"/"no"/"sure" usually answer the model's own question ("shall I apply the fix?"), so they are
  // the operator's decision on the task in flight, not small talk; /workflow organism keeps routing them.
  it.each(["yes", "no", "sure", "yep", "nope", "yeah", "yes please"])(
    "keeps an answer to the model's question on the operator route under /workflow organism: %s",
    (text) => {
      const route = resolveChatWorkflowTurnRoute({
        override: "organism",
        text,
        choice: decideOrganismWorkflowChoice({ text }),
        societyModeOn: false,
        societyAutoMode: false,
        societyElasticMode: false,
      });

      expect(route).toEqual({ routeMode: "organism", source: "operator" });
    },
  );

  it("still forces a real task through the task tree under /workflow organism", () => {
    const text = "fix the typo in the README";
    const route = resolveChatWorkflowTurnRoute({
      override: "organism",
      text,
      choice: decideOrganismWorkflowChoice({ text }),
      societyModeOn: false,
      societyAutoMode: false,
      societyElasticMode: false,
    });

    expect(route).toEqual({ routeMode: "organism", source: "operator" });
  });

  it("sends 'use the team' to the in-process society lane when one is switched on", () => {
    const text = "use the team to compare these three caching options";
    const choice = decideOrganismWorkflowChoice({ text });
    const withLane = resolveChatWorkflowTurnRoute({
      override: "auto",
      text,
      choice,
      societyModeOn: true,
      societyAutoMode: false,
      societyElasticMode: true,
    });

    expect(choice.explicitRequestKind).toBe("team");
    expect(withLane).toEqual({ routeMode: "elastic", source: "society" });
    expect(chatWorkflowTurnRouteControlMessage(withLane, choice)).toBeUndefined();
    // With no in-process lane the explicit ask still takes the governed task tree.
    expect(resolveChatWorkflowTurnRoute({
      override: "auto",
      text,
      choice,
      societyModeOn: false,
      societyAutoMode: false,
      societyElasticMode: false,
    })).toEqual({ routeMode: "organism", source: "classifier" });
    // A task-tree ask takes the task tree even with the lane on.
    const taskTree = decideOrganismWorkflowChoice({ text: "run this through the task tree" });
    expect(resolveChatWorkflowTurnRoute({
      override: "auto",
      text: "run this through the task tree",
      choice: taskTree,
      societyModeOn: true,
      societyAutoMode: false,
      societyElasticMode: true,
    })).toEqual({ routeMode: "organism", source: "classifier" });
  });

  it("keeps a signal-heavy coding turn off the organism route by default", () => {
    const choice = decideOrganismWorkflowChoice({ text: "refactor utils.py and add tests" });
    const route = resolveChatWorkflowTurnRoute({
      override: "auto",
      choice,
      societyModeOn: false,
      societyAutoMode: false,
      societyElasticMode: false,
    });

    expect(route).toEqual({ routeMode: "auto", source: "auto" });
    expect(chatWorkflowTurnRouteControlMessage(route, choice)).toBeUndefined();
  });

  it("keeps small turns on the selected auto route", () => {
    const choice = decideOrganismWorkflowChoice({ text: "hi" });

    expect(resolveChatWorkflowTurnRoute({
      override: "auto",
      choice,
      societyModeOn: false,
      societyAutoMode: true,
      societyElasticMode: false,
    })).toEqual({ routeMode: "auto", source: "auto" });
  });

  it("lets explicit operator overrides win over classifier and society flags", () => {
    const choice = decideOrganismWorkflowChoice({
      text: "Inspect memory and MCP seams, wire modules, and add acceptance tests.",
    });

    expect(resolveChatWorkflowTurnRoute({
      override: "direct",
      choice,
      societyModeOn: true,
      societyAutoMode: false,
      societyElasticMode: true,
    })).toEqual({ routeMode: "direct", source: "operator" });
  });

  it("steers auto organism turns through run_task_tree without changing non-organism routes", () => {
    const prompt = "wire the full chat organism";
    const direct = { routeMode: "direct", source: "operator" } as const;
    const organism = { routeMode: "organism", source: "classifier" } as const;

    expect(applyChatWorkflowTurnSteeringToPrompt({ route: direct, text: prompt })).toBe(prompt);
    const steered = applyChatWorkflowTurnSteeringToPrompt({ route: organism, text: prompt });
    expect(steered).toContain("workflow route decision (auto)");
    expect(steered).toContain("run_task_tree");
    expect(steered).toContain("concrete lane-shape requirements");
    expect(steered).toContain("a roadmap-workstream node and a benchmark-workstream node for run/status evidence");
    expect(steered).toContain(prompt);
  });

  it("creates a transient developer control message for organism routes", () => {
    const auto = { routeMode: "organism", source: "classifier" } as const;
    const override = { routeMode: "organism", source: "operator" } as const;
    const direct = { routeMode: "direct", source: "operator" } as const;

    expect(chatWorkflowTurnRouteControlMessage(direct)).toBeUndefined();
    expect(chatWorkflowTurnRouteControlMessage(auto)).toMatchObject({
      role: "developer",
      content: expect.stringContaining("workflow route decision (auto)"),
    });
    expect(chatWorkflowTurnRouteControlMessage(auto)?.content).toContain(
      "include the concrete implementation lane before review and final synthesis",
    );
    expect(chatWorkflowTurnRouteControlMessage(auto)?.content).toContain(
      "dedicated roadmap/component, memory, and runtime workstream nodes",
    );
    expect(parseChatWorkflowTurnRouteControl(String(chatWorkflowTurnRouteControlMessage(auto)?.content))).toMatchObject({
      workstreamContract: {
        parallelRoadmapRun: {
          roadmapNodeId: "roadmap-workstream",
          runStatusNodeId: "benchmark-workstream",
        },
        distributedSubagentWorktree: {
          workstreamFamilies: ["roadmap/component", "memory", "runtime"],
        },
      },
    });
    expect(chatWorkflowTurnRouteControlMessage(override)).toMatchObject({
      role: "developer",
      content: expect.stringContaining("workflow override (operator)"),
    });
  });
});
