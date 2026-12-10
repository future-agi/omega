import { describe, expect, it } from "vitest";

import type { ComputerActionType, ComputerPoint } from "./actions.js";
import { ComputerUseController } from "./controller.js";
import { runAnthropicComputerUse } from "./native-anthropic.js";
import { runOpenAIComputerUse } from "./native-openai.js";
import { replay } from "./native.test-support.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";

class CursorDesktop extends RecordingDesktop {
  async cursorPosition(): Promise<ComputerPoint> {
    return { x: 817, y: 236 };
  }
}

const ok = (response: unknown) => ({ request: {}, status: 200, response });
const anthropicReply = (stop: string, content: unknown[]) => ok({ stop_reason: stop, content });
const use = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, toolset_name: "computer", input });
const openaiCall = (id: string, actions: unknown[]) => ok({ id, output: [{ type: "computer_call", call_id: `call_${id}`, actions }] });
const openaiDone = ok({ id: "done", output: [{ type: "message", content: [{ type: "output_text", text: "done" }] }] });

// Each Anthropic member exactly as the desktop receives it, one call per turn, in order.
const anthropicRows = [
  { name: "left_mouse_down", input: { coordinate: [40, 50] }, performed: [{ type: "left_mouse_down", x: 40, y: 50 }] },
  { name: "left_mouse_up", input: {}, performed: [{ type: "left_mouse_up" }] },
  { name: "hold_key", input: { text: "shift", duration: 0.5 }, performed: [{ type: "hold_key", key: "shift", duration: 0.5 }] },
  { name: "left_click", input: { coordinate: [10, 20], text: "ctrl+shift" }, performed: [{ type: "click", x: 10, y: 20, button: "left", clicks: 1, modifiers: ["ctrl", "shift"] }] },
  { name: "right_click", input: { coordinate: [11, 21], text: "alt" }, performed: [{ type: "click", x: 11, y: 21, button: "right", clicks: 1, modifiers: ["alt"] }] },
  { name: "triple_click", input: { coordinate: [12, 22] }, performed: [{ type: "click", x: 12, y: 22, button: "left", clicks: 3 }] },
  { name: "scroll", input: { coordinate: [13, 23], text: "shift", scroll_direction: "up", scroll_amount: 2 }, performed: [{ type: "scroll", x: 13, y: 23, direction: "up", amount: 2, modifiers: ["shift"] }] },
  { name: "scroll", input: { text: "ctrl", scroll_direction: "left", scroll_amount: 1 }, performed: [{ type: "scroll", x: 13, y: 23, direction: "left", amount: 1, modifiers: ["ctrl"] }] }
];

describe("Anthropic loop: exact desktop operations", () => {
  it("sends each new input to the desktop with its exact arguments, in order", async () => {
    const desktop = new CursorDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = replay([
      ...anthropicRows.map((row, index) => anthropicReply("tool_use", [use(`t${index}`, row.name, row.input)])),
      anthropicReply("tool_use", [use("cp", "cursor_position", {})]),
      anthropicReply("end_turn", [])
    ]);
    const run = await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    expect(run.calls.map((call) => [call.name, call.outcome.ok])).toEqual([...anthropicRows.map((row) => [row.name, true]), ["cursor_position", true]]);
    expect(desktop.performed).toEqual(anthropicRows.flatMap((row) => row.performed));
    expect(controller.record.events().filter((event) => event.kind === "action").map((event) => event.action)).toEqual([
      ...anthropicRows.flatMap((row) => row.performed), { type: "cursor_position" }
    ]);
  });
});

describe("hard policy denial on the native loops", () => {
  const denied: { name: string; input: Record<string, unknown>; type: ComputerActionType }[] = [
    { name: "hold_key", input: { text: "a", duration: 1 }, type: "hold_key" },
    { name: "left_mouse_down", input: {}, type: "left_mouse_down" },
    { name: "left_mouse_up", input: { coordinate: [1, 2] }, type: "left_mouse_up" },
    { name: "cursor_position", input: {}, type: "cursor_position" },
    { name: "triple_click", input: { coordinate: [3, 4] }, type: "click" },
    { name: "scroll", input: { coordinate: [3, 4], text: "shift", scroll_direction: "down" }, type: "scroll" }
  ];

  it.each(denied)("Anthropic $name: no approver, no input, a linked refusal", async ({ name, input, type }) => {
    const desktop = new CursorDesktop();
    let asked = 0;
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy: { approvalThreshold: "low", deniedActions: [type], approve: (request) => { asked += request.action.type === "screenshot" ? 0 : 1; return true; } } });
    const wire = replay([anthropicReply("tool_use", [use("d", name, input), use("n", "key", { text: "Return" })]), anthropicReply("end_turn", [])]);
    const run = await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    expect(asked).toBe(0);
    expect(desktop.performed).toEqual([]);
    expect(run.calls).toMatchObject([{ name, outcome: { ok: false, seqs: [], error: `'${type}' actions are not allowed by this policy` } }]);
    const refusals = controller.record.events().filter((event) => event.kind === "action.refused");
    expect(refusals).toMatchObject([{ tool: `anthropic.${name}`, action: { type }, detail: `'${type}' actions are not allowed by this policy` }]);
    expect(controller.record.events().some((event) => event.kind === "action")).toBe(false);
  });

  it.each<[string, Record<string, unknown>, ComputerActionType]>([
    ["scroll", { type: "scroll", x: 5, y: 6, scroll_x: 200, scroll_y: 300, keys: ["SHIFT"] }, "scroll"],
    ["click", { type: "click", x: 5, y: 6, keys: ["CTRL"] }, "click"],
    ["double_click", { type: "double_click", x: 5, y: 6, keys: ["ALT"] }, "click"]
  ])("OpenAI %s: no input, a linked refusal", async (name, action, type) => {
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy: { deniedActions: [type] } });
    const wire = replay([openaiCall("r1", [action]), openaiDone]);
    const run = await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    expect(desktop.performed).toEqual([]);
    expect(run.calls).toMatchObject([{ name, outcome: { ok: false, seqs: [], error: `'${type}' actions are not allowed by this policy` } }]);
    expect(controller.record.events().filter((event) => event.kind === "action.refused")).toMatchObject([
      { tool: `openai.${name}`, action: { type }, detail: `'${type}' actions are not allowed by this policy` }
    ]);
    expect(controller.record.events().some((event) => event.kind === "action")).toBe(false);
  });
});

describe("OpenAI replay: the new inputs", () => {
  it("runs both axes of a modified scroll and keeps the modifiers on clicks", async () => {
    const desktop = new RecordingDesktop();
    const requests: string[] = [];
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy: { approvalThreshold: "low", approve: (request) => { requests.push(request.action.type); return true; } } });
    const wire = replay([
      openaiCall("r1", [
        { type: "scroll", x: 100, y: 200, scroll_x: -200, scroll_y: 300, keys: ["SHIFT", "CTRL"] },
        { type: "click", x: 7, y: 8, button: "right", keys: ["ALT"] },
        { type: "double_click", x: 9, y: 10, keys: ["SHIFT"] }
      ]),
      openaiDone
    ]);
    const run = await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    expect(run.calls[0]!.outcome).toMatchObject({ ok: true });
    const performed = [
      { type: "scroll", x: 100, y: 200, direction: "down", amount: 3, modifiers: ["shift", "ctrl"] },
      { type: "scroll", x: 100, y: 200, direction: "left", amount: 2, modifiers: ["shift", "ctrl"] },
      { type: "click", x: 7, y: 8, button: "right", clicks: 1, modifiers: ["alt"] },
      { type: "click", x: 9, y: 10, button: "left", clicks: 2, modifiers: ["shift"] }
    ];
    expect(desktop.performed).toEqual(performed);
    expect(requests.filter((type) => type !== "screenshot")).toEqual(["scroll", "scroll", "click", "click"]);
    const recorded = controller.record.events().filter((event) => event.kind === "action");
    expect(recorded.map((event) => event.action)).toEqual(performed);
    expect(run.calls[0]!.outcome.seqs).toEqual(recorded.map((event) => event.seq));
  });

  it("refuses the inputs OpenAI's wire does not carry, without input", async () => {
    // OpenAI's computer tool has no triple click, mouse down/up, hold key or cursor query.
    for (const type of ["triple_click", "left_mouse_down", "left_mouse_up", "hold_key", "cursor_position"]) {
      const desktop = new RecordingDesktop();
      const controller = new ComputerUseController({ desktop, settleMs: 0 });
      const wire = replay([openaiCall("r1", [{ type, x: 1, y: 1 }]), openaiDone]);
      const run = await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
      expect(run.calls[0]!.outcome).toMatchObject({ ok: false, error: `'${type}' is not an action this desktop carries out` });
      expect(desktop.performed).toEqual([]);
    }
  });
});
