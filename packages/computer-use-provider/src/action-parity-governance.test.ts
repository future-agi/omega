import { describe, expect, it } from "vitest";
import { runAgent } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";

import { ComputerUseController } from "./controller.js";
import { createComputerUseApprovalHandler } from "./governance.js";
import { runAnthropicComputerUse, type AnthropicComputerToolVersion } from "./native-anthropic.js";
import { replay } from "./native.test-support.js";
import type { ComputerActionApprovalRequest } from "./policy.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { RecordingDesktop, TEST_PNG } from "./test-desktop.test-support.js";
import { createComputerUseTools } from "./tools.js";

// Fake only the sandbox transport. Cursor observations must come from the desktop, not the
// adapter's last requested coordinate or its screen-center fallback.
function sandbox() {
  const actions: string[][] = [];
  const exec: SandboxExec = async (command, args) => {
    let output = "";
    if (command === "xdotool") {
      if (args[0] === "getdisplaygeometry") output = "1280 800\n";
      else if (args[0] === "getactivewindow") output = "editor\n";
      else {
        actions.push([...args]);
        if (args[0] === "getmouselocation") {
          output = args.includes("--shell") ? "X=817\nY=236\nSCREEN=0\nWINDOW=42\n" : "x:817 y:236 screen:0 window:42\n";
        }
      }
    } else if (command !== "scrot" && command !== "cat") {
      throw new Error(`unexpected fake sandbox command ${command}`);
    }
    return { exitCode: 0, stderr: "", stdout: command === "cat" ? TEST_PNG : new TextEncoder().encode(output) };
  };
  return { actions, desktop: new SandboxComputerDesktop({ exec }) };
}

const reply = (stop_reason: string, content: unknown[]) => ({ request: {}, status: 200, response: { stop_reason, content } });
const use = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, input, toolset_name: "computer" });
const done = reply("end_turn", []);
const cases = [
  { name: "cursor_position", input: {}, action: { type: "cursor_position" } },
  { name: "left_mouse_down", input: {}, action: { type: "left_mouse_down" } },
  { name: "left_mouse_up", input: {}, action: { type: "left_mouse_up" } },
  { name: "hold_key", input: { text: "a", duration: 0.001 }, action: { type: "hold_key", key: "a", duration: 0.001 } },
  { name: "left_click", input: { coordinate: [10, 20], text: "shift" }, action: { type: "click", x: 10, y: 20, clicks: 1, modifiers: ["shift"] } },
  { name: "scroll", input: { coordinate: [10, 20], text: "shift", scroll_direction: "up", scroll_amount: 2 }, action: { type: "scroll", x: 10, y: 20, direction: "up", amount: 2, modifiers: ["shift"] } },
  { name: "triple_click", input: { coordinate: [10, 20] }, action: { type: "click", x: 10, y: 20, clicks: 3 } }
];

describe("action parity through the governed executor", () => {
  it.each(cases)("asks before $name and ties the refusal and execution to their session events", async ({ name, input, action }) => {
    const { desktop, actions } = sandbox();
    const requests: ComputerActionApprovalRequest[] = [];
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy: {
      approvalThreshold: "low",
      approve(request) {
        if (request.action.type === "screenshot") return true; // Native error feedback takes a screenshot.
        expect(actions).toEqual([]); // Neither the refusal nor the pending approval may touch the pointer/keys.
        requests.push(request);
        return requests.length === 2 || { approved: false, reason: "operator declined" };
      }
    } });
    const wire = replay([reply("tool_use", [use("no", name, input)]), reply("tool_use", [use("yes", name, input)]), done]);
    const run = await runAnthropicComputerUse({ controller, model: "fixture", apiKey: "unused", task: "operate", fetch: wire.fetch });
    const tool = `anthropic.${name}`;
    expect(requests).toMatchObject([{ tool, action }, { tool, action }]);
    expect(actions.length).toBeGreaterThan(0);
    expect(run.calls).toMatchObject([
      { name, outcome: { ok: false, error: "operator declined", seqs: [] } },
      { name, outcome: { ok: true } }
    ]);
    const events = controller.record.events().filter(event => event.kind.startsWith("action"));
    expect(events).toMatchObject([
      { kind: "action.refused", tool, action, risk: requests[0]!.risk, detail: "operator declined" },
      { kind: "action", tool, action, risk: requests[1]!.risk }
    ]);
    expect(events[0]!.seq).toBeLessThan(events[1]!.seq);
    expect(run.calls[1]!.outcome.seqs).toEqual([events[1]!.seq]);
  });

  it.each<AnthropicComputerToolVersion>(["computer_toolset_20260801", "computer_20251124"])("returns the desktop-reported pointer in the %s tool result", async version => {
    const { desktop, actions } = sandbox();
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const block = (name: string, input: Record<string, unknown>) => version === "computer_toolset_20260801"
      ? use(name, name, input) : { type: "tool_use", id: name, name: "computer", input: { action: name, ...input } };
    const wire = replay([reply("tool_use", [block("mouse_move", { coordinate: [11, 22] }), block("cursor_position", {})]), done]);
    const run = await runAnthropicComputerUse({ controller, model: "fixture", apiKey: "unused", task: "locate the cursor", fetch: wire.fetch, version });
    expect(run.calls.map(call => call.outcome.ok)).toEqual([true, true]);
    expect(actions.filter(([cmd]) => cmd === "getmouselocation")).toHaveLength(2); // + the one pointer read: the point is unknown at boot
    const body = wire.sent[1]!.body as { messages: { content: { tool_use_id: string; content: string | { type: string; text?: string }[] }[] }[] };
    const result = body.messages.at(-1)!.content.find(part => part.tool_use_id === "cursor_position")!;
    const text = typeof result.content === "string" ? result.content : result.content.filter(part => part.type === "text").map(part => part.text).join(" ");
    expect(text).toMatch(/\b817\b[\s\S]*\b236\b/);
  });

  it("shows all three clicks to the generic approval handler and records what was approved", async () => {
    const desktop = new RecordingDesktop();
    const requests: ComputerActionApprovalRequest[] = [];
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy: {
      approvalThreshold: "medium", approve(request) { requests.push(request); return requests.length === 2; }
    } });
    const tools = createComputerUseTools(controller);
    const name = "computer_click";
    const args = { x: 31, y: 47, clicks: 3 };
    const model = scriptedModel({ supports: ["text", "image"], toolResultMedia: ["image"], turns: [
      { toolCalls: [{ id: "declined", name, arguments: args }] }, { toolCalls: [{ id: "approved", name, arguments: args }] }, "done"
    ] });
    const agent = { id: "triple", name: "Triple click", instructions: "Use the desktop.", model: model.id, tools: [name] };
    const run = await runAgent(agent, "click", { providers: [model], tools, approveTool: createComputerUseApprovalHandler(controller) });
    const action = { type: "click", x: 31, y: 47, button: "left", clicks: 3 };
    expect(requests).toMatchObject([{ tool: name, action }, { tool: name, action }]);
    expect(run.toolResults.map(result => result.ok)).toEqual([false, true]);
    expect(desktop.performed).toEqual([action]);
    expect(controller.record.events().filter(event => event.tool === name && event.kind.startsWith("action"))).toMatchObject([
      { kind: "action.refused", action }, { kind: "action", action }
    ]);
  });
});
