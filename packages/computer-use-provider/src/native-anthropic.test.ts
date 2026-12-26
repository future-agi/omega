import { describe, expect, it, vi } from "vitest";

import { ComputerUseController } from "./controller.js";
import { ANTHROPIC_NOT_EXECUTED, anthropicComputerTool, parseAnthropicComputerAction, runAnthropicComputerUse } from "./native-anthropic.js";
import { replay } from "./native.test-support.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";

// Replies in the shape of Anthropic's "Computer use tool" documentation (2026-10-08), plus the refusal
// a live run returned. native-vendors.live.test.ts runs the adapter live with ANTHROPIC_API_KEY.
const SCREEN = { width: 1280, height: 800 };
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, toolset_name: "computer", input });
const reply = (stop: string, content: unknown[]) => ({ request: {}, status: 200, response: { id: "msg", type: "message", role: "assistant", stop_reason: stop, content } });

describe("parseAnthropicComputerAction", () => {
  it("maps the toolset's members to actions in pixels", () => {
    expect(parseAnthropicComputerAction("double_click", { coordinate: [300, 200] }, SCREEN)).toEqual([{ type: "click", x: 300, y: 200, button: "left", clicks: 2 }]);
    expect(parseAnthropicComputerAction("left_click", {}, SCREEN, { x: 5, y: 6 })).toEqual([{ type: "click", x: 5, y: 6, button: "left", clicks: 1 }]);
    expect(parseAnthropicComputerAction("left_click_drag", { start_coordinate: [200, 300], coordinate: [600, 300] }, SCREEN)).toEqual([
      { type: "drag", from: { x: 200, y: 300 }, to: { x: 600, y: 300 }, button: "left" }
    ]);
    expect(parseAnthropicComputerAction("scroll", { coordinate: [500, 400], scroll_direction: "down", scroll_amount: 3 }, SCREEN)).toEqual([
      { type: "scroll", x: 500, y: 400, direction: "down", amount: 3 }
    ]);
    expect(parseAnthropicComputerAction("key", { text: "Return", repeat: 2 }, SCREEN)).toEqual([{ type: "key", keys: "Return" }, { type: "key", keys: "Return" }]);
    expect(parseAnthropicComputerAction("wait", { duration: 1.5 }, SCREEN)).toEqual([{ type: "wait", ms: 1500 }]);
  });

  it("refuses what the desktop does not do, and coordinates off the screen", () => {
    expect(() => parseAnthropicComputerAction("zoom", { region: [0, 0, 10, 10] }, SCREEN)).toThrow("'zoom' is not an action this desktop carries out");
    expect(() => parseAnthropicComputerAction("left_click", { coordinate: [1280, 0] }, SCREEN)).toThrow("coordinate[0] must be an integer from 0 to 1279");
    expect(parseAnthropicComputerAction("left_click", { coordinate: [1, 1], text: "shift" }, SCREEN)).toEqual([{ type: "click", x: 1, y: 1, button: "left", clicks: 1, modifiers: ["shift"] }]);
  });

  it("declares the toolset with the members it cannot carry out disabled, or the beta tool with its header", () => {
    expect(anthropicComputerTool("computer_toolset_20260801", SCREEN)).toEqual({
      tool: { type: "computer_toolset_20260801", configs: { zoom: { enabled: false } } },
      headers: {}
    });
    expect(anthropicComputerTool("computer_20251124", SCREEN)).toEqual({
      tool: { type: "computer_20251124", name: "computer", display_width_px: 1280, display_height_px: 800, display_number: 1 },
      headers: { "anthropic-beta": "computer-use-2025-11-24" }
    });
  });
});

describe("runAnthropicComputerUse", () => {
  it("sends no screenshot to another machine in local-only mode", async () => {
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    const send = vi.fn();
    const controller = new ComputerUseController({ desktop: new RecordingDesktop(), settleMs: 0 });
    try {
      await expect(runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fallbacks: "none", fetch: send as never })).rejects.toThrow(/OMEGA_LOCAL_ONLY/u);
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("runs a batch in order through the controller, stops at the first failure, and echoes toolset_name", async () => {
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = replay([
      reply("tool_use", [toolUse("t1", "screenshot", {})]),
      reply("tool_use", [
        toolUse("t2", "left_click", { coordinate: [640, 400] }),
        toolUse("t3", "type", { text: "hello" }),
        toolUse("t4", "zoom", { region: [0, 0, 10, 10] }),
        toolUse("t5", "key", { text: "Return" })
      ]),
      reply("end_turn", [{ type: "text", text: "Typed hello." }])
    ]);
    const result = await runAnthropicComputerUse({ controller, model: "claude-opus-5-5", apiKey: "test-key", task: "type hello", fallbacks: "none", fetch: wire.fetch });
    expect(wire.sent[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(wire.sent[0]!.headers).toMatchObject({ "x-api-key": "test-key", "anthropic-version": "2023-06-01" });
    expect(wire.sent[0]!.headers["anthropic-beta"]).toBeUndefined();
    expect(wire.sent[0]!.body).toMatchObject({ max_tokens: 32_000 });
    expect(desktop.performed).toEqual([{ type: "click", x: 640, y: 400, button: "left", clicks: 1 }, { type: "type", text: "hello" }]);
    const second = (wire.sent[1]!.body as { messages: { content: unknown }[] }).messages.at(-1)!.content;
    expect(second).toEqual([{ type: "tool_result", tool_use_id: "t1", toolset_name: "computer", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "<png>" } }] }]);
    const third = (wire.sent[2]!.body as { messages: { content: unknown }[] }).messages.at(-1)!.content;
    expect(third).toEqual([
      { type: "tool_result", tool_use_id: "t2", toolset_name: "computer", content: [{ type: "text", text: "OK" }] },
      { type: "tool_result", tool_use_id: "t3", toolset_name: "computer", content: [{ type: "text", text: "OK" }] },
      { type: "tool_result", tool_use_id: "t4", toolset_name: "computer", is_error: true, content: "'zoom' is not an action this desktop carries out" },
      { type: "tool_result", tool_use_id: "t5", toolset_name: "computer", is_error: true, content: ANTHROPIC_NOT_EXECUTED }
    ]);
    expect(result).toMatchObject({ text: "Typed hello.", turns: 3, finished: true });
  });

  it("sends the caller's own output limit as it is", async () => {
    const wire = replay([reply("end_turn", [{ type: "text", text: "Done." }])]);
    await runAnthropicComputerUse({ controller: new ComputerUseController({ desktop: new RecordingDesktop(), settleMs: 0 }), model: "claude-opus-5-5", apiKey: "k", task: "t", maxTokens: 900, fetch: wire.fetch });
    expect(wire.sent[0]!.body).toMatchObject({ max_tokens: 900 });
  });

  it("speaks the beta tool: the action in input.action, a screenshot after each action, the beta header", async () => {
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy: { approvalThreshold: "medium" } });
    const wire = replay([
      reply("tool_use", [{ type: "tool_use", id: "t1", name: "computer", input: { action: "left_click", coordinate: [10, 10] } }]),
      reply("end_turn", [{ type: "text", text: "The click was refused." }])
    ]);
    await runAnthropicComputerUse({ controller, model: "claude-opus-4-6", apiKey: "k", task: "click", version: "computer_20251124", fallbacks: "none", fetch: wire.fetch });
    expect(wire.sent[0]!.headers["anthropic-beta"]).toBe("computer-use-2025-11-24");
    expect(desktop.performed).toEqual([]);
    const answer = (wire.sent[1]!.body as { messages: { content: Record<string, unknown>[] }[] }).messages.at(-1)!.content[0]!;
    expect(answer).toMatchObject({ type: "tool_result", tool_use_id: "t1", is_error: true });
    expect(answer.toolset_name).toBeUndefined();
    expect(String(answer.content)).toContain("needs approval");
  });

  it("reports a safety refusal as unfinished, with its category, instead of a finished run", async () => {
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    // The shape of the refusal a live run on claude-opus-5-5 returned on 2026-10-08.
    const refusal = { request: {}, status: 200, response: {
      id: "msg", type: "message", role: "assistant", stop_reason: "refusal", content: [],
      stop_details: { type: "refusal", category: "cyber", explanation: "This request triggered restrictions on violative cyber content." }
    } };
    const wire = replay([reply("tool_use", [{ type: "text", text: "I'll take a screenshot." }, toolUse("t1", "screenshot", {})]), refusal]);
    const result = await runAnthropicComputerUse({ controller, model: "claude-opus-5-5", apiKey: "k", task: "type in the terminal", fetch: wire.fetch });
    expect(result).toMatchObject({ turns: 2, finished: false, stopReason: "refusal (cyber)" });
    expect(result.text).toBe("This request triggered restrictions on violative cyber content.");
  });

  it("asks for Anthropic's server-side fallback on a default call", async () => {
    const controller = new ComputerUseController({ desktop: new RecordingDesktop(), settleMs: 0 });
    const wire = replay([reply("end_turn", [{ type: "text", text: "done" }])]);
    const result = await runAnthropicComputerUse({ controller, model: "claude-opus-5-5", apiKey: "k", task: "t", fetch: wire.fetch });
    expect(wire.sent[0]!.headers["anthropic-beta"]).toBe("server-side-fallback-2026-07-01");
    expect(wire.sent[0]!.body).toMatchObject({ fallbacks: "default" });
    expect(result).toMatchObject({ finished: true });
    expect(result.stopReason).toBeUndefined();
  });

  it('sends no fallback header or body with fallbacks "none"', async () => {
    const controller = new ComputerUseController({ desktop: new RecordingDesktop(), settleMs: 0 });
    const wire = replay([reply("end_turn", [{ type: "text", text: "done" }])]);
    await runAnthropicComputerUse({ controller, model: "claude-opus-5-5", apiKey: "k", task: "t", fallbacks: "none", fetch: wire.fetch });
    expect(wire.sent[0]!.headers["anthropic-beta"] ?? "").not.toContain("server-side-fallback");
    expect(wire.sent[0]!.body).not.toHaveProperty("fallbacks");
  });

  it('still sends the fallback header and body with an explicit fallbacks "default"', async () => {
    const controller = new ComputerUseController({ desktop: new RecordingDesktop(), settleMs: 0 });
    const wire = replay([reply("end_turn", [{ type: "text", text: "done" }])]);
    await runAnthropicComputerUse({ controller, model: "claude-opus-5-5", apiKey: "k", task: "t", fallbacks: "default", fetch: wire.fetch });
    expect(wire.sent[0]!.headers["anthropic-beta"]).toBe("server-side-fallback-2026-07-01");
    expect(wire.sent[0]!.body).toMatchObject({ fallbacks: "default" });
  });

  it("joins the beta tool's header and the fallback beta on a default computer_20251124 call", async () => {
    const controller = new ComputerUseController({ desktop: new RecordingDesktop(), settleMs: 0 });
    const wire = replay([reply("end_turn", [{ type: "text", text: "done" }])]);
    await runAnthropicComputerUse({ controller, model: "claude-opus-4-6", apiKey: "k", task: "t", version: "computer_20251124", fetch: wire.fetch });
    expect(wire.sent[0]!.headers["anthropic-beta"]).toBe("computer-use-2025-11-24,server-side-fallback-2026-07-01");
    expect(wire.sent[0]!.body).toMatchObject({ fallbacks: "default" });
  });

  it('refuses a fallbacks value other than "default" or "none" before any request', async () => {
    const controller = new ComputerUseController({ desktop: new RecordingDesktop(), settleMs: 0 });
    const wire = replay([reply("end_turn", [{ type: "text", text: "done" }])]);
    const options = { controller, model: "claude-opus-5-5", apiKey: "k", task: "t", fallbacks: "off", fetch: wire.fetch } as unknown as Parameters<typeof runAnthropicComputerUse>[0];
    await expect(runAnthropicComputerUse(options)).rejects.toThrow('fallbacks must be "default" or "none"');
    expect(wire.sent).toHaveLength(0);
  });
});
