import { describe, expect, it } from "vitest";
import { runAgent, type ContentPart, type ToolExecutionContext } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";

import { ComputerUseController } from "./controller.js";
import { createComputerUseApprovalHandler } from "./governance.js";
import type { ComputerActionApprovalRequest } from "./policy.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";
import { createComputerUseTools, OMEGA_COMPUTER_USE_TOOL_NAMES } from "./tools.js";

function context(accept = true): { context: ToolExecutionContext; media: ContentPart[] } {
  const media: ContentPart[] = [];
  const ctx = {
    emitMedia(parts: readonly ContentPart[]) {
      if (!accept) return { accepted: false as const, reason: "provider_unsupported" as const, message: "no images" };
      media.push(...parts);
      return { accepted: true as const };
    }
  } as unknown as ToolExecutionContext;
  return { context: ctx, media };
}

function setup(options: { normalized?: boolean } = {}) {
  const desktop = new RecordingDesktop();
  const controller = new ComputerUseController({ desktop, settleMs: 0 });
  const tools = createComputerUseTools(controller, options.normalized === true ? { coordinates: "normalized" } : {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return { desktop, controller, tools, tool: (name: string) => byName.get(name)! };
}

describe("createComputerUseTools", () => {
  it("offers the nine computer tools, each decided by the policy before it runs", () => {
    const { tools, controller } = setup();
    expect(tools.map((tool) => tool.name)).toEqual([...OMEGA_COMPUTER_USE_TOOL_NAMES]);
    for (const tool of tools) {
      expect(tool.annotations?.approval?.mode).toBe("always");
      expect(controller.toolNames()).toContain(tool.name);
    }
    expect(tools.find((tool) => tool.name === "computer_screenshot")?.annotations?.resultMedia).toEqual(["image"]);
    expect(tools.find((tool) => tool.name === "computer_click")?.description).toContain("1280x800");
    expect((tools.find((tool) => tool.name === "computer_open_app")?.inputSchema.properties as Record<string, { enum?: string[] }>).app?.enum).toEqual(["terminal", "editor"]);
  });

  it("returns the screenshot to the model as an image part and a small JSON result", async () => {
    const { tool } = setup();
    const { context: ctx, media } = context();
    const result = await tool("computer_screenshot").execute({}, ctx);
    expect(media).toHaveLength(1);
    expect(media[0]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(result).toEqual({
      ok: true, action: "screenshot", seq: 2, screen: "1280x800", activeWindow: "xedit",
      screenshot: { seq: 2, width: 1280, height: 800, bytes: 29 }, screenshotDeliveredAsMedia: true
    });
  });

  it("clicks, then sends the screenshot taken after the click", async () => {
    const { tool, desktop } = setup();
    const { context: ctx, media } = context();
    const result = await tool("computer_click").execute({ x: 640, y: 450, double: true }, ctx);
    expect(desktop.performed).toEqual([{ type: "click", x: 640, y: 450, button: "left", clicks: 2 }]);
    expect(result).toMatchObject({ ok: true, action: "double-click 640,450", seq: 2, screenshot: { seq: 3 } });
    expect(media).toHaveLength(1);
  });

  it("maps every tool's arguments onto one action", async () => {
    const { tool, desktop } = setup();
    const { context: ctx } = context();
    await tool("computer_move").execute({ x: 1, y: 2 }, ctx);
    await tool("computer_drag").execute({ start_x: 1, start_y: 2, end_x: 3, end_y: 4 }, ctx);
    await tool("computer_type").execute({ text: "hello" }, ctx);
    await tool("computer_key").execute({ keys: "ctrl+s" }, ctx);
    await tool("computer_scroll").execute({ x: 5, y: 6, direction: "up", amount: 2 }, ctx);
    await tool("computer_wait").execute({ ms: 5 }, ctx);
    await tool("computer_open_app").execute({ app: "editor" }, ctx);
    expect(desktop.performed).toEqual([
      { type: "move", x: 1, y: 2 },
      { type: "drag", from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, button: "left" },
      { type: "type", text: "hello" },
      { type: "key", keys: "ctrl+s" },
      { type: "scroll", x: 5, y: 6, direction: "up", amount: 2 },
      { type: "wait", ms: 5 },
      { type: "open_app", app: "editor" }
    ]);
  });

  it("scales 0-999 coordinates to pixels when the tools speak normalized coordinates", async () => {
    const { tool, desktop } = setup({ normalized: true });
    const { context: ctx } = context();
    await tool("computer_click").execute({ x: 500, y: 500 }, ctx);
    await tool("computer_click").execute({ x: 999, y: 0 }, ctx);
    expect(desktop.performed).toEqual([
      { type: "click", x: 640, y: 400, button: "left", clicks: 1 },
      { type: "click", x: 1279, y: 0, button: "left", clicks: 1 }
    ]);
    expect(tool("computer_click").description).toContain("0 to 999");
  });

  // Live 10-13: Nova Lite batched ~8 clicks a turn; after the run's 16th screenshot every later one was
  // omitted (budget_exceeded) and it went on clicking 48 times without seeing the screen.
  it("refuses further actions in a run once its screenshot budget is spent, instead of acting blind", async () => {
    const { tool, desktop } = setup();
    let left = 1;
    const ctx = (runId: string) => ({
      runId,
      emitMedia() {
        if (left <= 0) return { accepted: false as const, reason: "budget_exceeded" as const, message: "16 parts" };
        left -= 1;
        return { accepted: true as const };
      }
    }) as unknown as ToolExecutionContext;
    await tool("computer_click").execute({ x: 10, y: 10 }, ctx("run-1"));
    const last = await tool("computer_click").execute({ x: 20, y: 20 }, ctx("run-1"));
    expect(last).toMatchObject({ screenshotDeliveredAsMedia: false, screenshotMediaOmitted: "budget_exceeded" });
    await expect(tool("computer_click").execute({ x: 30, y: 30 }, ctx("run-1"))).rejects.toThrow(/screenshot budget/i);
    await expect(tool("computer_type").execute({ text: "x" }, ctx("run-1"))).rejects.toThrow(/no action was taken/i);
    expect(desktop.performed.filter((action) => action.type === "click")).toHaveLength(2);
    expect(desktop.performed.some((action) => action.type === "type")).toBe(false);
    // A new run gets its own budget, so it may act again.
    left = 1;
    await tool("computer_click").execute({ x: 40, y: 40 }, ctx("run-2"));
    expect(desktop.performed.filter((action) => action.type === "click")).toHaveLength(3);
  });

  it("reports an image the provider could not take instead of hiding it", async () => {
    const { tool } = setup();
    const { context: ctx } = context(false);
    const result = await tool("computer_screenshot").execute({}, ctx);
    expect(result).toMatchObject({ screenshotDeliveredAsMedia: false, screenshotMediaOmitted: "provider_unsupported" });
  });

  it("decides a call before it runs and refuses one off the screen", () => {
    const { controller } = setup();
    expect(controller.decideToolCall("computer_click", { x: 10, y: 10 })).toMatchObject({ verdict: "allow", risk: "medium" });
    expect(controller.decideToolCall("computer_key", { keys: "super+l" })).toMatchObject({ verdict: "ask", risk: "high" });
    expect(controller.decideToolCall("computer_click", { x: 5000, y: 10 })).toMatchObject({ verdict: "deny" });
    expect(controller.decideToolCall("computer_open_app", { app: "browser" })?.reason).toContain("'browser' is not an allowed app");
    expect(controller.decideToolCall("not_a_computer_tool", {})).toBeUndefined();
  });

  it("asks the policy's approver itself when another approveTool approved the call", async () => {
    const desktop = new RecordingDesktop();
    const asked: string[] = [];
    const controller = new ComputerUseController({
      desktop,
      settleMs: 0,
      policy: { approvalThreshold: "medium", approve: (request: ComputerActionApprovalRequest) => { asked.push(request.tool); return false; } }
    });
    const tools = createComputerUseTools(controller);
    const model = scriptedModel({
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      turns: [
        { toolCalls: [{ id: "c1", name: "computer_click", arguments: { x: 10, y: 10 } }] },
        { toolCalls: [{ id: "c2", name: "computer_key", arguments: { keys: "super+e" } }] },
        "done"
      ]
    });
    const agent = { id: "foreign-approver", name: "Foreign approver", instructions: "Use the desktop.", model: model.id, tools: tools.map((tool) => tool.name) };
    // A generic approve-everything handler, not the package's own.
    const result = await runAgent(agent, "go", { providers: [model], tools, approveTool: () => ({ approved: true }) });
    expect(result.toolResults.map((r) => `${r.name}: ${r.ok ? "ran" : `refused (${r.error})`}`)).toEqual([
      "computer_click: refused (refused by the approver)",
      "computer_key: refused (refused by the approver)"
    ]);
    expect(asked).toEqual(["computer_click", "computer_key"]);
    expect(desktop.performed).toEqual([]);
  });

  it("asks the policy's approver once when the package's approval handler decided the call", async () => {
    const desktop = new RecordingDesktop();
    const asked: string[] = [];
    const controller = new ComputerUseController({
      desktop,
      settleMs: 0,
      policy: { approvalThreshold: "medium", approve: (request: ComputerActionApprovalRequest) => { asked.push(request.tool); return true; } }
    });
    const tools = createComputerUseTools(controller);
    const model = scriptedModel({
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      turns: [{ toolCalls: [{ id: "c1", name: "computer_click", arguments: { x: 10, y: 10 } }] }, "done"]
    });
    const agent = { id: "own-approver", name: "Own approver", instructions: "Use the desktop.", model: model.id, tools: tools.map((tool) => tool.name) };
    const result = await runAgent(agent, "go", { providers: [model], tools, approveTool: createComputerUseApprovalHandler(controller) });
    expect(result.toolResults.map((r) => r.ok)).toEqual([true]);
    expect(asked).toEqual(["computer_click"]);
    expect(desktop.performed).toEqual([{ type: "click", x: 10, y: 10, button: "left", clicks: 1 }]);
  });
});
