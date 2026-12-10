import { describe, expect, it } from "vitest";
import { runAgent, type JsonObject } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";

import type { ComputerActionType, ComputerPoint } from "./actions.js";
import { ComputerUseController } from "./controller.js";
import { createComputerUseApprovalHandler, createComputerUseAuthorizer } from "./governance.js";
import { runAnthropicComputerUse, type AnthropicComputerToolVersion } from "./native-anthropic.js";
import { runGeminiComputerUse } from "./native-gemini.js";
import { runOpenAIComputerUse } from "./native-openai.js";
import { replay } from "./native.test-support.js";
import type { ComputerActionApprovalRequest, ComputerUsePolicy } from "./policy.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";
import { createComputerUseTools } from "./tools.js";

// Lens #3573: governance, exact dispatch and invalid input through every entry point that carries the new inputs.

class PointerDesktop extends RecordingDesktop {
  async cursorPosition(): Promise<ComputerPoint> {
    return { x: 640, y: 400 };
  }
}

const ok = (response: unknown) => ({ request: {}, status: 200, response });
const anthropicReply = (stop: string, content: unknown[]) => ok({ stop_reason: stop, content });
const use = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, toolset_name: "computer", input });
const legacyUse = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name: "computer", input: { action: name, ...input } });
const openaiCall = (id: string, actions: unknown[], checks?: unknown[]) =>
  ok({ id, output: [{ type: "computer_call", call_id: `call_${id}`, actions, ...(checks !== undefined ? { pending_safety_checks: checks } : {}) }] });
const openaiDone = ok({ id: "done", output: [{ type: "message", content: [{ type: "output_text", text: "done" }] }] });
const geminiCall = (name: string, args: Record<string, unknown>) => ok({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args } }] } }] });
const geminiDone = ok({ candidates: [{ content: { role: "model", parts: [{ text: "done" }] } }] });

const inputs = (desktop: RecordingDesktop) => desktop.performed;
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

// --- Generic tools, through the runtime's approval handler and authorizer -------------------------

/** Each new input the generic tools carry (modifiers, a click count) as a call on the 0-999 grid, and the pixel action it stands for. */
const genericRows: { name: string; args: JsonObject; action: Record<string, unknown>; risk: string }[] = [
  { name: "computer_click", args: { x: 500, y: 500, clicks: 3, modifiers: ["CTRL", "Shift"] }, action: { type: "click", x: 640, y: 400, button: "left", clicks: 3, modifiers: ["ctrl", "shift"] }, risk: "medium" },
  { name: "computer_scroll", args: { x: 500, y: 500, direction: "left", amount: 2, modifiers: ["Shift"] }, action: { type: "scroll", x: 640, y: 400, direction: "left", amount: 2, modifiers: ["shift"] }, risk: "medium" }
];

async function runGeneric(policy: ComputerUsePolicy, calls: { id: string; name: string; args: JsonObject }[], desktop: RecordingDesktop = new PointerDesktop()) {
  const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
  const tools = createComputerUseTools(controller, { coordinates: "normalized" });
  const model = scriptedModel({ supports: ["text", "image"], toolResultMedia: ["image"], turns: [
    ...calls.map((call) => ({ toolCalls: [{ id: call.id, name: call.name, arguments: call.args }] })), "done"
  ] });
  const agent = { id: "generic", name: "Generic", instructions: "Use the desktop.", model: model.id, tools: [...new Set(calls.map((call) => call.name))] };
  const run = await runAgent(agent, "operate", {
    providers: [model], tools, approveTool: createComputerUseApprovalHandler(controller), preActionAuthorizer: createComputerUseAuthorizer(controller)
  });
  return { desktop, controller, run };
}

describe("generic tools: deny, then approve, each new input", () => {
  it.each(genericRows)("$name: the approver sees the pixel action, a refusal sends nothing, and both are recorded", async ({ name, args, action, risk }) => {
    const { requests, policy } = approving([false, true]);
    const desktop = new PointerDesktop();
    let inputWhileAsking = 0;
    const watched: ComputerUsePolicy = { ...policy, approve: (request) => { inputWhileAsking += desktop.performed.length; return policy.approve!(request); } };
    const { controller, run } = await runGeneric(watched, [{ id: "no", name, args }, { id: "yes", name, args }], desktop);
    const used = desktop;
    expect(inputWhileAsking).toBe(0);
    expect(requests).toMatchObject([{ tool: name, action }, { tool: name, action }]);
    expect(requests.map((request) => request.action)).toEqual([action, action]);
    expect(requests.map((request) => request.risk)).toEqual([risk, risk]);
    expect(run.toolResults.map((toolResult) => toolResult.ok)).toEqual([false, true]);
    expect(inputs(used)).toEqual([action]);
    const events = actionEvents(controller);
    expect(events).toMatchObject([
      { kind: "action.refused", tool: name, action, risk },
      { kind: "action", tool: name, action, risk }
    ]);
    expect(events[0]!.seq).toBeLessThan(events[1]!.seq);
  });
});

describe("generic tools: the native-only inputs are not offered", () => {
  // Left mouse down and up exist on Anthropic's native wire only; cursor position and hold key are generic tools only with a desktop that supports them, and not under the extendedTools opt-out.
  it.each([
    ["computer_cursor_position", {}],
    ["computer_left_mouse_down", { x: 500, y: 500 }],
    ["computer_left_mouse_up", {}],
    ["computer_hold_key", { key: "shift", duration: 0.5 }]
  ] as [string, JsonObject][])("%s is refused with no approver, no input and no action record", async (name, args) => {
    const { requests, policy } = approving([true]);
    const desktop = new PointerDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
    const tools = createComputerUseTools(controller, { coordinates: "normalized", extendedTools: false }); // the documented opt-out
    expect(tools.map((tool) => tool.name)).not.toContain(name);
    const model = scriptedModel({ supports: ["text", "image"], toolResultMedia: ["image"], turns: [{ toolCalls: [{ id: "n", name, arguments: args }] }, "done"] });
    const agent = { id: "generic", name: "Generic", instructions: "Use the desktop.", model: model.id, tools: tools.map((tool) => tool.name) };
    const run = await runAgent(agent, "operate", {
      providers: [model], tools, approveTool: createComputerUseApprovalHandler(controller), preActionAuthorizer: createComputerUseAuthorizer(controller)
    });
    expect(run.toolResults.map((toolResult) => toolResult.ok)).toEqual([false]);
    expect(requests).toEqual([]);
    expect(inputs(desktop)).toEqual([]);
    expect(controller.record.events().some((event) => event.kind === "action")).toBe(false);
  });
});

describe("generic tools on default options: mouse down/up and an unsupported hold key stay refused", () => {
  it.each([
    ["computer_left_mouse_down", { x: 500, y: 500 }],
    ["computer_left_mouse_up", {}],
    ["computer_hold_key", { key: "shift", duration: 0.5 }]
  ] as [string, JsonObject][])("%s is refused with no approver, no input and no action record", async (name, args) => {
    const { requests, policy } = approving([true]);
    const desktop = new PointerDesktop(); // no supportsHoldKey, so hold_key is not offered
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
    const tools = createComputerUseTools(controller, { coordinates: "normalized" });
    expect(tools.map((tool) => tool.name)).not.toContain(name);
    const model = scriptedModel({ supports: ["text", "image"], toolResultMedia: ["image"], turns: [{ toolCalls: [{ id: "n", name, arguments: args }] }, "done"] });
    const agent = { id: "generic", name: "Generic", instructions: "Use the desktop.", model: model.id, tools: tools.map((tool) => tool.name) };
    const run = await runAgent(agent, "operate", {
      providers: [model], tools, approveTool: createComputerUseApprovalHandler(controller), preActionAuthorizer: createComputerUseAuthorizer(controller)
    });
    expect(run.toolResults.map((toolResult) => toolResult.ok)).toEqual([false]);
    expect(requests).toEqual([]);
    expect(inputs(desktop)).toEqual([]);
    expect(controller.record.events().some((event) => event.kind === "action")).toBe(false);
  });

  it("computer_cursor_position runs through the runtime gates on a desktop that reports its pointer", async () => {
    const { policy } = approving([true]);
    const { controller, run } = await runGeneric(policy, [{ id: "c1", name: "computer_cursor_position", args: {} }]);
    expect(run.toolResults.map((toolResult) => toolResult.ok)).toEqual([true]);
    expect(controller.record.events().filter((event) => event.kind === "action" && event.tool === "computer_cursor_position")).toHaveLength(1);
  });
});

describe("generic tools: hard denial, including a policy written before the new inputs", () => {
  const rows: [string, JsonObject, ComputerActionType, ComputerActionType][] = [
    ["computer_click", { x: 1, y: 2, clicks: 3 }, "click", "click"],
    ["computer_click", { x: 1, y: 2, modifiers: ["alt"] }, "key", "key"],
    ["computer_scroll", { x: 1, y: 2, direction: "down", modifiers: ["shift"] }, "key", "key"]
  ];

  it.each(rows)("%s %j under deniedActions [%s]: no approver, no input, one linked refusal", async (name, args, denied, reported) => {
    const { requests, policy } = approving([true], { deniedActions: [denied] });
    const { desktop, controller, run } = await runGeneric(policy, [{ id: "d", name, args }]);
    expect(requests).toEqual([]);
    expect(run.toolResults.map((toolResult) => toolResult.ok)).toEqual([false]);
    expect(inputs(desktop)).toEqual([]);
    expect(actionEvents(controller)).toMatchObject([{ kind: "action.refused", tool: name, detail: `'${reported}' actions are not allowed by this policy` }]);
    expect(actionEvents(controller)[0]!.action).toBeDefined();
  });
});

// --- Anthropic loop --------------------------------------------------------------------------------

describe("Anthropic loop: a policy written before the new inputs still denies them", () => {
  const rows: [string, Record<string, unknown>, ComputerActionType][] = [
    ["hold_key", { text: "a", duration: 1 }, "hold_key"],
    ["hold_key", { text: "a", duration: 1 }, "key"],
    ["left_mouse_down", {}, "left_mouse_down"],
    ["left_click", { coordinate: [1, 2], text: "ctrl" }, "key"],
    ["scroll", { coordinate: [1, 2], text: "shift", scroll_direction: "up" }, "key"],
    ["left_mouse_down", {}, "click"],
    ["left_mouse_up", { coordinate: [1, 2] }, "drag"],
    ["cursor_position", {}, "cursor_position"]
  ];

  it.each(rows)("%s %j under deniedActions [%s]", async (name, input, denied) => {
    const desktop = new PointerDesktop();
    const { requests, policy } = approving([true], { deniedActions: [denied] });
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
    const wire = replay([anthropicReply("tool_use", [use("d", name, input)]), anthropicReply("end_turn", [])]);
    const run = await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    expect(requests).toEqual([]);
    expect(inputs(desktop)).toEqual([]);
    const detail = `'${denied}' actions are not allowed by this policy`;
    expect(run.calls).toMatchObject([{ name, outcome: { ok: false, seqs: [], error: detail } }]);
    expect(actionEvents(controller)).toMatchObject([{ kind: "action.refused", tool: `anthropic.${name}`, detail }]);
  });
});

describe("Anthropic loop: the approver sees normalized parameters", () => {
  it("lower-cases and resolves the modifier names before asking, and dispatches what it approved", async () => {
    const desktop = new PointerDesktop();
    const { requests, policy } = approving([false, true]);
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
    const input = { coordinate: [10, 20], text: "CONTROL+Shift", scroll_direction: "right", scroll_amount: 25 };
    const wire = replay([anthropicReply("tool_use", [use("no", "scroll", input)]), anthropicReply("tool_use", [use("yes", "scroll", input)]), anthropicReply("end_turn", [])]);
    const run = await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    const action = { type: "scroll", x: 10, y: 20, direction: "right", amount: 20, modifiers: ["ctrl", "shift"] };
    expect(requests.map((request) => request.action)).toEqual([action, action]);
    expect(inputs(desktop)).toEqual([action]);
    expect(run.calls.map((call) => call.outcome.ok)).toEqual([false, true]);
    const events = actionEvents(controller);
    expect(events).toMatchObject([{ kind: "action.refused", action }, { kind: "action", action }]);
    expect(run.calls[1]!.outcome.seqs).toEqual([events[1]!.seq]);
  });
});

describe("Anthropic legacy tool: the same exact inputs", () => {
  it.each<AnthropicComputerToolVersion>(["computer_20251124"])("%s sends each new input with its exact arguments", async (version) => {
    const desktop = new PointerDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const rows = [
      { name: "left_mouse_down", input: { coordinate: [40, 50] }, performed: { type: "left_mouse_down", x: 40, y: 50 } },
      { name: "left_mouse_up", input: {}, performed: { type: "left_mouse_up" } },
      { name: "hold_key", input: { text: "shift", duration: 0.25 }, performed: { type: "hold_key", key: "shift", duration: 0.25 } },
      { name: "triple_click", input: { coordinate: [12, 22], text: "alt" }, performed: { type: "click", x: 12, y: 22, button: "left", clicks: 3, modifiers: ["alt"] } },
      { name: "scroll", input: { coordinate: [13, 23], text: "shift", scroll_direction: "down", scroll_amount: 4 }, performed: { type: "scroll", x: 13, y: 23, direction: "down", amount: 4, modifiers: ["shift"] } }
    ];
    const wire = replay([...rows.map((row, index) => anthropicReply("tool_use", [legacyUse(`l${index}`, row.name, row.input)])), anthropicReply("end_turn", [])]);
    const run = await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch, version });
    expect(run.calls.map((call) => call.outcome.ok)).toEqual(rows.map(() => true));
    expect(inputs(desktop)).toEqual(rows.map((row) => row.performed));
  });
});

describe("Anthropic loop: invalid input is refused with no desktop input", () => {
  // Each row has one problem, and the exact error says which field validation refused (lens 4444 P2-1).
  const modifierNames = "modifiers must name modifier keys such as ctrl, shift, alt or super";
  const duration = "duration must be a finite number from 0 to 10 seconds";
  const heldKey = "key must be a single known key such as a, F5, Return or Control_R";
  const rows: [string, Record<string, unknown>, string][] = [
    ["left_click", { coordinate: [1280, 0] }, "coordinate[0] must be an integer from 0 to 1279; got 1280"],
    ["left_click", { coordinate: [-1, 0] }, "coordinate[0] must be an integer from 0 to 1279; got -1"],
    ["left_click", { coordinate: [1.5, 2] }, "coordinate[0] must be an integer from 0 to 1279; got 1.5"],
    ["left_click", { coordinate: [1, 2], text: "ctrl+bogus" }, modifierNames],
    ["left_click", { coordinate: [1, 2], text: "a" }, modifierNames],
    ["left_click", { coordinate: [1, 2], text: "shift+shift" }, "duplicate modifier 'shift'"],
    ["left_click", { coordinate: [1, 2], text: "ctrl+control" }, "duplicate modifier 'ctrl'"],
    ["left_click", { coordinate: [1, 2], text: "ctrl+alt+shift+super+ctrl" }, "modifiers must be an array of up to 4 modifier keys"],
    ["triple_click", { coordinate: [0, 800] }, "coordinate[1] must be an integer from 0 to 799; got 800"],
    ["triple_click", { coordinate: [1, 2], text: 5 }, "text must be modifier names separated by '+'"],
    ["scroll", { coordinate: [1, 2], scroll_direction: "up", scroll_amount: 0 }, "amount must be an integer from 1 to 20; got 0"],
    ["scroll", { coordinate: [1, 2], scroll_direction: "up", scroll_amount: -3 }, "amount must be an integer from 1 to 20; got -3"],
    ["scroll", { coordinate: [1, 2], scroll_direction: "up", scroll_amount: 1.5 }, "amount must be an integer from 1 to 20; got 1.5"],
    ["scroll", { coordinate: [1, 2], scroll_direction: "up", scroll_amount: "2" }, "amount must be an integer from 1 to 20; got \"2\""],
    ["scroll", { coordinate: [1, 2], scroll_direction: "sideways" }, "direction must be one of up, down, left, right; got \"sideways\""],
    ["scroll", { coordinate: [1, 2], scroll_direction: "up", text: "hyper" }, modifierNames],
    ["hold_key", { text: "a", duration: 10.5 }, duration],
    ["hold_key", { text: "a", duration: -1 }, duration],
    ["hold_key", { text: "a", duration: "1" }, duration],
    ["hold_key", { text: "a" }, duration],
    ["hold_key", { text: "NotAKeyName", duration: 1 }, heldKey],
    ["hold_key", { text: "Retun", duration: 1 }, heldKey],
    ["hold_key", { duration: 1 }, heldKey],
    ["hold_key", { text: "a", duration: 1, coordinate: [1, 2] }, "'coordinate' is not supported on hold_key"],
    ["left_mouse_down", { coordinate: [0, 800] }, "coordinate[1] must be an integer from 0 to 799; got 800"],
    ["left_mouse_down", { coordinate: [1] }, "coordinate must be [x, y]; got [1]"],
    // Only the extra parameter is wrong here: the control below shows the same release, without it, runs with no prior press.
    ["left_mouse_up", { coordinate: [1, 2], text: "shift" }, "'text' is not supported on left_mouse_up"],
    ["cursor_position", { coordinate: [1, 2] }, "'coordinate' is not supported on cursor_position"],
    ["key", { text: "Retun" }, "'Retun' in 'Retun' is not a key name; use names such as ctrl, shift, Return, F5 or a"]
  ];

  it.each(rows)("%s %j", async (name, input, error) => {
    const desktop = new PointerDesktop();
    const { requests, policy } = approving([true, true]);
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
    const wire = replay([anthropicReply("tool_use", [use("bad", name, input), use("next", "left_click", { coordinate: [5, 5] })]), anthropicReply("end_turn", [])]);
    const run = await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    expect(run.calls).toMatchObject([{ name, outcome: { ok: false, seqs: [], error } }]);
    expect(requests).toEqual([]);
    expect(inputs(desktop)).toEqual([]);
    expect(actionEvents(controller)).toEqual([]);
  });

  // Positive controls: the same two-call batch with a valid first call dispatches both, so each refusal above comes from validation and not
  // from the batch shape; the bounds are shown accepted on the inside edge.
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["left_click", { coordinate: [1279, 799], text: "ctrl+shift" }, { type: "click", x: 1279, y: 799, button: "left", clicks: 1, modifiers: ["ctrl", "shift"] }],
    ["triple_click", { coordinate: [0, 799], text: "alt" }, { type: "click", x: 0, y: 799, button: "left", clicks: 3, modifiers: ["alt"] }],
    ["scroll", { coordinate: [1, 2], scroll_direction: "up", scroll_amount: 20, text: "shift" }, { type: "scroll", x: 1, y: 2, direction: "up", amount: 20, modifiers: ["shift"] }],
    ["hold_key", { text: "a", duration: 10 }, { type: "hold_key", key: "a", duration: 10 }],
    ["hold_key", { text: "a", duration: 0 }, { type: "hold_key", key: "a", duration: 0 }],
    ["left_mouse_down", { coordinate: [0, 799] }, { type: "left_mouse_down", x: 0, y: 799 }],
    ["left_mouse_up", { coordinate: [1, 2] }, { type: "left_mouse_up", x: 1, y: 2 }],
    ["key", { text: "Return" }, { type: "key", keys: "Return" }]
  ])("control: a valid %s %j and the same next call both run", async (name, input, action) => {
    const desktop = new PointerDesktop();
    const { requests, policy } = approving([true, true]);
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
    const wire = replay([anthropicReply("tool_use", [use("good", name, input), use("next", "left_click", { coordinate: [5, 5] })]), anthropicReply("end_turn", [])]);
    const run = await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    const next = { type: "click", x: 5, y: 5, button: "left", clicks: 1 };
    expect(run.calls.map((call) => [call.name, call.outcome.ok])).toEqual([[name, true], ["left_click", true]]);
    expect(requests.map((request) => request.action)).toEqual([action, next]);
    expect(inputs(desktop)).toEqual([action, next]);
  });
});

// --- OpenAI loop -----------------------------------------------------------------------------------

describe("OpenAI loop: a multi-axis modified scroll is governed one axis at a time", () => {
  const scroll = { type: "scroll", x: 100, y: 200, scroll_x: -200, scroll_y: 300, keys: ["SHIFT"] };
  const down = { type: "scroll", x: 100, y: 200, direction: "down", amount: 3, modifiers: ["shift"] };
  const left = { type: "scroll", x: 100, y: 200, direction: "left", amount: 2, modifiers: ["shift"] };

  it("declining the first axis sends nothing and records one refusal", async () => {
    const desktop = new RecordingDesktop();
    const { requests, policy } = approving([false, true]);
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
    const run = await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: replay([openaiCall("r1", [scroll]), openaiDone]).fetch });
    expect(requests.map((request) => request.action)).toEqual([down]);
    expect(inputs(desktop)).toEqual([]);
    expect(run.calls[0]!.outcome).toMatchObject({ ok: false, seqs: [] });
    expect(actionEvents(controller)).toMatchObject([{ kind: "action.refused", tool: "openai.scroll", action: down }]);
  });

  it("declining the second axis keeps the first, and links each to its record", async () => {
    const desktop = new RecordingDesktop();
    const { requests, policy } = approving([true, false]);
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
    const run = await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: replay([openaiCall("r1", [scroll]), openaiDone]).fetch });
    expect(requests.map((request) => request.action)).toEqual([down, left]);
    expect(inputs(desktop)).toEqual([down]);
    const events = actionEvents(controller);
    expect(events).toMatchObject([{ kind: "action", action: down }, { kind: "action.refused", action: left }]);
    expect(run.calls[0]!.outcome).toMatchObject({ ok: false, seqs: [events[0]!.seq] });
  });

  it.each([0, 1])("a flagged call declined at axis %i runs neither axis", async (declined) => {
    const desktop = new RecordingDesktop();
    const answers = [true, true];
    answers[declined] = false;
    const { requests, policy } = approving(answers, { approvalThreshold: "never" });
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
    const checks = [{ id: "sc1", code: "malicious_instructions", message: "check" }];
    const run = await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: replay([openaiCall("r1", [scroll], checks), openaiDone]).fetch });
    expect(run.finished).toBe(false);
    expect(requests.map((request) => [request.action, request.risk])).toEqual([[down, "high"], [left, "high"]].slice(0, declined + 1));
    expect(inputs(desktop)).toEqual([]);
    expect(actionEvents(controller)).toMatchObject([{ kind: "action.refused", action: declined === 0 ? down : left, risk: "high" }]);
  });

  it("a key denial covers both modified axes", async () => {
    const desktop = new RecordingDesktop();
    const { requests, policy } = approving([true, true], { deniedActions: ["key"] });
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
    const run = await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: replay([openaiCall("r1", [scroll]), openaiDone]).fetch });
    expect(requests).toEqual([]);
    expect(inputs(desktop)).toEqual([]);
    expect(run.calls[0]!.outcome).toMatchObject({ ok: false, seqs: [], error: "'key' actions are not allowed by this policy" });
  });
});

describe("OpenAI loop: invalid input is refused with no desktop input", () => {
  const modifierNames = "modifiers must name modifier keys such as ctrl, shift, alt or super";
  const modifierCount = "modifiers must be an array of up to 4 modifier keys";
  const rows: [Record<string, unknown>, string][] = [
    [{ type: "click", x: 1280, y: 0 }, "x must be an integer from 0 to 1279 (the screen is 1280x800); got 1280"],
    [{ type: "click", x: 1, y: 2, keys: ["BOGUS"] }, modifierNames],
    [{ type: "click", x: 1, y: 2, keys: "SHIFT" }, modifierCount],
    [{ type: "click", x: 1, y: 2, keys: ["A"] }, modifierNames],
    [{ type: "click", x: 1, y: 2, keys: ["CTRL", "ctrl"] }, "duplicate modifier 'ctrl'"],
    [{ type: "click", x: 1, y: 2, button: "back" }, "the 'back' button is not supported; use left, right or wheel"],
    [{ type: "double_click", x: 1, y: 800 }, "y must be an integer from 0 to 799 (the screen is 1280x800); got 800"],
    [{ type: "double_click", x: 1, y: 2, keys: ["CTRL", "ALT", "SHIFT", "SUPER", "META"] }, modifierCount],
    [{ type: "scroll", x: -1, y: 2, scroll_y: 300 }, "x must be an integer from 0 to 1279 (the screen is 1280x800); got -1"],
    [{ type: "scroll", x: 1, y: 2, scroll_y: "300" }, "scroll_y must be a finite number"],
    [{ type: "scroll", x: 1, y: 2, scroll_x: 0, scroll_y: 0 }, "scroll needs a non-zero scroll_x or scroll_y"],
    [{ type: "scroll", x: 1, y: 2, scroll_y: 300, keys: ["HYPER_X"] }, modifierNames],
    [{ type: "keypress", keys: ["NOTAKEY"] }, "'NOTAKEY' in 'NOTAKEY' is not a key name; use names such as ctrl, shift, Return, F5 or a"],
    [{ type: "move", x: 1, y: 2, keys: ["SHIFT"] }, "holding modifier keys during move is not supported"]
  ];

  // Both orders (lens 4445 P2-3): a valid action after the bad one must not run, and neither may a valid action before it, so the call is
  // validated as a whole before anything is asked or dispatched.
  it.each(rows.flatMap(([action, error]) => [["bad first", action, error], ["valid first", action, error]] as const))("%s: %j", async (order, action, error) => {
    const desktop = new RecordingDesktop();
    const { requests, policy } = approving([true, true, true]);
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
    const valid = { type: "click", x: 5, y: 5 };
    const actions = order === "bad first" ? [action, valid] : [valid, action];
    const run = await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: replay([openaiCall("r1", actions), openaiDone]).fetch });
    expect(run.calls[0]!.outcome).toMatchObject({ ok: false, seqs: [], error });
    expect(requests).toEqual([]);
    expect(inputs(desktop)).toEqual([]);
    expect(actionEvents(controller)).toEqual([]);
  });
});

// --- Gemini loop -----------------------------------------------------------------------------------

describe("Gemini loop: triple click only", () => {
  const url = "https://example.invalid/gemini";
  const headers = async () => ({});

  it("triple-clicks the exact pixel, asking the approver first, and records it", async () => {
    const desktop = new RecordingDesktop();
    const { requests, policy } = approving([false, true]);
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
    const wire = replay([geminiCall("triple_click", { x: 500, y: 500 }), geminiCall("triple_click", { x: 500, y: 500 }), geminiDone]);
    const run = await runGeminiComputerUse({ controller, url, headers, task: "t", fetch: wire.fetch });
    const action = { type: "click", x: 640, y: 400, button: "left", clicks: 3 };
    expect(requests.map((request) => request.action)).toEqual([action, action]);
    expect(run.calls.map((call) => call.outcome.ok)).toEqual([false, true]);
    expect(inputs(desktop)).toEqual([action]);
    expect(actionEvents(controller)).toMatchObject([{ kind: "action.refused", tool: "gemini.triple_click", action }, { kind: "action", tool: "gemini.triple_click", action }]);
  });

  it("is denied by a click denial without asking", async () => {
    const desktop = new RecordingDesktop();
    const { requests, policy } = approving([true], { deniedActions: ["click"] });
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
    const run = await runGeminiComputerUse({ controller, url, headers, task: "t", fetch: replay([geminiCall("triple_click", { x: 1, y: 1 }), geminiDone]).fetch });
    expect(requests).toEqual([]);
    expect(inputs(desktop)).toEqual([]);
    expect(run.calls[0]!.outcome).toMatchObject({ ok: false, error: "'click' actions are not allowed by this policy" });
  });

  // Gemini's predefined functions carry no modifiers, cursor query, button press or release, or held key.
  it.each<[string, Record<string, unknown>]>([
    ["triple_click", { x: 1000, y: 1 }],
    ["cursor_position", {}],
    ["left_mouse_down", { x: 1, y: 1 }],
    ["left_mouse_up", { x: 1, y: 1 }],
    ["hold_key", { key: "a", duration: 1 }]
  ])("refuses %s %j without input", async (name, args) => {
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const run = await runGeminiComputerUse({ controller, url, headers, task: "t", fetch: replay([geminiCall(name, args), geminiDone]).fetch });
    expect(run.calls[0]!.outcome.ok).toBe(false);
    expect(inputs(desktop)).toEqual([]);
  });
});

// --- Anthropic type chunking ------------------------------------------------------------------------

describe("Anthropic type chunking", () => {
  it("never splits a surrogate pair at the 2000-unit boundary", async () => {
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const text = `${"a".repeat(1999)}\u{1F600}b`;
    const wire = replay([anthropicReply("tool_use", [use("t", "type", { text })]), anthropicReply("end_turn", [])]);
    const run = await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    expect(run.calls[0]!.outcome.ok).toBe(true);
    expect(inputs(desktop)).toEqual([{ type: "type", text: "a".repeat(1999) }, { type: "type", text: "\u{1F600}b" }]);
  });
});
