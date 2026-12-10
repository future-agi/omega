import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createWhySlashCommand } from "./why-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

function parseJsonOutput(out: { readonly text: () => string }): unknown {
  const line = out.text().split("\n").find((item) => item.trim().length > 0);
  expect(line).toBeDefined();
  return JSON.parse(line!);
}

function whySurface(workflowReceipt?: ChatWorkflowTurnReceipt) {
  const out = capture();
  const counters = {
    getLastRunOutput: 0,
    getLastTraceSink: 0,
    buildHealthRef: 0
  };
  const registry = new ChatSlashRegistry<void>().register(
    createWhySlashCommand<void>({
      io: { stdout: out.stdout },
      json: false,
      getLastRunOutput: () => {
        counters.getLastRunOutput += 1;
        return undefined;
      },
      getLastTraceSink: () => {
        counters.getLastTraceSink += 1;
        return undefined;
      },
      buildHealthRef: async () => {
        counters.buildHealthRef += 1;
        return {
          protocol: "omega-chat-health/v0",
          healthId: "health-1",
          status: "ok"
        };
      },
      now: () => new Date("2026-06-19T12:00:00.000Z"),
      ...(workflowReceipt !== undefined ? { getLastWorkflowReceipt: () => workflowReceipt } : {})
    })
  );
  return { counters, out, registry };
}

describe("why chat surface", () => {
  it("rejects unexpected /why args as typed JSON without reading trace or health state", async () => {
    const surface = whySurface();

    expect(await surface.registry.dispatch("/why now --json", undefined)).toBe(true);

    expect(parseJsonOutput(surface.out)).toEqual({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: "/why now --json",
        token: "/why",
        reason: "unexpected-arguments",
        args: "now --json",
        valid: ["--json"],
        examples: ["/why --json"]
      }
    });
    expect(surface.counters).toEqual({
      getLastRunOutput: 0,
      getLastTraceSink: 0,
      buildHealthRef: 0
    });
  });

  it("rejects unexpected /blame args with the alias token before reading trace or health state", async () => {
    const surface = whySurface();

    expect(await surface.registry.dispatch("/blame now --json", undefined)).toBe(true);

    expect(parseJsonOutput(surface.out)).toEqual({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: "/blame now --json",
        token: "/blame",
        reason: "unexpected-arguments",
        args: "now --json",
        valid: ["--json"],
        examples: ["/blame --json"]
      }
    });
    expect(surface.counters).toEqual({
      getLastRunOutput: 0,
      getLastTraceSink: 0,
      buildHealthRef: 0
    });
  });

  it("preserves valid /why --json behavior through the handler path", async () => {
    const surface = whySurface();

    expect(await surface.registry.dispatch("/why --json", undefined)).toBe(true);

    expect(parseJsonOutput(surface.out)).toEqual({
      command: "why",
      error: "no_trace",
      detail: "no trace available — run a turn first",
      health: {
        protocol: "omega-chat-health/v0",
        healthId: "health-1",
        status: "ok"
      },
      sharedHealth: {
        protocol: "omega-chat-health-ref/v0",
        sourceProtocol: "omega-chat-health/v0",
        healthId: "health-1",
        status: "ok"
      }
    });
    expect(surface.counters).toEqual({
      getLastRunOutput: 1,
      getLastTraceSink: 1,
      buildHealthRef: 1
    });
  });

  it("threads workflow cockpit evidence through no-trace /why JSON and human output", async () => {
    const json = whySurface(whyWorkflowReceipt());

    expect(await json.registry.dispatch("/why --json", undefined)).toBe(true);

    expect(parseJsonOutput(json.out)).toMatchObject({
      command: "why",
      error: "no_trace",
      workflow: {
        summary: "needs setup: next action Inspect /why --json before claiming attribution readiness.",
        blocker: "needs setup: next action Inspect /why --json before claiming attribution readiness.",
        last: { available: true }
      }
    });

    const human = whySurface(whyWorkflowReceipt());
    expect(await human.registry.dispatch("/why", undefined)).toBe(true);

    expect(human.out.text()).toContain("workflow: needs setup: next action Inspect /why --json before claiming attribution readiness.");
    expect(human.out.text()).toContain("inspect=/route last --json");
  });
});

function whyWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "why attribution integration work",
      signalCount: 3,
      signals: ["why", "attribution", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-why",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /why --json before claiming attribution readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        organCoverage: {
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 1,
          capabilityMapNodeCount: 1,
          coveredNodeCount: 3,
          coveredOrgans: ["external research", "runtime organs", "capability map"],
          fullStackOrganCoverage: true
        }
      }
    }
  };
}
