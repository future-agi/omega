import { describe, expect, it } from "vitest";
import { runAgent, type JsonObject } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";

import { parseComputerAction, type ComputerAction, type ComputerPoint } from "./actions.js";
import { ComputerUseController } from "./controller.js";
import { createComputerUseApprovalHandler, createComputerUseAuthorizer } from "./governance.js";
import { runAnthropicComputerUse } from "./native-anthropic.js";
import { runOpenAIComputerUse } from "./native-openai.js";
import { replay } from "./native.test-support.js";
import {
  computerActionRisk,
  decideComputerAction,
  type ComputerActionApprovalRequest,
  type ComputerUsePolicy
} from "./policy.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";
import { createComputerUseTools } from "./tools.js";

// Lens 4444 / 4445 (r4): the policy decisions the r3 tests left unproven, through the policy itself and every entry point.

class PointerDesktop extends RecordingDesktop {
  async cursorPosition(): Promise<ComputerPoint> {
    // Away from where the tests' normalized (500,500) lands (640,400), so a scroll that fell back to the pointer shows (lens-5359 P3-1).
    return { x: 10, y: 10 };
  }
}

const screen = { width: 1280, height: 800 };
const decide = (action: ComputerAction, policy: ComputerUsePolicy) => decideComputerAction({ action, policy, takeoverActive: false, desktopApps: [] });

const ok = (response: unknown) => ({ request: {}, status: 200, response });
const anthropicReply = (stop: string, content: unknown[]) => ok({ stop_reason: stop, content });
const use = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, toolset_name: "computer", input });
const openaiCall = (id: string, actions: unknown[]) => ok({ id, output: [{ type: "computer_call", call_id: `call_${id}`, actions }] });
const openaiDone = ok({ id: "done", output: [{ type: "message", content: [{ type: "output_text", text: "done" }] }] });
const actionEvents = (controller: ComputerUseController) => controller.record.events().filter((event) => event.kind.startsWith("action"));

/** A policy whose approver records what it is shown (screenshots aside) and answers from `answers`, in order. */
function approving(answers: boolean[], extra: ComputerUsePolicy = {}) {
  const requests: ComputerActionApprovalRequest[] = [];
  const policy: ComputerUsePolicy = {
    approvalThreshold: "low",
    ...extra,
    approve(request) {
      if (request.action.type === "screenshot") return true;
      requests.push(request);
      return answers[requests.length - 1] ?? false;
    }
  };
  return { requests, policy };
}

const click: ComputerAction = { type: "click", x: 1, y: 2, button: "left", clicks: 1 };
const shiftClick: ComputerAction = { ...click, modifiers: ["shift"] };
const ctrlDoubleClick: ComputerAction = { ...click, clicks: 2, modifiers: ["ctrl"] };
const superClick: ComputerAction = { ...click, modifiers: ["super"] };
const scroll: ComputerAction = { type: "scroll", x: 1, y: 2, direction: "down", amount: 1 };
const shiftScroll: ComputerAction = { ...scroll, modifiers: ["shift"] };
const hold: ComputerAction = { type: "hold_key", key: "a", duration: 1 };
const down: ComputerAction = { type: "left_mouse_down" };
const up: ComputerAction = { type: "left_mouse_up", x: 1, y: 2 };

describe("modifier-held clicks fall under the key family (lens 4445 P2-1)", () => {
  it("a key denial denies a modified click and double click, and leaves the plain click alone", () => {
    for (const action of [shiftClick, ctrlDoubleClick]) {
      expect(decide(action, { deniedActions: ["key"] })).toMatchObject({ verdict: "deny", reason: "'key' actions are not allowed by this policy" });
    }
    expect(decide(click, { deniedActions: ["key"] }).verdict).toBe("allow");
    expect(decide({ ...click, clicks: 2 }, { deniedActions: ["key"] }).verdict).toBe("allow");
  });

  it("a key risk is a floor for a modified click, and a system modifier reaches high", () => {
    expect(computerActionRisk(shiftClick, { risk: { key: "critical", click: "low" } })).toBe("critical");
    expect(computerActionRisk(ctrlDoubleClick, { risk: { key: "critical", click: "low" } })).toBe("critical");
    expect(computerActionRisk(click, { risk: { key: "critical", click: "low" } })).toBe("low");
    expect(computerActionRisk(superClick)).toBe("high");
    expect(computerActionRisk({ ...superClick, modifiers: ["Super_L"] })).toBe("high");
    expect(computerActionRisk(shiftClick)).toBe("medium");
    expect(decide(superClick, {}).verdict).toBe("ask");
    expect(decide(shiftClick, {}).verdict).toBe("allow");
  });
});

describe("a modified scroll keeps the scroll override (lens 4445 P2-2)", () => {
  it("rates a modified scroll at least the scroll override", () => {
    expect(computerActionRisk(shiftScroll, { risk: { scroll: "critical" } })).toBe("critical");
    expect(computerActionRisk(shiftScroll, { risk: { scroll: "critical", key: "low" } })).toBe("critical");
    expect(computerActionRisk(shiftScroll, { risk: { key: "high", scroll: "low" } })).toBe("high");
    expect(computerActionRisk(scroll, { risk: { key: "critical" } })).toBe("low");
  });
});

describe("hold_key key names (lens 4445 P2-4)", () => {
  it("refuses a bogus name and canonicalizes aliases", () => {
    for (const key of ["Retun", "Escpe", "NotAKeyName", "ctrl+a", ""]) {
      expect(() => parseComputerAction({ type: "hold_key", key, duration: 1 }, screen)).toThrow("key must be a single known key such as a, F5, Return or Control_R");
    }
    const held = (key: string) => parseComputerAction({ type: "hold_key", key, duration: 1 }, screen);
    expect(held("ESC")).toEqual({ type: "hold_key", key: "Escape", duration: 1 });
    expect(held("enter")).toEqual({ type: "hold_key", key: "Return", duration: 1 });
    expect(held("cmd")).toEqual({ type: "hold_key", key: "super", duration: 1 });
    expect(held("CONTROL")).toEqual({ type: "hold_key", key: "ctrl", duration: 1 });
    expect(held("super_l")).toEqual({ type: "hold_key", key: "Super_L", duration: 1 });
  });

  it("gives a held super, however it is spelled, the system-key risk floor", () => {
    for (const key of ["cmd", "Meta", "win", "SUPER", "super_r", "Hyper_L"]) {
      const action = parseComputerAction({ type: "hold_key", key, duration: 1 }, screen);
      expect(computerActionRisk(action)).toBe("high");
      expect(decide(action, {}).verdict).toBe("ask");
    }
    for (const key of ["a", "shift", "ESC", "ctrl"]) {
      expect(computerActionRisk(parseComputerAction({ type: "hold_key", key, duration: 1 }, screen))).toBe("medium");
    }
  });
});

describe("risk and denial across families (lens 4445 P3-5..P3-7)", () => {
  it("applies both covering families to a button press and release", () => {
    expect(computerActionRisk(down, { risk: { drag: "critical" } })).toBe("critical");
    expect(computerActionRisk(up, { risk: { click: "critical" } })).toBe("critical");
    // Each of the two families covers both the press and the release (lens-5359 P3-2).
    expect(computerActionRisk(down, { risk: { click: "critical" } })).toBe("critical");
    expect(computerActionRisk(up, { risk: { drag: "critical" } })).toBe("critical");
    expect(computerActionRisk(hold, { risk: { hold_key: "critical" } })).toBe("critical");
  });

  it("denies a button press and release when either covering family is denied (lens-5359 P3-3)", () => {
    for (const family of ["click", "drag"] as const) {
      for (const action of [down, up]) expect(decide(action, { deniedActions: [family] }).verdict).toBe("deny");
    }
  });

  it("does not deny across unrelated families", () => {
    expect(decide(hold, { deniedActions: ["click"] }).verdict).toBe("allow");
    for (const action of [down, up]) expect(decide(action, { deniedActions: ["key", "scroll", "type"] }).verdict).toBe("allow");
    expect(decide(click, { deniedActions: ["key"] }).verdict).toBe("allow");
  });
});

// --- Anthropic loop under a legacy risk map ----------------------------------------------------------

async function runAnthropic(policy: ComputerUsePolicy, calls: [string, Record<string, unknown>][]) {
  const desktop = new PointerDesktop();
  const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
  const wire = replay([...calls.map(([name, input], index) => anthropicReply("tool_use", [use(`c${index}`, name, input)])), anthropicReply("end_turn", [])]);
  const run = await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
  return { desktop, controller, run };
}

describe("Anthropic loop: a legacy risk map above a high threshold (lens 4444 P2-3)", () => {
  const legacy: ComputerUsePolicy = { risk: { key: "critical" }, approvalThreshold: "high" };

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["hold_key", { text: "a", duration: 1 }, { type: "hold_key", key: "a", duration: 1 }],
    ["left_click", { coordinate: [1, 2], text: "ctrl" }, { type: "click", x: 1, y: 2, button: "left", clicks: 1, modifiers: ["ctrl"] }],
    ["scroll", { coordinate: [1, 2], scroll_direction: "up", text: "shift" }, { type: "scroll", x: 1, y: 2, direction: "up", amount: 3, modifiers: ["shift"] }]
  ])("%s %j asks at critical, and a refusal sends nothing", async (name, input, action) => {
    const { requests, policy } = approving([false], legacy);
    const { desktop, controller, run } = await runAnthropic(policy, [[name, input]]);
    expect(requests.map((request) => [request.action, request.risk])).toEqual([[action, "critical"]]);
    expect(desktop.performed).toEqual([]);
    expect(run.calls.map((call) => call.outcome.ok)).toEqual([false]);
    expect(actionEvents(controller)).toMatchObject([{ kind: "action.refused", action, risk: "critical" }]);
  });

  it("lets the plain click and the unmodified scroll through without asking (negative control)", async () => {
    const { requests, policy } = approving([], legacy);
    const { desktop, run } = await runAnthropic(policy, [["left_click", { coordinate: [1, 2] }], ["scroll", { coordinate: [1, 2], scroll_direction: "up" }]]);
    expect(requests).toEqual([]);
    expect(run.calls.map((call) => call.outcome.ok)).toEqual([true, true]);
    expect(desktop.performed).toEqual([
      { type: "click", x: 1, y: 2, button: "left", clicks: 1 },
      { type: "scroll", x: 1, y: 2, direction: "up", amount: 3 }
    ]);
  });

  it("a held cmd/Meta is a held super: high, so a high threshold (the default) asks (lens 4445 P2-4)", async () => {
    const { requests, policy } = approving([false, false], { approvalThreshold: "high" });
    const { desktop, run } = await runAnthropic(policy, [["hold_key", { text: "cmd", duration: 1 }], ["hold_key", { text: "Meta_L", duration: 1 }]]);
    expect(requests.map((request) => [request.action, request.risk])).toEqual([
      [{ type: "hold_key", key: "super", duration: 1 }, "high"],
      [{ type: "hold_key", key: "Meta_L", duration: 1 }, "high"]
    ]);
    expect(desktop.performed).toEqual([]);
    expect(run.calls.map((call) => call.outcome.ok)).toEqual([false, false]);
  });

  it("refuses a held typo and sends the canonical spelling of an alias", async () => {
    const { requests, policy } = approving([], { approvalThreshold: "never" });
    const { desktop, run } = await runAnthropic(policy, [["hold_key", { text: "Retun", duration: 1 }], ["hold_key", { text: "ESC", duration: 1 }]]);
    expect(run.calls.map((call) => call.outcome)).toMatchObject([
      { ok: false, seqs: [], error: "key must be a single known key such as a, F5, Return or Control_R" },
      { ok: true }
    ]);
    expect(requests).toEqual([]);
    expect(desktop.performed).toEqual([{ type: "hold_key", key: "Escape", duration: 1 }]);
  });
});

describe("Anthropic loop: a legacy denial does not reach unrelated inputs (lens 4444 P3-1)", () => {
  it.each<[string, Record<string, unknown>, string, Record<string, unknown>]>([
    ["hold_key", { text: "a", duration: 1 }, "click", { type: "hold_key", key: "a", duration: 1 }],
    ["left_click", { coordinate: [1, 2] }, "key", { type: "click", x: 1, y: 2, button: "left", clicks: 1 }],
    ["left_mouse_down", {}, "key", { type: "left_mouse_down" }]
  ])("%s %j under deniedActions [%s] runs", async (name, input, denied, action) => {
    const { requests, policy } = approving([true], { deniedActions: [denied as ComputerAction["type"]] });
    const { desktop, run } = await runAnthropic(policy, [[name, input]]);
    expect(run.calls.map((call) => call.outcome.ok)).toEqual([true]);
    expect(requests.map((request) => request.action)).toEqual([action]);
    expect(desktop.performed).toEqual([action]);
  });
});

// --- Generic tools: the literal risk decides ask versus allow ---------------------------------------

async function runGeneric(policy: ComputerUsePolicy, calls: { name: string; args: JsonObject }[]) {
  const desktop = new PointerDesktop();
  const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
  const tools = createComputerUseTools(controller, { coordinates: "normalized" });
  const model = scriptedModel({ supports: ["text", "image"], toolResultMedia: ["image"], turns: [
    ...calls.map((call, index) => ({ toolCalls: [{ id: `g${index}`, name: call.name, arguments: call.args }] })), "done"
  ] });
  const agent = { id: "generic", name: "Generic", instructions: "Use the desktop.", model: model.id, tools: [...new Set(calls.map((call) => call.name))] };
  const run = await runAgent(agent, "operate", {
    providers: [model], tools, approveTool: createComputerUseApprovalHandler(controller), preActionAuthorizer: createComputerUseAuthorizer(controller)
  });
  return { desktop, controller, run };
}

describe("generic tools: modifiers raise the risk label, and the label decides (lens 4444 P2-2)", () => {
  const modifiedClick = { name: "computer_click", args: { x: 500, y: 500, clicks: 3, modifiers: ["CTRL", "Shift"] } };
  const modifiedScroll = { name: "computer_scroll", args: { x: 500, y: 500, direction: "left", amount: 2, modifiers: ["Shift"] } };
  const plainScroll = { name: "computer_scroll", args: { x: 500, y: 500, direction: "left", amount: 2 } };

  it("asks about a modified scroll at medium and lets the plain scroll run under a medium threshold", async () => {
    const { requests, policy } = approving([false], { approvalThreshold: "medium" });
    const { desktop, controller, run } = await runGeneric(policy, [modifiedScroll, plainScroll]);
    const shifted = { type: "scroll", x: 640, y: 400, direction: "left", amount: 2, modifiers: ["shift"] };
    const plain = { type: "scroll", x: 640, y: 400, direction: "left", amount: 2 };
    expect(requests.map((request) => [request.action, request.risk])).toEqual([[shifted, "medium"]]);
    expect(run.toolResults.map((result) => result.ok)).toEqual([false, true]);
    expect(desktop.performed).toEqual([plain]);
    expect(actionEvents(controller)).toMatchObject([
      { kind: "action.refused", action: shifted, risk: "medium" },
      { kind: "action", action: plain, risk: "low" }
    ]);
  });

  it("rates a modified triple click by the key family under a legacy key risk and a high threshold", async () => {
    const { requests, policy } = approving([false], { approvalThreshold: "high", risk: { key: "critical" } });
    const { desktop, run } = await runGeneric(policy, [modifiedClick, { name: "computer_click", args: { x: 500, y: 500, clicks: 3 } }]);
    const tripled = { type: "click", x: 640, y: 400, button: "left", clicks: 3 };
    expect(requests.map((request) => [request.action, request.risk])).toEqual([[{ ...tripled, modifiers: ["ctrl", "shift"] }, "critical"]]);
    expect(run.toolResults.map((result) => result.ok)).toEqual([false, true]);
    expect(desktop.performed).toEqual([tripled]);
  });
});

// --- OpenAI loop: a bad action after a valid one -----------------------------------------------------

describe("OpenAI loop: a bad action after a valid one refuses the whole call before any input (lens 4445 P2-3)", () => {
  const valid = { type: "click", x: 5, y: 5 };
  const rows: [Record<string, unknown>, string][] = [
    [{ type: "click", x: 1280, y: 0 }, "x must be an integer from 0 to 1279 (the screen is 1280x800); got 1280"],
    [{ type: "click", x: 1, y: 2, keys: ["BOGUS"] }, "modifiers must name modifier keys such as ctrl, shift, alt or super"],
    [{ type: "click", x: 1, y: 2, keys: ["CTRL", "ctrl"] }, "duplicate modifier 'ctrl'"],
    [{ type: "double_click", x: 1, y: 800 }, "y must be an integer from 0 to 799 (the screen is 1280x800); got 800"],
    [{ type: "scroll", x: 1, y: 2, scroll_x: 0, scroll_y: 0 }, "scroll needs a non-zero scroll_x or scroll_y"],
    [{ type: "keypress", keys: ["NOTAKEY"] }, "'NOTAKEY' in 'NOTAKEY' is not a key name; use names such as ctrl, shift, Return, F5 or a"],
    [{ type: "move", x: 1, y: 2, keys: ["SHIFT"] }, "holding modifier keys during move is not supported"]
  ];

  it.each(rows)("[valid, %j]", async (bad, error) => {
    const desktop = new RecordingDesktop();
    const { requests, policy } = approving([true, true, true]);
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
    const run = await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: replay([openaiCall("r1", [valid, bad]), openaiDone]).fetch });
    expect(run.calls[0]!.outcome).toMatchObject({ ok: false, seqs: [], error });
    expect(requests).toEqual([]);
    expect(desktop.performed).toEqual([]);
    expect(actionEvents(controller)).toEqual([]);
  });

  it("[valid, valid] runs both after asking about each (positive control)", async () => {
    const desktop = new RecordingDesktop();
    const { requests, policy } = approving([true, true]);
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
    const run = await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: replay([openaiCall("r1", [valid, { type: "click", x: 6, y: 6 }]), openaiDone]).fetch });
    const clicked = (x: number) => ({ type: "click", x, y: x, button: "left", clicks: 1 });
    expect(run.calls[0]!.outcome.ok).toBe(true);
    expect(requests.map((request) => request.action)).toEqual([clicked(5), clicked(6)]);
    expect(desktop.performed).toEqual([clicked(5), clicked(6)]);
  });
});
