import { describe, expect, it } from "vitest";

import { parseComputerAction } from "./actions.js";
import { ComputerUseController } from "./controller.js";
import { runAnthropicComputerUse } from "./native-anthropic.js";
import { runGeminiComputerUse, vertexGeminiGenerateContentUrl } from "./native-gemini.js";
import { runOpenAIComputerUse } from "./native-openai.js";
import { replay } from "./native.test-support.js";
import { renderComputerUseReplayHtml } from "./session-replay.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";

const SECRET = "hunter2-native-secret";
const events = (controller: ComputerUseController) => JSON.stringify(controller.record.events());

function setup() {
  return new ComputerUseController({ desktop: new RecordingDesktop(), settleMs: 0 });
}

const anthropicWire = () => replay([
  { request: {}, status: 200, response: { id: "m1", type: "message", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "type", toolset_name: "computer", input: { text: SECRET } }] } },
  { request: {}, status: 200, response: { id: "m2", type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } }
]);
const openaiWire = () => replay([
  { request: {}, status: 200, response: { id: "r1", object: "response", output: [{ type: "computer_call", call_id: "c1", actions: [{ type: "type", text: SECRET }], status: "completed" }] } },
  { request: {}, status: 200, response: { id: "r2", object: "response", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }] } }
]);
const geminiWire = () => replay([
  { request: {}, status: 200, response: { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "type", args: { text: SECRET } } }] } }] } },
  { request: {}, status: 200, response: { candidates: [{ content: { role: "model", parts: [{ text: "done" }] } }] } }
]);

type Run = (controller: ComputerUseController, sensitiveTyping: boolean | undefined) => Promise<unknown>;
const runs: Array<[string, Run]> = [
  ["anthropic", (controller, sensitiveTyping) => runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fallbacks: "none", fetch: anthropicWire().fetch, ...(sensitiveTyping !== undefined ? { sensitiveTyping } : {}) })],
  ["openai", (controller, sensitiveTyping) => runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: openaiWire().fetch, ...(sensitiveTyping !== undefined ? { sensitiveTyping } : {}) })],
  ["gemini", (controller, sensitiveTyping) => runGeminiComputerUse({ controller, url: vertexGeminiGenerateContentUrl({ project: "p", model: "m" }), headers: async () => ({}), task: "t", fetch: geminiWire().fetch, ...(sensitiveTyping !== undefined ? { sensitiveTyping } : {}) })]
];

describe.each(runs)("sensitiveTyping on the %s native loop", (_name, run) => {
  it("records every typed action redacted, and still types the real text", async () => {
    const controller = setup();
    await run(controller, true);
    expect(events(controller)).not.toContain(SECRET);
    expect(events(controller)).toContain(`type (${SECRET.length} characters)`);
    const desktop = (controller as unknown as { desktop: RecordingDesktop }).desktop;
    expect(desktop.performed).toContainEqual(expect.objectContaining({ type: "type", text: SECRET }));
    expect(await renderComputerUseReplayHtml(controller.record.events())).not.toContain(SECRET);
  });

  it("stores the text as typed when the option is off (the documented default)", async () => {
    const controller = setup();
    await run(controller, undefined);
    expect(events(controller)).toContain(SECRET);
  });
});

describe("sensitiveTyping on a flagged call that is refused", () => {
  it("does not keep the typed text in the refusal row", async () => {
    const controller = new ComputerUseController({
      desktop: new RecordingDesktop(), settleMs: 0,
      policy: { approve: async () => ({ approved: false, reason: "no" }) }
    });
    const wire = replay([
      { request: {}, status: 200, response: { id: "r1", object: "response", output: [{ type: "computer_call", call_id: "c1", actions: [{ type: "type", text: SECRET }], pending_safety_checks: [{ id: "s", code: "x", message: "check" }], status: "completed" }] } }
    ]);
    await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch, sensitiveTyping: true });
    expect(events(controller)).not.toContain(SECRET);
  });
});

describe("sensitiveTyping also covers keys that could spell text", () => {
  it("records per-character key and hold_key rows redacted, and keeps chords", async () => {
    const controller = setup();
    const wire = replay([
      { request: {}, status: 200, response: { id: "m1", type: "message", role: "assistant", stop_reason: "tool_use", content: [
        { type: "tool_use", id: "k1", name: "key", toolset_name: "computer", input: { text: "h" } },
        { type: "tool_use", id: "k2", name: "key", toolset_name: "computer", input: { text: "ctrl+s" } }
      ] } },
      { request: {}, status: 200, response: { id: "m2", type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } }
    ]);
    await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fallbacks: "none", fetch: wire.fetch, sensitiveTyping: true });
    const rows = controller.record.events().filter((e) => e.kind === "action").map((e) => JSON.stringify(e));
    expect(rows.some((r) => r.includes('"keys":"h"'))).toBe(false);
    expect(rows.some((r) => r.includes("key (hidden)"))).toBe(true);
    expect(rows.some((r) => r.includes("ctrl+s"))).toBe(true);
  });
});

describe("sensitiveTyping covers a printable hold_key and a key refused during a Stop", () => {
  it("leaves no printable key in the events for an Anthropic hold_key", async () => {
    const controller = setup();
    const wire = replay([
      { request: {}, status: 200, response: { id: "m1", type: "message", role: "assistant", stop_reason: "tool_use", content: [
        { type: "tool_use", id: "h1", name: "hold_key", toolset_name: "computer", input: { text: "p", duration: 1 } }
      ] } },
      { request: {}, status: 200, response: { id: "m2", type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } }
    ]);
    await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fallbacks: "none", fetch: wire.fetch, sensitiveTyping: true });
    expect(events(controller)).toContain("hold_key (hidden)");
    expect(events(controller)).not.toContain('"key":"p"');
  });

  it("keeps the sensitive flag on key and hold_key through parseComputerAction", () => {
    const screen = { width: 1280, height: 800 };
    expect(parseComputerAction({ type: "key", keys: "h", sensitive: true }, screen)).toMatchObject({ type: "key", keys: "h", sensitive: true });
    expect(parseComputerAction({ type: "hold_key", key: "p", duration: 1, sensitive: true }, screen)).toMatchObject({ type: "hold_key", key: "p", sensitive: true });
    expect(parseComputerAction({ type: "key", keys: "h", sensitive: "yes" }, screen)).not.toHaveProperty("sensitive");
  });

  it("does not keep a sensitive key in the row recorded when a Stop refuses it", async () => {
    const controller = setup();
    await controller.start();
    const stopping = controller.stop();
    await expect(controller.perform({ type: "key", keys: "h", sensitive: true } as never, { tool: "computer_key" })).rejects.toThrow();
    await stopping;
    expect(events(controller)).toContain("action.refused");
    expect(events(controller)).not.toContain('"keys":"h"');
  });
});
