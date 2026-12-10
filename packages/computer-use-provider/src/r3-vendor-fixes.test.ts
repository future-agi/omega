import { describe, expect, it } from "vitest";

import type { ComputerAction, ComputerPoint } from "./actions.js";
import { ComputerUseController } from "./controller.js";
import { parseAnthropicComputerAction, runAnthropicComputerUse } from "./native-anthropic.js";
import { parseOpenAIComputerAction, runOpenAIComputerUse } from "./native-openai.js";
import { replay } from "./native.test-support.js";
import { RecordingDesktop, TEST_PNG } from "./test-desktop.test-support.js";

const SCREEN = { width: 1280, height: 800 };
const PNG_URL = `data:image/png;base64,${Buffer.from(TEST_PNG).toString("base64")}`;

/** A desktop that reports where its pointer really is, and can fail the next screenshot. */
class PointerDesktop extends RecordingDesktop {
  at: ComputerPoint = { x: 0, y: 0 };
  failScreenshots = 0;
  queries = 0;
  override async screenshot(): Promise<Uint8Array> {
    if (this.failScreenshots > 0) {
      this.failScreenshots -= 1;
      throw new Error("capture failed");
    }
    return super.screenshot();
  }
  override async perform(action: Exclude<ComputerAction, { readonly type: "screenshot" }>): Promise<void> {
    await super.perform(action);
    if (action.type === "move" || action.type === "click" || action.type === "scroll") this.at = { x: action.x, y: action.y };
  }
  async cursorPosition(): Promise<ComputerPoint> {
    this.queries += 1;
    return this.at;
  }
}

/** Keeps every request body unscrubbed, so an empty image URL is visible. */
function rawReplay(responses: readonly unknown[]) {
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const response = responses[bodies.length - 1];
    if (response === undefined) throw new Error(`no response for request ${bodies.length}`);
    return new Response(JSON.stringify(response), { status: 200 });
  }) as typeof fetch;
  return { fetch: fetchImpl, bodies };
}

const anthropicReply = (stop: string, content: unknown[]) => ({ request: {}, status: 200, response: { stop_reason: stop, content } });
const use = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, toolset_name: "computer", input });
const openaiResponse = (id: string, output: unknown[]) => ({ id, output });
const message = (text: string) => ({ type: "message", content: [{ type: "output_text", text }] });

describe("Anthropic: the pointer after a failed call", () => {
  it("asks the desktop where the pointer is before an implicit click, instead of reusing the cached point", async () => {
    const desktop = new PointerDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    let moves = 0;
    // The second move takes effect, then its capture fails: the call fails with the pointer at B.
    const original = desktop.perform.bind(desktop);
    desktop.perform = async (action) => {
      await original(action);
      if (action.type === "move" && ++moves === 2) desktop.failScreenshots = 1;
    };
    const wire = replay([
      anthropicReply("tool_use", [use("a", "mouse_move", { coordinate: [100, 100] })]),
      anthropicReply("tool_use", [use("b", "mouse_move", { coordinate: [600, 400] })]),
      anthropicReply("tool_use", [use("c", "left_click", {})]),
      anthropicReply("end_turn", [])
    ]);
    const run = await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    expect(run.calls.map((call) => call.outcome.ok)).toEqual([true, false, true]);
    expect(desktop.queries).toBe(1);
    expect(desktop.performed.at(-1)).toEqual({ type: "click", x: 600, y: 400, button: "left", clicks: 1 });
    // The query went through the controller: it is in the record, under the call's tool.
    const query = controller.record.events().find((event) => event.kind === "action" && event.action?.type === "cursor_position");
    expect(query).toMatchObject({ tool: "anthropic.left_click" });
    expect(run.calls[2]!.outcome.seqs[0]).toBe(query!.seq);
  });

  it("fails the implicit click, without input, when the governed pointer query is refused", async () => {
    const desktop = new PointerDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy: { deniedActions: ["cursor_position"] } });
    const wire = replay([
      anthropicReply("tool_use", [use("a", "mouse_move", { coordinate: [100, 100] }), use("x", "zoom", {})]),
      anthropicReply("tool_use", [use("c", "left_click", {})]),
      anthropicReply("end_turn", [])
    ]);
    const run = await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    expect(run.calls.map((call) => call.outcome.ok)).toEqual([true, false, false]);
    expect(run.calls[2]!.outcome.error).toContain("'cursor_position' actions are not allowed");
    expect(desktop.performed).toEqual([{ type: "move", x: 100, y: 100 }]);
  });

  it("keeps using the cached point after successful calls", async () => {
    const desktop = new PointerDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = replay([
      anthropicReply("tool_use", [use("a", "mouse_move", { coordinate: [100, 100] }), use("c", "left_click", {})]),
      anthropicReply("end_turn", [])
    ]);
    await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    expect(desktop.queries).toBe(0);
    expect(desktop.performed.at(-1)).toMatchObject({ type: "click", x: 100, y: 100 });
  });
});

describe("Anthropic: scroll_amount above the step cap", () => {
  it("scrolls the 20-step cap instead of failing the batch", async () => {
    expect(parseAnthropicComputerAction("scroll", { coordinate: [5, 5], scroll_direction: "down", scroll_amount: 30 }, SCREEN)).toEqual([
      { type: "scroll", x: 5, y: 5, direction: "down", amount: 20 }
    ]);
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = replay([
      anthropicReply("tool_use", [use("s", "scroll", { coordinate: [5, 5], scroll_direction: "down", scroll_amount: 30 }), use("k", "key", { text: "Return" })]),
      anthropicReply("end_turn", [])
    ]);
    const run = await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    expect(run.calls.map((call) => call.outcome.ok)).toEqual([true, true]);
    expect(desktop.performed).toEqual([{ type: "scroll", x: 5, y: 5, direction: "down", amount: 20 }, { type: "key", keys: "Return" }]);
  });

  it("still refuses counts that are not positive integers", () => {
    for (const amount of [0, -3, 2.5, "3"]) {
      expect(() => parseAnthropicComputerAction("scroll", { coordinate: [5, 5], scroll_direction: "down", scroll_amount: amount }, SCREEN)).toThrow("amount");
    }
  });
});

describe("OpenAI: type longer than one action carries", () => {
  it("splits the text into validated chunks on code point boundaries", () => {
    const text = `${"a".repeat(1999)}\u{1F600}${"b".repeat(2001)}`;
    const actions = parseOpenAIComputerAction({ type: "type", text }, SCREEN);
    const chunks = actions.map((action) => (action.type === "type" ? action.text : ""));
    expect(chunks.join("")).toBe(text);
    expect(chunks.map((chunk) => chunk.length)).toEqual([1999, 2000, 3]);
    for (const chunk of chunks) expect(chunk).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(parseOpenAIComputerAction({ type: "type", text: "hi" }, SCREEN)).toEqual([{ type: "type", text: "hi" }]);
    expect(() => parseOpenAIComputerAction({ type: "type", text: "" }, SCREEN)).toThrow("non-empty");
  });

  it("types every chunk, then the rest of the call, each chunk asked about when flagged", async () => {
    const desktop = new RecordingDesktop();
    const asked: string[] = [];
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy: { approve: (request) => { asked.push(request.reason); return true; } } });
    const text = "x".repeat(2001);
    const wire = replay([
      openaiResponse("r1", [{ type: "computer_call", call_id: "c1", actions: [{ type: "type", text }, { type: "keypress", keys: ["CTRL", "S"] }],
        pending_safety_checks: [{ id: "s", code: "c", message: "flagged" }] }]),
      openaiResponse("r2", [message("saved")])
    ].map((response) => ({ request: {}, status: 200, response })));
    const run = await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    expect(run.calls[0]!.outcome.ok).toBe(true);
    expect(asked.map((reason) => reason.replace(/^.*\(/, "("))).toEqual(["(action 1 of 3)", "(action 2 of 3)", "(action 3 of 3)"]);
    expect(desktop.performed).toEqual([{ type: "type", text: "x".repeat(2000) }, { type: "type", text: "x" }, { type: "key", keys: "CTRL+s" }]);
  });
});

describe("OpenAI: a call that fails before any screenshot", () => {
  it("answers with a governed recovery screenshot, never an empty image", async () => {
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = rawReplay([
      openaiResponse("r1", [{ type: "computer_call", call_id: "c1", actions: [{ type: "keypress", keys: [] }] }]),
      openaiResponse("r2", [message("ok")])
    ]);
    const run = await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    expect(run.calls[0]!.outcome.ok).toBe(false);
    expect(desktop.performed).toEqual([]);
    const output = (wire.bodies[1]!.input as { output: { image_url: string } }[])[0]!.output;
    expect(output.image_url).toBe(PNG_URL);
    expect(controller.record.events().some((event) => event.kind === "screenshot" && event.tool === "openai.keypress")).toBe(true);
    expect(run).toMatchObject({ finished: true });
  });

  it("ends the run locally with a clear reason when no screenshot may be taken", async () => {
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy: { deniedActions: ["screenshot"] } });
    const wire = rawReplay([
      openaiResponse("r1", [{ type: "computer_call", call_id: "c1", actions: [{ type: "keypress", keys: [] }] }]),
      openaiResponse("r2", [message("ok")])
    ]);
    const run = await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    expect(wire.bodies).toHaveLength(1);
    expect(run).toMatchObject({ finished: false, turns: 1 });
    expect(run.stopReason).toMatch(/no screenshot/);
    expect(desktop.performed).toEqual([]);
  });
});
