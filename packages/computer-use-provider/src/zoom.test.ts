import { describe, expect, it, vi } from "vitest";

import { COMPUTER_ZOOM_MAX_SIZE, COMPUTER_ZOOM_MIN_SIZE, ComputerActionError, parseComputerAction, type ComputerAction } from "./actions.js";
import type { CommandOptions, CommandResult, CommandRunner } from "./command-runner.js";
import { ComputerUseController, ComputerUseRefusedError } from "./controller.js";
import { pngSize } from "./desktop.js";
import { DockerDesktop } from "./docker-desktop.js";
import { anthropicComputerTool, parseAnthropicComputerAction, runAnthropicComputerUse } from "./native-anthropic.js";
import { replay } from "./native.test-support.js";
import { computerActionRisk, decideComputerAction } from "./policy.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { describeComputerAction, formatComputerUseEvent } from "./session-record.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";

const SCREEN = { width: 1280, height: 800 };

/** A PNG header of the given size: enough for `isPng` and `pngSize`. */
function pngOf(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(29);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set([8, 2, 0, 0, 0], 24);
  return bytes;
}

type Region = readonly [number, number, number, number];

/** A desktop that captures exact regions: each zoom returns a PNG of the region's size. */
class ZoomingDesktop extends RecordingDesktop {
  readonly zooms: Region[] = [];
  /** Overrides the PNG a zoom returns, to test the size check. */
  reply: ((region: Region) => Uint8Array) | undefined;

  async zoom(region: Region): Promise<Uint8Array> {
    this.zooms.push(region);
    return this.reply?.(region) ?? pngOf(region[2] - region[0], region[3] - region[1]);
  }
}

describe("zoom: the region is validated", () => {
  it("names the size limits as exported constants", () => {
    expect(COMPUTER_ZOOM_MIN_SIZE).toBe(8);
    expect(COMPUTER_ZOOM_MAX_SIZE).toBe(2576); // the largest vendor image tier (it was the 1568 tier)
  });

  it("accepts a region inside the screen, the end corner exclusive", () => {
    expect(parseComputerAction({ type: "zoom", region: [4, 8, 16, 20] }, SCREEN)).toEqual({ type: "zoom", region: [4, 8, 16, 20] });
    expect(parseComputerAction({ type: "zoom", region: [0, 0, 1280, 800] }, SCREEN)).toEqual({ type: "zoom", region: [0, 0, 1280, 800] });
  });

  it.each([
    ["missing", undefined, "region must be [x0, y0, x1, y1]"],
    ["not four numbers", [0, 0, 10], "region must be [x0, y0, x1, y1]"],
    ["not integers", [0.5, 0, 10, 10], "region[0] must be an integer"],
    ["off the left", [-1, 0, 10, 10], "region[0] must be an integer from 0 to 1279"],
    ["past the right edge", [1200, 0, 1281, 100], "region[2] must be an integer from 1 to 1280"],
    ["past the bottom edge", [0, 700, 100, 801], "region[3] must be an integer from 1 to 800"],
    ["inverted horizontally", [100, 0, 50, 100], "x0 must be less than x1"],
    ["inverted vertically", [0, 100, 100, 50], "y0 must be less than y1"],
    ["empty", [10, 10, 10, 30], "x0 must be less than x1"],
    ["too narrow", [0, 0, COMPUTER_ZOOM_MIN_SIZE - 1, 100], `at least ${COMPUTER_ZOOM_MIN_SIZE}`],
    ["too short", [0, 0, 100, COMPUTER_ZOOM_MIN_SIZE - 1], `at least ${COMPUTER_ZOOM_MIN_SIZE}`]
  ])("refuses a region %s", (_name, region, message) => {
    expect(() => parseComputerAction({ type: "zoom", region }, SCREEN)).toThrow(ComputerActionError);
    expect(() => parseComputerAction({ type: "zoom", region }, SCREEN)).toThrow(message);
  });

  it("refuses a region larger than the maximum on either side", () => {
    const big = { width: 3840, height: 3000 }; // taller than the cap, so the height check is the one that fires
    expect(parseComputerAction({ type: "zoom", region: [0, 0, COMPUTER_ZOOM_MAX_SIZE, 100] }, big)).toEqual({ type: "zoom", region: [0, 0, COMPUTER_ZOOM_MAX_SIZE, 100] });
    expect(() => parseComputerAction({ type: "zoom", region: [0, 0, COMPUTER_ZOOM_MAX_SIZE + 1, 100] }, big)).toThrow(`at most ${COMPUTER_ZOOM_MAX_SIZE}`);
    expect(() => parseComputerAction({ type: "zoom", region: [0, 0, 100, COMPUTER_ZOOM_MAX_SIZE + 1] }, big)).toThrow(`at most ${COMPUTER_ZOOM_MAX_SIZE}`);
  });

  it("parses Anthropic's zoom only where the desktop can zoom, refusing other fields", () => {
    expect(parseAnthropicComputerAction("zoom", { region: [4, 8, 16, 20] }, SCREEN, undefined, { zoom: true })).toEqual([{ type: "zoom", region: [4, 8, 16, 20] }]);
    expect(parseAnthropicComputerAction("zoom", { action: "zoom", region: [4, 8, 16, 20] }, SCREEN, undefined, { zoom: true })).toEqual([{ type: "zoom", region: [4, 8, 16, 20] }]);
    expect(() => parseAnthropicComputerAction("zoom", { region: [4, 8, 16, 20], coordinate: [1, 1] }, SCREEN, undefined, { zoom: true })).toThrow("'coordinate' is not supported on zoom");
    expect(() => parseAnthropicComputerAction("zoom", { region: [100, 0, 50, 100] }, SCREEN, undefined, { zoom: true })).toThrow("x0 must be less than x1");
    expect(() => parseAnthropicComputerAction("zoom", { region: [4, 8, 16, 20] }, SCREEN)).toThrow("'zoom' is not an action this desktop carries out");
    expect(() => parseAnthropicComputerAction("zoom", { region: [4, 8, 16, 20] }, SCREEN, undefined, { zoom: false })).toThrow("'zoom' is not an action this desktop carries out");
  });
});

describe("zoom: the controller returns exactly the region", () => {
  it("returns a PNG whose pixel size equals the region, and records it with its region", async () => {
    const desktop = new ZoomingDesktop();
    const screenshot = vi.spyOn(desktop, "screenshot");
    const controller = new ComputerUseController({ desktop });
    expect(controller.supportsZoom).toBe(true);
    const outcome = await controller.perform({ type: "zoom", region: [4, 8, 16, 20] }, { tool: "anthropic.zoom" });
    expect(desktop.zooms).toEqual([[4, 8, 16, 20]]);
    expect(pngSize(outcome.png!)).toEqual({ width: 12, height: 12 });
    expect(outcome.screenshot).toMatchObject({ width: 12, height: 12, seq: outcome.seq + 1 });
    expect(screenshot).not.toHaveBeenCalled(); // No full screenshot is taken instead of, or after, the zoom.
    // The record holds the zoom with its region, then the image it returned, as for any other action.
    const events = controller.record.events();
    const event = events.find((entry) => entry.seq === outcome.seq)!;
    expect(event).toMatchObject({ kind: "action", tool: "anthropic.zoom", action: { type: "zoom", region: [4, 8, 16, 20] }, risk: "low" });
    expect(formatComputerUseEvent(event)).toBe(`#${event.seq} action anthropic.zoom zoom 4,8 to 16,20 -> xedit`);
    const image = events.find((entry) => entry.seq === outcome.screenshot!.seq)!;
    expect(image.seq).toBe(event.seq + 1);
    expect(formatComputerUseEvent(image)).toBe(`#${image.seq} screenshot anthropic.zoom 12x12 png -> xedit`);
    expect(describeComputerAction({ type: "zoom", region: [4, 8, 16, 20] })).toBe("zoom 4,8 to 16,20");
  });

  it("refuses an image that is not exactly the region, and records the failure", async () => {
    const desktop = new ZoomingDesktop();
    desktop.reply = () => pngOf(1280, 800);
    const controller = new ComputerUseController({ desktop });
    await expect(controller.perform({ type: "zoom", region: [4, 8, 16, 20] })).rejects.toThrow("the desktop returned a 1280x800 image for a 12x12 zoom region");
    const kinds = controller.record.events().map((entry) => entry.kind);
    expect(kinds).toContain("action.failed");
    expect(kinds).not.toContain("screenshot");
  });

  it("checks the region against the screen before the desktop is asked", async () => {
    const desktop = new ZoomingDesktop();
    const controller = new ComputerUseController({ desktop });
    const outside = { type: "zoom", region: [1270, 0, 1290, 20] } as unknown as ComputerAction;
    await expect(controller.perform(outside)).rejects.toThrow("region[2] must be an integer from 1 to 1280");
    expect(desktop.zooms).toEqual([]);
    expect(controller.record.events().at(-1)?.kind).toBe("action.refused");
  });

  it("refuses zoom on a desktop that cannot capture an exact region, never substituting a screenshot", async () => {
    const desktop = new RecordingDesktop();
    const screenshot = vi.spyOn(desktop, "screenshot");
    const controller = new ComputerUseController({ desktop });
    expect(controller.supportsZoom).toBe(false);
    await expect(controller.perform({ type: "zoom", region: [4, 8, 16, 20] })).rejects.toThrow(ComputerUseRefusedError);
    await expect(controller.perform({ type: "zoom", region: [4, 8, 16, 20] })).rejects.toThrow("this desktop cannot capture an exact screen region");
    expect(screenshot).not.toHaveBeenCalled();
    expect(controller.record.events().at(-1)).toMatchObject({ kind: "action.refused", action: { type: "zoom", region: [4, 8, 16, 20] } });
  });
});

describe("zoom: policy like a screenshot", () => {
  const zoom: ComputerAction = { type: "zoom", region: [4, 8, 16, 20] };
  const input = { action: zoom, takeoverActive: false, desktopApps: [] };

  it("is low risk, and a screenshot's risk override is its floor", () => {
    expect(computerActionRisk(zoom)).toBe("low");
    expect(computerActionRisk(zoom, { risk: { screenshot: "high" } })).toBe("high");
  });

  it("is refused where screenshots are denied, and during a take-over", () => {
    expect(decideComputerAction({ ...input, policy: { deniedActions: ["screenshot"] } })).toMatchObject({ verdict: "deny", reason: "'screenshot' actions are not allowed by this policy" });
    expect(decideComputerAction({ ...input, policy: { deniedActions: ["zoom"] } })).toMatchObject({ verdict: "deny" });
    expect(decideComputerAction({ ...input, takeoverActive: true, policy: {} })).toMatchObject({ verdict: "deny" });
  });

  it("asks the approver at a low threshold, with the region in the request", async () => {
    const desktop = new ZoomingDesktop();
    const approve = vi.fn(() => false);
    const controller = new ComputerUseController({ desktop, policy: { approvalThreshold: "low", approve } });
    await expect(controller.perform(zoom, { tool: "anthropic.zoom" })).rejects.toThrow("refused by the approver");
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ action: zoom, risk: "low", tool: "anthropic.zoom" }));
    expect(desktop.zooms).toEqual([]);
  });

  it("is refused during a take-over and stores no image", async () => {
    const desktop = new ZoomingDesktop();
    const controller = new ComputerUseController({ desktop });
    await controller.startTakeover();
    await expect(controller.perform(zoom)).rejects.toThrow(ComputerUseRefusedError);
    expect(desktop.zooms).toEqual([]);
    expect(controller.record.events().some((entry) => entry.kind === "screenshot")).toBe(false);
  });
});

function fakeRunner(reply: (argv: readonly string[], options: CommandOptions) => Partial<CommandResult> = () => ({})) {
  const calls: (readonly string[])[] = [];
  const runner: CommandRunner = async (argv, options) => {
    calls.push(argv);
    return { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false, ...reply(argv, options) };
  };
  return { runner, calls };
}

describe("zoom: each desktop captures the exact region", () => {
  it("DockerDesktop captures the region with scrot --autoselect", async () => {
    const { runner, calls } = fakeRunner((argv) => (argv.includes("scrot") ? { stdout: pngOf(12, 12) } : {}));
    const desktop = new DockerDesktop({ name: "d", runner, readyPollMs: 1 });
    await desktop.start();
    const png = await desktop.zoom([4, 8, 16, 20]);
    expect(calls.at(-1)).toEqual(["docker", "exec", "d", "scrot", "--overwrite", "--pointer", "--autoselect", "4,8,12,12", "-"]);
    expect(pngSize(png)).toEqual({ width: 12, height: 12 });
  });

  it("DockerDesktop refuses a region off its screen and output that is not a PNG", async () => {
    let stdout: Uint8Array = pngOf(12, 12);
    const { runner, calls } = fakeRunner((argv) => (argv.includes("scrot") ? { stdout } : {}));
    const desktop = new DockerDesktop({ name: "d", runner, readyPollMs: 1 });
    await desktop.start();
    const before = calls.length;
    await expect(desktop.zoom([1270, 0, 1290, 20])).rejects.toThrow(ComputerActionError);
    expect(calls.length).toBe(before);
    stdout = new TextEncoder().encode("not a png");
    await expect(desktop.zoom([4, 8, 16, 20])).rejects.toThrow("the zoomed screenshot was not a PNG");
  });

  it("SandboxComputerDesktop captures the region with scrot --autoselect into its screenshot file", async () => {
    const calls: { command: string; args: readonly string[] }[] = [];
    const exec: SandboxExec = async (command, args) => {
      calls.push({ command, args: [...args] });
      if (command === "xdotool" && args[0] === "getdisplaygeometry") return { exitCode: 0, stdout: new TextEncoder().encode("1920 1080\n"), stderr: "" };
      return { exitCode: 0, stdout: command === "cat" ? pngOf(100, 50) : new Uint8Array(), stderr: "" };
    };
    const desktop = new SandboxComputerDesktop({ exec });
    await desktop.start();
    const png = await desktop.zoom([1800, 1000, 1900, 1050]); // Inside the probed 1920x1080 screen, off the default one.
    expect(calls.slice(-2)).toEqual([
      { command: "scrot", args: ["--overwrite", "--pointer", "--autoselect", "1800,1000,100,50", "/tmp/omega-screen.png"] },
      { command: "cat", args: ["--", "/tmp/omega-screen.png"] }
    ]);
    expect(pngSize(png)).toEqual({ width: 100, height: 50 });
  });

  it("SandboxComputerDesktop never lets a screenshot and a zoom share its screenshot file at once", async () => {
    let file = new Uint8Array();
    const exec: SandboxExec = async (command, args) => {
      if (command === "xdotool") return { exitCode: 0, stdout: new TextEncoder().encode("1280 800\n"), stderr: "" };
      // Each step yields, so unserialized captures would interleave their scrot and cat steps.
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (command === "scrot") file = args.includes("--autoselect") ? pngOf(12, 12) : pngOf(1280, 800);
      return { exitCode: 0, stdout: command === "cat" ? file : new Uint8Array(), stderr: "" };
    };
    const desktop = new SandboxComputerDesktop({ exec });
    await desktop.start();
    const [screen, region] = await Promise.all([desktop.screenshot(), desktop.zoom([4, 8, 16, 20])]);
    expect(pngSize(screen)).toEqual({ width: 1280, height: 800 });
    expect(pngSize(region)).toEqual({ width: 12, height: 12 });
  });

  it("a desktop without zoom leaves it refused through the controller", () => {
    expect(new RecordingDesktop() as { zoom?: unknown }).not.toHaveProperty("zoom");
    expect(new ComputerUseController({ desktop: new DockerDesktop({ runner: fakeRunner().runner }) }).supportsZoom).toBe(true);
    expect(new ComputerUseController({ desktop: new SandboxComputerDesktop({ exec: async () => ({ exitCode: 0, stdout: new Uint8Array(), stderr: "" }) }) }).supportsZoom).toBe(true);
  });
});

describe("zoom on Anthropic's computer tool", () => {
  const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, toolset_name: "computer", input });
  const reply = (stop: string, content: unknown[]) => ({ request: {}, status: 200, response: { id: "msg", type: "message", role: "assistant", stop_reason: stop, content } });

  it("enables zoom in the declaration only for a desktop that can zoom", () => {
    expect(anthropicComputerTool("computer_toolset_20260801", SCREEN, { zoom: true }).tool).toEqual({ type: "computer_toolset_20260801", configs: { zoom: { enabled: true } } });
    expect(anthropicComputerTool("computer_toolset_20260801", SCREEN, { zoom: false }).tool).toEqual({ type: "computer_toolset_20260801", configs: { zoom: { enabled: false } } });
    expect(anthropicComputerTool("computer_20251124", SCREEN, { zoom: true }).tool).toEqual({
      type: "computer_20251124", name: "computer", display_width_px: 1280, display_height_px: 800, display_number: 1, enable_zoom: true
    });
  });

  it("answers a zoom with the region's PNG and declares zoom enabled", async () => {
    const desktop = new ZoomingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = replay([
      reply("tool_use", [toolUse("z1", "zoom", { region: [4, 8, 16, 20] })]),
      reply("end_turn", [{ type: "text", text: "read it" }])
    ]);
    const result = await runAnthropicComputerUse({ controller, model: "claude-opus-5-5", apiKey: "k", task: "read the small text", fetch: wire.fetch });
    expect(result).toMatchObject({ finished: true, text: "read it" });
    expect(result.calls).toEqual([{ name: "zoom", outcome: expect.objectContaining({ ok: true }) }]);
    expect(desktop.zooms).toEqual([[4, 8, 16, 20]]);
    expect(desktop.screenshots).toBe(0);
    const first = wire.sent[0]!.body as { tools: unknown[] };
    expect(first.tools).toEqual([{ type: "computer_toolset_20260801", configs: { zoom: { enabled: true } } }]);
    const second = wire.sent[1]!.body as { messages: { content: unknown }[] };
    expect(second.messages.at(-1)!.content).toEqual([{
      type: "tool_result", tool_use_id: "z1", toolset_name: "computer",
      content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "<png>" } }]
    }]);
    const pngBase64 = result.calls[0]!.outcome.pngBase64!;
    expect(pngSize(Buffer.from(pngBase64, "base64"))).toEqual({ width: 12, height: 12 });
  });

  it("keeps zoom disabled and refused on a desktop that cannot zoom", async () => {
    const desktop = new RecordingDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = replay([
      reply("tool_use", [toolUse("z1", "zoom", { region: [4, 8, 16, 20] })]),
      reply("end_turn", [{ type: "text", text: "ok" }])
    ]);
    const result = await runAnthropicComputerUse({ controller, model: "claude-opus-5-5", apiKey: "k", task: "t", fetch: wire.fetch });
    expect((wire.sent[0]!.body as { tools: unknown[] }).tools).toEqual([{ type: "computer_toolset_20260801", configs: { zoom: { enabled: false } } }]);
    expect(result.calls).toEqual([{ name: "zoom", outcome: { ok: false, seqs: [], error: "'zoom' is not an action this desktop carries out" } }]);
    expect(desktop.screenshots).toBe(0);
  });
});
