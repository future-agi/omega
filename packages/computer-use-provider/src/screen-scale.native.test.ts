import { describe, expect, it } from "vitest";

import { ComputerUseController } from "./controller.js";
import { pngSize } from "./desktop.js";
import { runAnthropicComputerUse } from "./native-anthropic.js";
import { runGeminiComputerUse } from "./native-gemini.js";
import { runOpenAIComputerUse } from "./native-openai.js";
import { capturingFetch, imageSizes, makePng, SizedDesktop } from "./screen-scale.test-support.js";

const BIG = { width: 2880, height: 1800 };
const anthropicReply = (stop: string, content: unknown[]) => ({ id: "msg", type: "message", role: "assistant", stop_reason: stop, content });
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, toolset_name: "computer", input });
// The beta tool names the action in its input.
const beta = (id: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name: "computer", input });
const lastContent = (body: unknown) => (body as { messages: { content: unknown }[] }).messages.at(-1)!.content;

describe("Anthropic: screenshots fitted to the tier, coordinates scaled back", () => {
  it("declares the scaled screen, scales the image the model sees and maps its click back to real pixels", async () => {
    const desktop = new SizedDesktop(BIG);
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = capturingFetch([
      anthropicReply("tool_use", [beta("t1", { action: "screenshot" })]),
      anthropicReply("tool_use", [beta("t2", { action: "left_click", coordinate: [100, 50] }), beta("t3", { action: "cursor_position" })]),
      anthropicReply("end_turn", [{ type: "text", text: "done" }])
    ]);
    const result = await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", version: "computer_20251124", fetch: wire.fetch });
    // Tier 1568 / 1.15 MP: 2880x1800 -> 1356x847 (the pixel budget binds).
    const tool = (wire.bodies[0] as { tools: { display_width_px: number; display_height_px: number }[] }).tools[0]!;
    expect(tool).toMatchObject({ display_width_px: 1356, display_height_px: 847 });
    expect(imageSizes(lastContent(wire.bodies[1]))).toEqual([{ width: 1356, height: 847 }]);
    expect(desktop.performed[0]).toMatchObject({ type: "click", x: expect.any(Number), y: expect.any(Number) });
    const click = desktop.performed[0] as { x: number; y: number };
    expect(Math.abs(click.x - 100 * (2880 / 1356))).toBeLessThan(2880 / 1356);
    expect(Math.abs(click.y - 50 * (1800 / 847))).toBeLessThan(1800 / 847);
    expect(result.finished).toBe(true);
  });

  it("uses the larger tier for the toolset, so 3840x1200 is sent at 2576 px", async () => {
    const desktop = new SizedDesktop({ width: 3840, height: 1200 });
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = capturingFetch([anthropicReply("tool_use", [toolUse("t1", "screenshot", {})]), anthropicReply("end_turn", [])]);
    await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    const [size] = imageSizes(lastContent(wire.bodies[1]));
    expect(size).toEqual({ width: 2576, height: 805 });
    expect(size!.width * size!.height).toBeLessThanOrEqual(3_750_000);
  });

  it("sends the cursor position in the model's pixels, not the real screen's", async () => {
    const desktop = new SizedDesktop(BIG) as SizedDesktop & { cursorPosition: () => Promise<{ x: number; y: number }> };
    desktop.cursorPosition = async () => ({ x: 1440, y: 900 });
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = capturingFetch([anthropicReply("tool_use", [beta("t1", { action: "cursor_position" })]), anthropicReply("end_turn", [])]);
    await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", version: "computer_20251124", fetch: wire.fetch });
    expect(JSON.stringify(lastContent(wire.bodies[1]))).toContain("Cursor position: (678, 423)");
  });

  it("does nothing to a screen that fits", async () => {
    const desktop = new SizedDesktop({ width: 1280, height: 800 });
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = capturingFetch([anthropicReply("tool_use", [beta("t1", { action: "screenshot" }), beta("t2", { action: "left_click", coordinate: [1279, 799] })]), anthropicReply("end_turn", [])]);
    await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", version: "computer_20251124", fetch: wire.fetch });
    expect(imageSizes(lastContent(wire.bodies[1]))).toEqual([{ width: 1280, height: 800 }, { width: 1280, height: 800 }]); // the screenshot, and the one after the click
    expect(desktop.performed[0]).toMatchObject({ x: 1279, y: 799 });
  });

  it("is on by default and `downscaleScreenshots: false` sends the full screen as before", async () => {
    const desktop = new SizedDesktop(BIG);
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = capturingFetch([anthropicReply("tool_use", [beta("t1", { action: "screenshot" }), beta("t2", { action: "left_click", coordinate: [2000, 1000] })]), anthropicReply("end_turn", [])]);
    await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", version: "computer_20251124", downscaleScreenshots: false, fetch: wire.fetch });
    expect((wire.bodies[0] as { tools: Record<string, unknown>[] }).tools[0]).toMatchObject({ display_width_px: 2880, display_height_px: 1800 });
    expect(imageSizes(lastContent(wire.bodies[1]))).toEqual([BIG, BIG]);
    expect(desktop.performed[0]).toMatchObject({ x: 2000, y: 1000 });
  });

  it("refuses to send an oversize image it cannot scale, and says which limit", async () => {
    const desktop = new SizedDesktop(BIG, makePng(BIG.width, 100, undefined, { depth: 16 }));
    // The desktop reports 2880x1800 but returns a 16-bit PNG the resizer cannot read.
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = capturingFetch([anthropicReply("tool_use", [beta("t1", { action: "screenshot" })]), anthropicReply("end_turn", [])]);
    await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", version: "computer_20251124", fetch: wire.fetch });
    const answer = (lastContent(wire.bodies[1]) as Record<string, unknown>[])[0]!;
    expect(answer.is_error).toBe(true);
    expect(String(answer.content)).toMatch(/1568 px.*1150000 pixels/);
    expect(imageSizes(wire.bodies)).toEqual([]);
  });

  it("scales a zoom region in the model's pixels to the real screen and fits the image", async () => {
    const desktop = new SizedDesktop(BIG) as SizedDesktop & { zoom: (region: readonly number[]) => Promise<Uint8Array> };
    const regions: (readonly number[])[] = [];
    desktop.zoom = async (region) => { regions.push(region); return makePng(region[2]! - region[0]!, region[3]! - region[1]!); };
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = capturingFetch([anthropicReply("tool_use", [toolUse("t1", "zoom", { region: [0, 0, 676, 422] })]), anthropicReply("end_turn", [])]);
    await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", version: "computer_toolset_20260801", fetch: wire.fetch });
    expect(regions).toHaveLength(1);
    const [x0, y0, x1, y1] = regions[0]!;
    expect([x0, y0]).toEqual([0, 0]);
    expect(x1! - x0!).toBeGreaterThan(676);
    expect(y1! - y0!).toBeGreaterThan(422);
    expect(x1).toBeLessThanOrEqual(2880);
  });
});

describe("Anthropic: the zoom cap", () => {
  const zoomRun = async (options: Record<string, unknown>, region: number[] = [0, 0, 2000, 1000]) => {
    const desktop = new SizedDesktop({ width: 3840, height: 2160 }) as SizedDesktop & { zoom: (region: readonly number[]) => Promise<Uint8Array> };
    desktop.zoom = async (region) => makePng(region[2]! - region[0]!, region[3]! - region[1]!);
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = capturingFetch([anthropicReply("tool_use", [toolUse("t1", "zoom", { region })]), anthropicReply("end_turn", [])]);
    await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch, ...options });
    return { answer: (lastContent(wire.bodies[1]) as Record<string, unknown>[])[0]!, sizes: imageSizes(wire.bodies[1]) };
  };

  it("with downscaleScreenshots: false keeps the 1568 px zoom cap it had before", async () => {
    const { answer } = await zoomRun({ downscaleScreenshots: false });
    expect(answer.is_error).toBe(true);
    expect(String(answer.content)).toContain("at most 1568 pixels");
  });

  it("on the 2576 tier accepts a region that covers up to 2576 real pixels and sends an image within the tier", async () => {
    const { answer, sizes } = await zoomRun({}, [0, 0, 1500, 800]);
    expect(answer.is_error).toBeUndefined();
    expect(sizes).toHaveLength(1);
    expect(Math.max(sizes[0]!.width, sizes[0]!.height)).toBeLessThanOrEqual(2576);
  });

  it("refuses a model region that covers more than 2576 real pixels, in words the model can act on", async () => {
    const { answer } = await zoomRun({}, [0, 0, 2000, 1000]);
    expect(answer.is_error).toBe(true);
    expect(String(answer.content)).toContain("zoom a smaller region");
  });
});

describe("OpenAI: screenshots fitted to 1440x900, coordinates scaled back", () => {
  it("declares the scaled display for the preview tool, scales images and maps a click", async () => {
    const desktop = new SizedDesktop(BIG);
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = capturingFetch([
      { id: "r1", output: [{ type: "computer_call", call_id: "c1", action: { type: "click", button: "left", x: 100, y: 50 } }] },
      { id: "r2", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] }
    ]);
    await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", version: "computer_use_preview", fetch: wire.fetch });
    expect((wire.bodies[0] as { tools: unknown[] }).tools[0]).toMatchObject({ display_width: 1440, display_height: 900 });
    expect(imageSizes(wire.bodies[1])).toEqual([{ width: 1440, height: 900 }]);
    expect(desktop.performed[0]).toEqual({ type: "click", x: 201, y: 101, button: "left", clicks: 1 });
  });

  it("`downscaleScreenshots: false` sends the full screen and unscaled coordinates", async () => {
    const desktop = new SizedDesktop(BIG);
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = capturingFetch([
      { id: "r1", output: [{ type: "computer_call", call_id: "c1", action: { type: "click", button: "left", x: 100, y: 50 } }] },
      { id: "r2", output: [] }
    ]);
    await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", version: "computer_use_preview", downscaleScreenshots: false, fetch: wire.fetch });
    expect((wire.bodies[0] as { tools: unknown[] }).tools[0]).toMatchObject({ display_width: 2880, display_height: 1800 });
    expect(imageSizes(wire.bodies[1])).toEqual([BIG]);
    expect(desktop.performed[0]).toMatchObject({ x: 100, y: 50 });
  });

  it("ends the run unfinished, naming the limit, when the image cannot be scaled", async () => {
    const desktop = new SizedDesktop(BIG, makePng(BIG.width, 100, undefined, { interlace: 1 }));
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = capturingFetch([{ id: "r1", output: [{ type: "computer_call", call_id: "c1", action: { type: "screenshot" } }] }, { id: "r2", output: [] }]);
    const result = await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    expect(result.finished).toBe(false);
    expect(result.stopReason).toMatch(/1440 px/);
    expect(imageSizes(wire.bodies)).toEqual([]);
  });
});

describe("Gemini: screenshots fitted to 1440x900; the 0-999 grid needs no coordinate change", () => {
  it("sends the opening and later screenshots at the fitted size and still clicks the same real pixel", async () => {
    const desktop = new SizedDesktop(BIG);
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const call = { functionCall: { id: "c1", name: "click", args: { x: 500, y: 500 } } };
    const wire = capturingFetch([
      { candidates: [{ content: { role: "model", parts: [call] } }] },
      { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] }
    ]);
    await runGeminiComputerUse({ controller, url: "https://gemini.test", headers: async () => ({}), task: "t", fetch: wire.fetch });
    expect(imageSizes(wire.bodies[0])).toEqual([{ width: 1440, height: 900 }]);
    expect(imageSizes(wire.bodies[1]).at(-1)).toEqual({ width: 1440, height: 900 });
    expect(desktop.performed[0]).toMatchObject({ type: "click", x: 1440, y: 900 });
  });

  it("`downscaleScreenshots: false` sends the full image", async () => {
    const desktop = new SizedDesktop(BIG);
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = capturingFetch([{ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] }]);
    await runGeminiComputerUse({ controller, url: "https://gemini.test", headers: async () => ({}), task: "t", downscaleScreenshots: false, fetch: wire.fetch });
    expect(imageSizes(wire.bodies[0])).toEqual([BIG]);
  });

  it("refuses an opening image it cannot scale, naming the limit, without calling the vendor", async () => {
    const desktop = new SizedDesktop(BIG, makePng(BIG.width, 100, undefined, { depth: 16 }));
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = capturingFetch([]);
    const result = await runGeminiComputerUse({ controller, url: "https://gemini.test", headers: async () => ({}), task: "t", fetch: wire.fetch });
    expect(result.finished).toBe(false);
    expect(result.stopReason).toMatch(/1440 px/);
    expect(wire.bodies).toEqual([]);
  });
});

describe("an action that ran before its screenshot could not be scaled", () => {
  const UNREADABLE = () => makePng(BIG.width, BIG.height, undefined, { depth: 16 });

  it("Anthropic: ends the run unfinished naming the limit, after one click, and does not report the click as failed", async () => {
    // Anthropic takes no opening screenshot: the click's own after-screenshot is the first.
    const desktop = new SizedDesktop(BIG, [UNREADABLE()]);
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = capturingFetch([
      anthropicReply("tool_use", [beta("t1", { action: "left_click", coordinate: [100, 50] })]),
      anthropicReply("end_turn", [{ type: "text", text: "done" }])
    ]);
    const result = await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", version: "computer_20251124", fetch: wire.fetch, maxTurns: 5 });
    expect(desktop.performed.filter((action) => action.type === "click")).toHaveLength(1);
    expect(result.finished).toBe(false);
    expect(result.stopReason).toMatch(/1568 px/);
    // The model is not asked again, so it cannot retry a click that already happened.
    expect(wire.bodies).toHaveLength(1);
    expect(result.calls).toHaveLength(1);
  });

  it("Gemini: a screenshot after the opening one that cannot be scaled ends the run unfinished, naming the limit", async () => {
    const desktop = new SizedDesktop(BIG, [makePng(BIG.width, BIG.height), UNREADABLE()]);
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const call = { functionCall: { id: "c1", name: "click", args: { x: 500, y: 500 } } };
    const wire = capturingFetch([
      { candidates: [{ content: { role: "model", parts: [call] } }] },
      { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] }
    ]);
    const result = await runGeminiComputerUse({ controller, url: "https://gemini.test", headers: async () => ({}), task: "t", fetch: wire.fetch });
    expect(desktop.performed.filter((action) => action.type === "click")).toHaveLength(1);
    expect(result.finished).toBe(false);
    expect(result.stopReason).toMatch(/1440 px/);
    expect(wire.bodies).toHaveLength(1);
  });
});

describe("a toolset member that answers without an image", () => {
  it("is not failed or stopped by an image it does not send", async () => {
    const desktop = new SizedDesktop(BIG, [makePng(BIG.width, BIG.height, undefined, { depth: 16 })]);
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = capturingFetch([anthropicReply("tool_use", [toolUse("t1", "left_click", { coordinate: [100, 50] })]), anthropicReply("end_turn", [{ type: "text", text: "done" }])]);
    const result = await runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch, maxTurns: 5 });
    expect(result.finished).toBe(true);
    expect((lastContent(wire.bodies[1]) as Record<string, unknown>[])[0]!.is_error).toBeUndefined();
  });
});

describe("downscaleScreenshots is read from the options object only", () => {
  it("a polluted Object.prototype.downscaleScreenshots = false does not turn the scaling off", async () => {
    Object.defineProperty(Object.prototype, "downscaleScreenshots", { value: false, configurable: true, writable: true });
    try {
      const run = async (go: (controller: ComputerUseController, fetch: typeof globalThis.fetch) => Promise<unknown>, replies: unknown[]) => {
        const controller = new ComputerUseController({ desktop: new SizedDesktop(BIG), settleMs: 0 });
        const wire = capturingFetch(replies);
        await go(controller, wire.fetch);
        return wire.bodies;
      };
      const anthropic = await run((controller, fetch) => runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", version: "computer_20251124", fetch }), [anthropicReply("end_turn", [])]);
      expect((anthropic[0] as { tools: { display_width_px: number }[] }).tools[0]!.display_width_px).toBe(1356);
      const openai = await run((controller, fetch) => runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", version: "computer_use_preview", fetch }), [{ id: "r1", output: [] }]);
      expect((openai[0] as { tools: { display_width: number }[] }).tools[0]!.display_width).toBe(1440);
      const gemini = await run((controller, fetch) => runGeminiComputerUse({ controller, url: "https://gemini.test", headers: async () => ({}), task: "t", fetch }), [{ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] }]);
      expect(imageSizes(gemini[0])).toEqual([{ width: 1440, height: 900 }]);
    } finally {
      delete (Object.prototype as Record<string, unknown>).downscaleScreenshots;
    }
  });
});

it("PNG helper sanity: makePng writes a readable header", () => {
  expect(pngSize(makePng(30, 20))).toEqual({ width: 30, height: 20 });
});
