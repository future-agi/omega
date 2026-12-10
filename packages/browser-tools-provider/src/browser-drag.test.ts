import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolRegistry, type ToolExecutionContext } from "@omega/core";
import * as api from "./index.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB", "base64");
const dirs: string[] = [];
const providers: api.OmegaPlaywrightBrowserToolsProvider[] = [];

function make() {
  const dir = mkdtempSync(join(tmpdir(), "browser-drag-"));
  dirs.push(dir);
  const p = api.createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, stateDirectory: dir } as api.OmegaBrowserToolsProviderOptions);
  providers.push(p);
  return p;
}

/** A page whose locators are keyed by selector; `counts` sets how many elements a selector resolves to. */
function install(p: api.OmegaPlaywrightBrowserToolsProvider, counts: Record<string, number> = {}) {
  const dragCalls: Array<{ from: string; to: unknown; options: unknown }> = [];
  const dragTo = vi.fn(async () => undefined);
  const locators = new Map<string, Record<string, unknown>>();
  const locatorFor = (selector: string) => {
    let locator = locators.get(selector);
    if (locator === undefined) {
      locator = {
        selector,
        filter: () => locator,
        count: async () => counts[selector] ?? 1,
        dragTo: async (to: unknown, options: unknown) => { dragCalls.push({ from: selector, to, options }); await dragTo(); },
        innerText: async () => "fixture",
        ariaSnapshot: async () => "- document",
      };
      locators.set(selector, locator);
    }
    return locator;
  };
  const page = Object.assign(new EventEmitter(), {
    url: () => "http://127.0.0.1/fixture",
    title: async () => "fixture",
    isClosed: () => false,
    screenshot: vi.fn(async () => PNG),
    locator: locatorFor,
    evaluate: vi.fn(async () => ({ items: [], total: 0, truncated: false, visibleTotal: 0, visibleTruncated: false })),
    bringToFront: async () => undefined,
    mainFrame: () => ({}),
  });
  const context = Object.assign(new EventEmitter(), {
    pages: () => [page], newPage: async () => page, addInitScript: async () => undefined, close: async () => undefined,
    newCDPSession: async () => ({ send: async () => ({ targetInfo: { targetId: "fixture" } }), detach: async () => undefined }),
  });
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [context], close: async () => undefined, isConnected: () => true, version: () => "140.0",
  });
  Object.assign(p, { page, context, browser });
  return { dragTo, locatorFor, dragCalls };
}

type DragProvider = api.OmegaPlaywrightBrowserToolsProvider & {
  drag(input: Record<string, unknown>, signal?: AbortSignal): Promise<api.OmegaBrowserToolResult>;
};

afterEach(async () => {
  for (const p of providers.splice(0)) await p.close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("browser_drag", () => {
  it("drags the source element onto the target element and returns the action snapshot", async () => {
    const p = make() as DragProvider;
    const { dragTo, locatorFor, dragCalls } = install(p);
    const result = await p.drag({ source: { selector: "#card" }, target: { selector: "#done" }, timeoutMs: 750 });
    expect(dragTo).toHaveBeenCalledTimes(1);
    expect(dragCalls).toEqual([{ from: "#card", to: locatorFor("#done"), options: { timeout: 750 } }]);
    expect(result.action).toBe("drag");
    await p.drag({ source: { selector: "#card" }, target: { selector: "#done" } });
    expect(dragCalls[1]!.options).toEqual({});
  });

  it.each([
    ["source missing", { "#card": 0 }],
    ["target missing", { "#done": 0 }],
    ["source ambiguous", { "#card": 2 }],
    ["target ambiguous", { "#done": 3 }],
  ] as const)("refuses without dragging when the %s", async (name, counts) => {
    const p = make() as DragProvider;
    const { dragTo } = install(p, counts);
    const end = name.startsWith("source") ? "source" : "target";
    const how = name.endsWith("missing") ? "matched no elements" : "matched \\d+ elements";
    await expect(p.drag({ source: { selector: "#card" }, target: { selector: "#done" } }))
      .rejects.toThrow(new RegExp(`^browser_drag ${end}: .*${how}`, "u"));
    expect(dragTo).not.toHaveBeenCalled();
  });

  it("refuses when an end names no element at all", async () => {
    const p = make() as DragProvider;
    const { dragTo } = install(p);
    await expect(p.drag({ source: {}, target: { selector: "#done" } })).rejects.toThrow(/^browser_drag source: requires ref, selector, text, role/u);
    await expect(p.drag({ source: { selector: "#card" } })).rejects.toThrow(/^browser_drag requires a `target` object/u);
    expect(dragTo).not.toHaveBeenCalled();
  });

  it("reports the first bad end in a fixed order: the source before the target", async () => {
    const p = make() as DragProvider;
    install(p, { "#card": 0, "#done": 2 });
    for (let i = 0; i < 3; i += 1) {
      await expect(p.drag({ source: { selector: "#card" }, target: { selector: "#done" } })).rejects.toThrow(/^browser_drag source:/u);
    }
  });

  it("labels the end whose selector contains the word target", async () => {
    const p = make() as DragProvider;
    install(p, { "#target": 0 });
    await expect(p.drag({ source: { selector: "#target" }, target: { selector: "#done" } })).rejects.toThrow(/^browser_drag source: .*#target/u);
  });

  it("refuses while the human holds the agent input lock", async () => {
    const p = make() as DragProvider;
    const { dragTo } = install(p);
    p.lockAgentInput();
    await expect(p.drag({ source: { selector: "#card" }, target: { selector: "#done" } })).rejects.toThrow(/OMEGA_BROWSER|agent input|take/iu);
    expect(dragTo).not.toHaveBeenCalled();
  });

  it("refuses with an already aborted signal", async () => {
    const p = make() as DragProvider;
    const { dragTo } = install(p);
    const controller = new AbortController();
    controller.abort();
    await expect(p.drag({ source: { selector: "#card" }, target: { selector: "#done" } }, controller.signal)).rejects.toThrow();
    expect(dragTo).not.toHaveBeenCalled();
  });

  it("registers browser_drag as a non-read-only tool with a source/target schema", () => {
    const registry = api.registerOmegaBrowserTools(new ToolRegistry(), { screenshot: false });
    const schema = registry.schemas(["browser_drag"])[0];
    expect(schema).toBeDefined();
    expect(schema!.metadata?.annotations).toMatchObject({ readOnly: false, destructive: true });
    expect(schema!.inputSchema.required).toEqual(["source", "target"]);
    expect(schema!.inputSchema.properties).toHaveProperty("source");
    expect(schema!.inputSchema.properties).toHaveProperty("target");
  });

  it("dispatches the tool to provider.drag", async () => {
    const calls: unknown[] = [];
    const base = { protocol: "omega-browser-tool-result/v0", providerId: "fixture", action: "drag", url: "http://fixture.test", title: "Fixture", textPreview: "Dragged" };
    const stub = async () => base as never;
    const provider = {
      open: stub, click: stub, type: stub, snapshot: stub, scroll: stub, pressKey: stub, hover: stub, selectOption: stub, waitFor: stub, navigate: stub,
      drag: async (input: unknown) => { calls.push(input); return base as never; },
    };
    const registry = api.createBrowserToolsForProvider(provider as never).reduce((r, t) => r.register(t), new ToolRegistry());
    const input = { source: { selector: "#a" }, target: { selector: "#b" } };
    await expect(registry.execute("browser_drag", input, { signal: new AbortController().signal } as unknown as ToolExecutionContext)).resolves.toMatchObject({ ok: true });
    expect(calls).toEqual([input]);
  });

  it("(control) reports the tool as unavailable when the provider has no drag", async () => {
    const stub = async () => ({}) as never;
    const provider = { open: stub, click: stub, type: stub, snapshot: stub, scroll: stub, pressKey: stub, hover: stub, selectOption: stub, waitFor: stub, navigate: stub };
    const registry = api.createBrowserToolsForProvider(provider as never).reduce((r, t) => r.register(t), new ToolRegistry());
    const result = await registry.execute("browser_drag", { source: { selector: "#a" }, target: { selector: "#b" } }, { signal: new AbortController().signal } as unknown as ToolExecutionContext);
    expect(result.ok).toBe(false);
  });
});
