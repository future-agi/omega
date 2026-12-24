import { describe, expect, it } from "vitest";
import { runForgeStatus } from "./forge-surface.js";
import type { ChatCommandIo } from "./types.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { io: ChatCommandIo; text: () => string } {
  const buffer: string[] = [];
  return {
    io: { stdout: { write: (v: string) => (buffer.push(v), true) } },
    text: () => buffer.join("")
  };
}

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "runtime tool-forge work",
      signalCount: 3,
      signals: ["forge", "runtime organs", "tools"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-forge",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /forge --json before claiming runtime tool-forge integration."]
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

describe("/forge status", () => {
  it("reports ENABLED with the forge tools the runtime registered when forge is on", () => {
    const out = capture();
    runForgeStatus({ io: out.io, json: false, forgeEnabled: true, forgeTools: ["forge_tool", "improve_tool"] });
    expect(out.text()).toContain("Tool forge: ENABLED");
    expect(out.text()).toContain("forge_tool");
    expect(out.text()).toContain("improve_tool");
  });

  it("lists no improve_tool when the runtime registered forge_tool alone (a forge that cannot repair), or when told nothing", () => {
    for (const forgeTools of [["forge_tool"], undefined]) {
      const human = capture();
      runForgeStatus({ io: human.io, json: false, forgeEnabled: true, ...(forgeTools !== undefined ? { forgeTools } : {}) });
      expect(human.text()).toContain("forge_tool");
      expect(human.text()).not.toContain("improve_tool");
      const json = capture();
      runForgeStatus({ io: json.io, json: true, forgeEnabled: true, ...(forgeTools !== undefined ? { forgeTools } : {}) });
      expect((JSON.parse(json.text().trim()) as { forge: { tools: string[] } }).forge.tools).toEqual(["forge_tool"]);
    }
  });

  it("reports disabled with how-to-enable when forge is off", () => {
    const out = capture();
    runForgeStatus({ io: out.io, json: false, forgeEnabled: false });
    expect(out.text()).toContain("forge_tool: off; 0 saved tools loaded");
    expect(out.text()).not.toContain("disabled");
    expect(out.text()).toContain("--forge-tools");
  });

  it("emits a json receipt reflecting enabled state and tools", () => {
    const on = capture();
    runForgeStatus({ io: on.io, json: true, forgeEnabled: true });
    const parsedOn = JSON.parse(on.text().trim()) as { forge: { enabled: boolean; tools: string[]; howToEnable: string | null } };
    expect(parsedOn.forge.enabled).toBe(true);
    expect(parsedOn.forge.tools).toContain("forge_tool");
    expect(parsedOn.forge.howToEnable).toBeNull();

    const off = capture();
    runForgeStatus({ io: off.io, json: true, forgeEnabled: false });
    const parsedOff = JSON.parse(off.text().trim()) as { forge: { enabled: boolean; tools: string[]; howToEnable: string | null } };
    expect(parsedOff.forge.enabled).toBe(false);
    expect(parsedOff.forge.tools).toEqual([]);
    expect(parsedOff.forge.howToEnable).toContain("--forge-tools");
  });

  it("threads latest workflow cockpit evidence into json and human status", () => {
    const out = capture();
    runForgeStatus({
      io: out.io,
      json: true,
      forgeEnabled: true,
      getLastWorkflowReceipt: workflowReceipt
    });
    const parsed = JSON.parse(out.text().trim()) as {
      forge: {
        workflow: {
          summary: string;
          blocker?: string;
          inspect: string;
          control: string;
          last: {
            available: boolean;
            summary: readonly string[];
          };
        };
      };
    };

    expect(parsed.forge.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /forge --json before claiming runtime tool-forge integration.",
      blocker: "needs setup: next action Inspect /forge --json before claiming runtime tool-forge integration.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    });
    expect(parsed.forge.workflow.last.summary).toEqual(expect.arrayContaining([
      "organism-status: called yes; ok no; full capability no; status organs yes; three lanes yes; next action Inspect /forge --json before claiming runtime tool-forge integration.",
      "organs: external research 1; runtime organs 1; capability map 1; covered 3; full-stack organs yes"
    ]));

    const human = capture();
    runForgeStatus({
      io: human.io,
      json: false,
      forgeEnabled: false,
      getLastWorkflowReceipt: workflowReceipt
    });

    expect(human.text()).toContain("Workflow: needs setup: next action Inspect /forge --json before claiming runtime tool-forge integration.");
    expect(human.text()).toContain("inspect=/route last --json");
    expect(human.text()).toContain("forge_tool: off; 0 saved tools loaded");
  });
});


// F7-R2: a prototype cannot classify an unannotated runtime tool as forged.
it.each(["value", "accessor"] as const)("F7-R2 forge display rejects inherited annotations (%s)", (mode) => {
  const absent = { name: "ordinary", description: "ordinary", inputSchema: {}, execute: () => "ok" };
  const declared = { ...absent, name: "declared", annotations: { metadata: { forged: true } } };
  const render = () => {
    const output = capture();
    runForgeStatus({ io: output.io, json: true, forgeEnabled: false, app: { runtime: { tools: { list: () => [absent, declared] } } } });
    return JSON.parse(output.text()).forge.loadedTools;
  };
  expect(render()).toEqual(["declared"]);
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, "annotations");
  let reads = 0;
  let answer: unknown;
  try {
    Object.defineProperty(Object.prototype, "annotations", mode === "value"
      ? { configurable: true, writable: true, value: { metadata: { forged: true } } }
      : { configurable: true, get: () => { reads += 1; return { metadata: { forged: true } }; } });
    answer = render();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(Object.prototype, "annotations");
    else Object.defineProperty(Object.prototype, "annotations", previous);
  }
  expect(answer).toEqual(["declared"]);
  expect(reads).toBe(0);
});

describe("/forge arguments", () => {
  it("refuses an unknown argument instead of printing the status", () => {
    const human = capture();
    runForgeStatus({ io: human.io, json: false, forgeEnabled: true }, "/forge zzbogus");
    expect(human.text()).toContain("Command not run: /forge only accepts --json.");
    expect(human.text()).toContain("Extra arguments: zzbogus");
    const json = capture();
    runForgeStatus({ io: json.io, json: false, forgeEnabled: true }, "/forge zzbogus --json");
    expect(JSON.parse(json.text())).toMatchObject({ commandError: { token: "/forge", reason: "unexpected-arguments", args: "zzbogus" } });
  });
});

