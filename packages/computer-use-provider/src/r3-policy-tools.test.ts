import { describe, expect, it } from "vitest";
import { runAgent, type JsonObject, type ToolApprovalRequest, type ToolExecutionContext } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";

import type { ComputerPoint } from "./actions.js";
import { ComputerUseController } from "./controller.js";
import type { ComputerUsePolicy } from "./policy.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";
import { createComputerUseTools, OMEGA_COMPUTER_USE_TOOL_NAMES } from "./tools.js";

class PointerDesktop extends RecordingDesktop {
  async cursorPosition(): Promise<ComputerPoint> {
    return { x: 640, y: 400 };
  }
}

const context = {} as ToolExecutionContext;

function setup(options: { policy?: ComputerUsePolicy; normalized?: boolean; optOut?: boolean } = {}) {
  const desktop = new PointerDesktop();
  const controller = new ComputerUseController({ desktop, settleMs: 0, ...(options.policy !== undefined ? { policy: options.policy } : {}) });
  // Default options, except where a test passes optOut (extendedTools: false, the documented opt-out) to get the nine base tools.
  const tools = createComputerUseTools(controller, { ...(options.optOut === true ? { extendedTools: false } : {}), ...(options.normalized === true ? { coordinates: "normalized" as const } : {}) });
  const tool = (name: string) => tools.find((candidate) => candidate.name === name)!;
  return { desktop, controller, tools, tool };
}

// Left mouse down and up are on Anthropic's native wire only. Cursor position and hold key are generic tools only on a desktop
// that supports them and without the extendedTools opt-out (see tools-extended.test.ts). A call to a name that is not offered is
// refused and sends nothing to the desktop.
const NATIVE_ONLY = ["computer_cursor_position", "computer_left_mouse_down", "computer_left_mouse_up", "computer_hold_key"] as const;
const nativeOnlyArgs = (name: string): JsonObject => name === "computer_hold_key" ? { key: "a", duration: 1 } : name === "computer_cursor_position" ? {} : { x: 10, y: 20 };

describe("the generic tools leave the native-only inputs out", () => {
  it("does not list or register cursor position, mouse down and up or hold key", () => {
    const { tools, controller } = setup({ optOut: true });
    expect([...OMEGA_COMPUTER_USE_TOOL_NAMES]).toEqual([
      "computer_screenshot", "computer_click", "computer_move", "computer_drag", "computer_type",
      "computer_key", "computer_scroll", "computer_wait", "computer_open_app"
    ]);
    expect(tools.map((tool) => tool.name)).toEqual([...OMEGA_COMPUTER_USE_TOOL_NAMES]);
    for (const name of NATIVE_ONLY) {
      expect(tools.some((tool) => tool.name === name)).toBe(false);
      expect(controller.toolNames()).not.toContain(name);
      expect(controller.decideToolCall(name, nativeOnlyArgs(name))).toBeUndefined();
    }
  });

  it.each(NATIVE_ONLY)("refuses a model's %s call with no desktop input", async (name) => {
    const { desktop, controller, tools } = setup({ optOut: true });
    const model = scriptedModel({ supports: ["text", "image"], toolResultMedia: ["image"], turns: [
      { toolCalls: [{ id: "n1", name, arguments: nativeOnlyArgs(name) }] }, "done"
    ] });
    const agent = { id: "generic", name: "Generic", instructions: "Use the desktop.", model: model.id, tools: [...OMEGA_COMPUTER_USE_TOOL_NAMES] };
    const run = await runAgent(agent, "operate", { providers: [model], tools });
    expect(run.toolResults.map((result) => result.ok)).toEqual([false]);
    expect(desktop.performed).toEqual([]);
    expect(controller.record.events().some((event) => event.kind === "action")).toBe(false);
  });
});

describe("invalid input through the generic tools", () => {
  const point = { x: 12, y: 34 };
  const cases: [string, JsonObject][] = [
    ["computer_click", { x: 1280, y: 0 }],
    ["computer_click", { ...point, modifiers: ["NotAModifier"] }],
    ["computer_click", { ...point, modifiers: ["shift", "a"] }],
    ["computer_click", { ...point, clicks: 4 }],
    ["computer_scroll", { ...point, direction: "up", modifiers: "shift" }],
    ["computer_scroll", { ...point, direction: "up", amount: 21 }],
    ["computer_scroll", { x: -1, y: 0, direction: "up" }],
    ["computer_key", { keys: "Retun" }],
    ["computer_key", { keys: "ctrl+" }]
  ];

  it.each(cases)("%s %j is refused with no desktop input", async (name, args) => {
    const { desktop, tool, controller } = setup();
    await expect(tool(name).execute(args, context)).rejects.toThrow();
    expect(controller.decideToolCall(name, args)?.verdict).toBe("deny");
    expect(desktop.performed).toEqual([]);
  });

  it("refuses a normalized coordinate off the grid", async () => {
    const { desktop, tool } = setup({ normalized: true });
    await expect(tool("computer_click").execute({ x: 1000, y: 0 }, context)).rejects.toThrow(/0 to 999/);
    expect(desktop.performed).toEqual([]);
  });
});

describe("the click tool's double flag", () => {
  it("ignores an inherited double and honours an own clicks", async () => {
    const { desktop, tool } = setup();
    const args = Object.assign(Object.create({ double: false }) as JsonObject, { x: 1, y: 2, clicks: 3 });
    await tool("computer_click").execute(args, context);
    expect(desktop.performed).toEqual([{ type: "click", x: 1, y: 2, button: "left", clicks: 3 }]);
  });

  it("treats an own double: false as one click", async () => {
    const { desktop, tool } = setup();
    await expect(tool("computer_click").execute({ x: 1, y: 2, double: false, clicks: 3 }, context)).rejects.toThrow(/conflicts/);
    await tool("computer_click").execute({ x: 1, y: 2, double: false }, context);
    expect(desktop.performed).toEqual([{ type: "click", x: 1, y: 2, button: "left", clicks: 1 }]);
  });

  it("refuses a double read through a getter", async () => {
    const { desktop, tool } = setup();
    const args = { x: 1, y: 2 } as JsonObject;
    Object.defineProperty(args, "double", { enumerable: true, get: () => true });
    await expect(tool("computer_click").execute(args, context)).rejects.toThrow(/double/);
    expect(desktop.performed).toEqual([]);
  });
});

describe("the risk the runtime's approveTool sees", () => {
  it("declares the riskiest call each tool can make", () => {
    const { tool } = setup();
    const risk = (name: string) => tool(name).annotations?.risk;
    for (const name of ["computer_click", "computer_scroll", "computer_key"]) expect(risk(name)).toBe("high");
    expect(risk("computer_screenshot")).toBe("low");
    expect(setup({ policy: { risk: { move: "critical" } } }).tool("computer_move").annotations?.risk).toBe("critical");
  });

  it("is high for a system-modifier scroll, so a host that approves only low risk does not run it", async () => {
    const { desktop, tools } = setup({ policy: { approvalThreshold: "never" } });
    const requests: ToolApprovalRequest[] = [];
    const name = "computer_scroll";
    const model = scriptedModel({ supports: ["text", "image"], toolResultMedia: ["image"], turns: [
      { toolCalls: [{ id: "s1", name, arguments: { x: 10, y: 20, direction: "down", modifiers: ["super"] } }] }, "done"
    ] });
    const agent = { id: "scroll", name: "Scroll", instructions: "Use the desktop.", model: model.id, tools: [name] };
    const run = await runAgent(agent, "scroll", {
      providers: [model], tools,
      approveTool(request) { requests.push(request); return { approved: request.risk === "low", reason: "host review" }; }
    });
    expect(requests.map((request) => request.risk)).toEqual(["high"]);
    expect(run.toolResults.map((result) => result.ok)).toEqual([false]);
    expect(desktop.performed).toEqual([]);
  });
});

describe("on default options, mouse down/up and hold key without desktop support stay unregistered", () => {
  it("offers cursor position (this desktop reports it) but not mouse down/up or hold key", () => {
    const { tools, controller } = setup();
    expect(tools.map((tool) => tool.name)).toEqual([...OMEGA_COMPUTER_USE_TOOL_NAMES, "computer_cursor_position"]);
    for (const name of ["computer_left_mouse_down", "computer_left_mouse_up", "computer_hold_key"]) {
      expect(controller.toolNames()).not.toContain(name);
      expect(controller.decideToolCall(name, nativeOnlyArgs(name))).toBeUndefined();
    }
  });
});
