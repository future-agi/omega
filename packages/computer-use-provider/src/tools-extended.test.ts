import { describe, expect, it } from "vitest";
import { runAgent, type ContentPart, type JsonObject, type ToolExecutionContext } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";

import type { ComputerPoint } from "./actions.js";
import { ComputerUseController } from "./controller.js";
import { createComputerUseApprovalHandler, createComputerUseAuthorizer } from "./governance.js";
import { DockerDesktop } from "./docker-desktop.js";
import { SandboxComputerDesktop } from "./sandbox-desktop.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";
import { createComputerUseTools, OMEGA_COMPUTER_USE_EXTENDED_TOOL_NAMES, OMEGA_COMPUTER_USE_TOOL_NAMES } from "./tools.js";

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

/** A desktop that can zoom, report its pointer, hold a key and open a URL. */
class CapableDesktop extends RecordingDesktop {
  readonly zooms: Region[] = [];
  readonly supportsHoldKey = true;
  readonly supportsOpenUrl = true;
  pointer: ComputerPoint = { x: 12, y: 34 };
  async zoom(region: Region): Promise<Uint8Array> {
    this.zooms.push(region);
    return pngOf(region[2] - region[0], region[3] - region[1]);
  }
  async cursorPosition(): Promise<ComputerPoint> {
    return this.pointer;
  }
}

function context(): { context: ToolExecutionContext; media: ContentPart[] } {
  const media: ContentPart[] = [];
  const ctx = { emitMedia(parts: readonly ContentPart[]) { media.push(...parts); return { accepted: true as const }; } } as unknown as ToolExecutionContext;
  return { context: ctx, media };
}

function setup(desktop: RecordingDesktop, options: Parameters<typeof createComputerUseTools>[1] = {}, policy?: ConstructorParameters<typeof ComputerUseController>[0]["policy"]) {
  const controller = new ComputerUseController({ desktop, settleMs: 0, ...(policy !== undefined ? { policy } : {}) });
  const tools = createComputerUseTools(controller, options);
  return { desktop, controller, tools, tool: (name: string) => tools.find((t) => t.name === name)! };
}

describe("the extended computer tools: names", () => {
  it("lists the four extra tools apart from the nine base tools", () => {
    expect([...OMEGA_COMPUTER_USE_EXTENDED_TOOL_NAMES]).toEqual(["computer_zoom", "computer_hold_key", "computer_cursor_position", "computer_open_url"]);
    expect(OMEGA_COMPUTER_USE_TOOL_NAMES).toHaveLength(9);
  });
});

describe("the extended computer tools: not registered when unsupported", () => {
  it("offers only the nine base tools on a desktop that cannot zoom, hold a key or report its pointer", () => {
    const { tools, controller } = setup(new RecordingDesktop());
    expect(tools.map((t) => t.name)).toEqual([...OMEGA_COMPUTER_USE_TOOL_NAMES]);
    for (const name of OMEGA_COMPUTER_USE_EXTENDED_TOOL_NAMES) expect(controller.toolNames()).not.toContain(name);
  });

  it("registers each extra tool on its own capability", () => {
    class ZoomOnly extends RecordingDesktop { async zoom(r: Region) { return pngOf(r[2] - r[0], r[3] - r[1]); } }
    class CursorOnly extends RecordingDesktop { async cursorPosition() { return { x: 1, y: 1 }; } }
    class HoldOnly extends RecordingDesktop { readonly supportsHoldKey = true; }
    expect(setup(new ZoomOnly()).tools.map((t) => t.name)).toEqual([...OMEGA_COMPUTER_USE_TOOL_NAMES, "computer_zoom"]);
    expect(setup(new CursorOnly()).tools.map((t) => t.name)).toEqual([...OMEGA_COMPUTER_USE_TOOL_NAMES, "computer_cursor_position"]);
    expect(setup(new HoldOnly()).tools.map((t) => t.name)).toEqual([...OMEGA_COMPUTER_USE_TOOL_NAMES, "computer_hold_key"]);
  });

  it("registers all three, on by default, and the opt-out leaves only the base tools", () => {
    expect(setup(new CapableDesktop()).tools.map((t) => t.name)).toEqual([...OMEGA_COMPUTER_USE_TOOL_NAMES, ...OMEGA_COMPUTER_USE_EXTENDED_TOOL_NAMES]);
    const off = setup(new CapableDesktop(), { extendedTools: false });
    expect(off.tools.map((t) => t.name)).toEqual([...OMEGA_COMPUTER_USE_TOOL_NAMES]);
    expect(off.controller.toolNames()).not.toContain("computer_zoom");
  });
});

describe("computer_zoom", () => {
  it("captures the region and sends the image through the media path", async () => {
    const { tool, desktop } = setup(new CapableDesktop());
    const { context: ctx, media } = context();
    const result = await tool("computer_zoom").execute({ x0: 10, y0: 20, x1: 110, y1: 70 }, ctx);
    expect(desktop.zooms).toEqual([[10, 20, 110, 70]]);
    expect(media).toHaveLength(1);
    expect(media[0]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(result).toMatchObject({ ok: true, action: "zoom 10,20 to 110,70", screenshotDeliveredAsMedia: true });
    expect(tool("computer_zoom").annotations?.resultMedia).toEqual(["image"]);
    expect(tool("computer_zoom").annotations?.readOnly).toBe(true);
  });

  it("refuses a region outside the screen, a reversed one and a missing one, with no capture", async () => {
    const { tool, desktop } = setup(new CapableDesktop());
    const { context: ctx } = context();
    for (const args of [{ x0: 0, y0: 0, x1: 5000, y1: 50 }, { x0: 100, y0: 0, x1: 50, y1: 50 }, { x0: 0, y0: 0, x1: 4, y1: 4 }, { x0: 0, y0: 0 }] as JsonObject[]) {
      await expect(tool("computer_zoom").execute(args, ctx)).rejects.toThrow();
    }
    expect(desktop.zooms).toEqual([]);
  });

  it("reads the region as 0 to 999 coordinates in normalized mode", async () => {
    const { tool, desktop } = setup(new CapableDesktop(), { coordinates: "normalized" });
    const { context: ctx } = context();
    // The end value 999 reaches the screen's far edge; the end corner is exclusive, so a cell's end covers the whole cell.
    await tool("computer_zoom").execute({ x0: 0, y0: 0, x1: 999, y1: 999 }, ctx);
    expect(desktop.zooms.at(-1)).toEqual([0, 0, 1280, 800]);
    await tool("computer_zoom").execute({ x0: 500, y0: 500, x1: 700, y1: 700 }, ctx);
    expect(desktop.zooms.at(-1)).toEqual([640, 400, 898, 561]);
  });

  it("is recorded in the session and denied when screenshots are denied", async () => {
    const { tool, controller } = setup(new CapableDesktop());
    await tool("computer_zoom").execute({ x0: 0, y0: 0, x1: 100, y1: 100 }, context().context);
    expect(controller.record.events().some((e) => e.kind === "action" && e.tool === "computer_zoom")).toBe(true);
    const denied = setup(new CapableDesktop(), {}, { deniedActions: ["screenshot"] });
    await expect(denied.tool("computer_zoom").execute({ x0: 0, y0: 0, x1: 100, y1: 100 }, context().context)).rejects.toThrow();
    expect(denied.desktop.zooms).toEqual([]);
  });
});

describe("computer_zoom schema", () => {
  it("bounds each corner by the right screen side: start inside, far corner up to the edge", () => {
    const props = setup(new CapableDesktop()).tool("computer_zoom").inputSchema.properties as Record<string, { maximum: number; description: string }>;
    expect([props.x0!.maximum, props.y0!.maximum, props.x1!.maximum, props.y1!.maximum]).toEqual([1279, 799, 1280, 800]);
    expect(props.x0!.description).toContain("Horizontal");
    expect(props.y1!.description).toContain("Vertical");
  });
});

describe("computer_hold_key", () => {
  it("holds the key for the duration, through the desktop, and records it", async () => {
    const { tool, desktop, controller } = setup(new CapableDesktop());
    const result = await tool("computer_hold_key").execute({ key: "Shift_L", duration: 2 }, context().context);
    expect(desktop.performed).toEqual([{ type: "hold_key", key: "Shift_L", duration: 2 }]);
    expect(result).toMatchObject({ ok: true, action: "hold_key Shift_L for 2s" });
    expect(controller.record.events().some((e) => e.kind === "action" && e.tool === "computer_hold_key")).toBe(true);
  });

  it("refuses a duration over the bound, a negative one, and a multi-key string, with no input", async () => {
    const { tool, desktop } = setup(new CapableDesktop());
    for (const args of [{ key: "a", duration: 11 }, { key: "a", duration: -1 }, { key: "ctrl+a", duration: 1 }, { key: "a" }] as JsonObject[]) {
      await expect(tool("computer_hold_key").execute(args, context().context)).rejects.toThrow();
    }
    expect(desktop.performed).toEqual([]);
  });

  it("is at least as strict as computer_key: denying key denies it, and a system key is declared high risk", async () => {
    const { tool, controller } = setup(new CapableDesktop());
    expect(tool("computer_hold_key").annotations?.risk).toBe(tool("computer_key").annotations?.risk);
    expect(tool("computer_hold_key").annotations?.risk).toBe("high");
    expect(controller.decide({ type: "hold_key", key: "Super_L", duration: 1 }).verdict).toBe("ask");
    const denied = setup(new CapableDesktop(), {}, { deniedActions: ["key"] });
    await expect(denied.tool("computer_hold_key").execute({ key: "a", duration: 1 }, context().context)).rejects.toThrow();
    expect(denied.desktop.performed).toEqual([]);
  });

  it("asks the approver, like the other tools", async () => {
    const asked: string[] = [];
    const { tool, desktop } = setup(new CapableDesktop(), {}, { approvalThreshold: "low", approve: async (request) => { asked.push(request.tool ?? ""); return { approved: false }; } });
    await expect(tool("computer_hold_key").execute({ key: "a", duration: 1 }, context().context)).rejects.toThrow();
    expect(asked).toEqual(["computer_hold_key"]);
    expect(desktop.performed).toEqual([]);
  });
});

describe("computer_cursor_position", () => {
  it("returns the pointer position in the JSON result and records it", async () => {
    const { tool, controller } = setup(new CapableDesktop());
    const result = await tool("computer_cursor_position").execute({}, context().context);
    expect(result).toMatchObject({ ok: true, action: "cursor_position", cursorPosition: { x: 12, y: 34 } });
    expect(controller.record.events().some((e) => e.kind === "action" && e.tool === "computer_cursor_position")).toBe(true);
  });

  it("reports the position in 0 to 999 coordinates in normalized mode", async () => {
    const { tool } = setup(new CapableDesktop(), { coordinates: "normalized" });
    const result = await tool("computer_cursor_position").execute({}, context().context);
    expect(result).toMatchObject({ cursorPosition: { x: Math.floor((12 / 1280) * 1000), y: Math.floor((34 / 800) * 1000) } });
  });

  it("refuses a call with arguments", async () => {
    const { tool } = setup(new CapableDesktop());
    await expect(tool("computer_cursor_position").execute({ x: 1 }, context().context)).rejects.toThrow();
  });
});

describe("the extended tools: own-property reads", () => {
  const proto = Object.prototype as Record<string, unknown>;

  it("ignores an extendedTools that only Object.prototype holds", () => {
    try {
      proto.extendedTools = false;
      expect(setup(new CapableDesktop()).tools.map((t) => t.name)).toEqual([...OMEGA_COMPUTER_USE_TOOL_NAMES, ...OMEGA_COMPUTER_USE_EXTENDED_TOOL_NAMES]);
    } finally {
      delete proto.extendedTools;
    }
  });

  it("ignores a supportsHoldKey that only Object.prototype holds", () => {
    try {
      proto.supportsHoldKey = true;
      const { tools, controller } = setup(new RecordingDesktop());
      expect(tools.map((t) => t.name)).not.toContain("computer_hold_key");
      expect(controller.supportsHoldKey).toBe(false);
    } finally {
      delete proto.supportsHoldKey;
    }
  });
});

describe("the shipped desktops offer the zoom, hold-key and pointer tools", () => {
  it("DockerDesktop and SandboxComputerDesktop can zoom, hold a key and report the pointer", () => {
    const desktops = [new DockerDesktop({ name: "ext-tools" }), new SandboxComputerDesktop({ exec: async () => ({ exitCode: 0, stdout: new Uint8Array(), stderr: "" }) as never })];
    for (const desktop of desktops) {
      expect(desktop.supportsHoldKey).toBe(true);
      expect(typeof desktop.zoom).toBe("function");
      expect(typeof desktop.cursorPosition).toBe("function");
      const { tools } = setup(desktop as unknown as RecordingDesktop);
      // The default apps have no browser, so neither shipped desktop offers computer_open_url.
      const expected = OMEGA_COMPUTER_USE_EXTENDED_TOOL_NAMES.filter((name) => name !== "computer_open_url");
      expect(tools.map((t) => t.name)).toEqual([...OMEGA_COMPUTER_USE_TOOL_NAMES, ...expected]);
    }
  });

  it("a SandboxComputerDesktop whose apps include a browser also offers computer_open_url", () => {
    const desktop = new SandboxComputerDesktop({ exec: async () => ({ exitCode: 0, stdout: new Uint8Array(), stderr: "" }) as never, apps: { browser: ["firefox"] } });
    const { tools } = setup(desktop as unknown as RecordingDesktop);
    expect(tools.map((t) => t.name)).toEqual([...OMEGA_COMPUTER_USE_TOOL_NAMES, ...OMEGA_COMPUTER_USE_EXTENDED_TOOL_NAMES]);
  });
});

describe("the extended tools through runAgent on the default toolset", () => {
  async function runOne(name: string, args: JsonObject, policy: ConstructorParameters<typeof ComputerUseController>[0]["policy"] = {}) {
    const desktop = new CapableDesktop();
    const controller = new ComputerUseController({ desktop, settleMs: 0, policy });
    const tools = createComputerUseTools(controller);
    const model = scriptedModel({ supports: ["text", "image"], toolResultMedia: ["image"], turns: [{ toolCalls: [{ id: "x1", name, arguments: args }] }, "done"] });
    const agent = { id: "ext", name: "Ext", instructions: "Use the desktop.", model: model.id, tools: tools.map((t) => t.name) };
    const run = await runAgent(agent, "operate", { providers: [model], tools, approveTool: createComputerUseApprovalHandler(controller), preActionAuthorizer: createComputerUseAuthorizer(controller) });
    return { desktop, controller, run };
  }
  const actionEvents = (controller: ComputerUseController, tool: string) => controller.record.events().filter((e) => e.kind === "action" && e.tool === tool);

  it("computer_cursor_position succeeds, reaches the desktop and is recorded once", async () => {
    const { run, controller } = await runOne("computer_cursor_position", {});
    expect(run.toolResults.map((r) => r.ok)).toEqual([true]);
    expect(actionEvents(controller, "computer_cursor_position")).toHaveLength(1);
  });

  it("computer_zoom succeeds, captures the region and is recorded once", async () => {
    const { run, controller, desktop } = await runOne("computer_zoom", { x0: 10, y0: 20, x1: 110, y1: 70 });
    expect(run.toolResults.map((r) => r.ok)).toEqual([true]);
    expect(desktop.zooms).toEqual([[10, 20, 110, 70]]);
    expect(actionEvents(controller, "computer_zoom")).toHaveLength(1);
  });

  it("computer_hold_key succeeds, holds through the desktop and is recorded once", async () => {
    const { run, controller, desktop } = await runOne("computer_hold_key", { key: "Shift_L", duration: 1 });
    expect(run.toolResults.map((r) => r.ok)).toEqual([true]);
    expect(desktop.performed).toEqual([{ type: "hold_key", key: "Shift_L", duration: 1 }]);
    expect(actionEvents(controller, "computer_hold_key")).toHaveLength(1);
  });

  it("a system key hold asks the approver once, and a no sends no input", async () => {
    const requests: string[] = [];
    const { run, desktop, controller } = await runOne("computer_hold_key", { key: "super", duration: 1 }, { approvalThreshold: "low", approve: (r) => { requests.push(r.tool ?? ""); return false; } });
    expect(run.toolResults.map((r) => r.ok)).toEqual([false]);
    expect(requests).toEqual(["computer_hold_key"]);
    expect(desktop.performed).toEqual([]);
    expect(actionEvents(controller, "computer_hold_key")).toHaveLength(0);
  });

  it("a denied key action refuses computer_hold_key with no input", async () => {
    const { run, desktop } = await runOne("computer_hold_key", { key: "a", duration: 1 }, { deniedActions: ["key"] });
    expect(run.toolResults.map((r) => r.ok)).toEqual([false]);
    expect(desktop.performed).toEqual([]);
  });
});
