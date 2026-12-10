import { OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY, OMEGA_TOOL_EXECUTION_ORDER_SERIAL, type ToolExecutionContext } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createBrowserToolsForProvider, createBrowserToolSchemaTemplates, createOmegaPlaywrightBrowserToolsProvider } from "./index.js";
import type { BrowserTabDescriptor } from "./browser-tab-manager.js";

const context = {} as ToolExecutionContext;
const tab = (id: string, url = "https://allowed.test/", active = false): BrowserTabDescriptor => ({ id, title: id, url, active });
const FENCE = /OMEGA_BROWSER|take-?over|suspended|agent input/iu;

function fixture(initial: BrowserTabDescriptor[], options: Record<string, unknown> = {}) {
  const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, allowedOrigins: ["https://allowed.test"], ...options });
  let tabs = initial;
  const activate = vi.fn((id: string): unknown => { tabs = tabs.map(t => ({ ...t, active: t.id === id })); return tabs; });
  const closeTab = vi.fn(async (id: string) => { await Promise.resolve(); tabs = tabs.filter(t => t.id !== id); return tabs; });
  const ready = vi.fn(async () => undefined);
  Object.assign(provider, { page: {}, tabManager: { ready, list: () => tabs, closeTab, activate, activeTabId: () => tabs.find(t => t.active)?.id } });
  const tool = createBrowserToolsForProvider(provider).find(t => t.name === "browser_close_tab");
  return { provider, closeTab, ready, tool, activate, strip: () => tabs, setTabs: (next: BrowserTabDescriptor[]) => { tabs = next; } };
}

const stub = async () => ({}) as never;
const bareSource = { open: stub, click: stub, type: stub, snapshot: stub, scroll: stub, pressKey: stub, hover: stub, selectOption: stub, waitFor: stub, navigate: stub };

describe("r5: browser_close_tab model path (closetab 6311 P2-1, 6307 P2)", () => {
  const gateMembers = {
    listTabs: async () => [tab("tab_1"), tab("tab_2")],
    assertModelPixelPublication: () => undefined,
    modelPixelGeneration: () => 0,
    closeTabForModel: vi.fn(async () => []),
  };
  for (const missing of Object.keys(gateMembers) as Array<keyof typeof gateMembers>) {
    it(`does not register browser_close_tab, and closes nothing, when the source lacks only ${missing}`, () => {
      const closeTab = vi.fn(async () => []);
      const { [missing]: _omitted, ...others } = gateMembers;
      const source = { ...bareSource, closeTab, ...others };
      expect(createBrowserToolsForProvider(source as never).find(t => t.name === "browser_close_tab")).toBeUndefined();
      expect(closeTab).not.toHaveBeenCalled();
      expect(gateMembers.closeTabForModel).not.toHaveBeenCalled();
    });
  }

  it("registers browser_close_tab when all four gate members are present (control)", () => {
    const source = { ...bareSource, ...gateMembers };
    expect(createBrowserToolsForProvider(source as never).find(t => t.name === "browser_close_tab")).toBeDefined();
  });

  it("a source with only the unchecked human closeTab never gets the model tool", async () => {
    const closeTab = vi.fn(async () => []);
    const source = { ...bareSource, listTabs: async () => [tab("tab_1"), tab("tab_2")], closeTab, modelPixelGeneration: () => 0, assertModelPixelPublication: () => undefined };
    const tool = createBrowserToolsForProvider(source as never).find(t => t.name === "browser_close_tab");
    expect(tool).toBeUndefined(); // never offered, so it can never take an unchecked path
    expect(closeTab).not.toHaveBeenCalled();
  });

  it("refuses a stale generation with the take-over error and no close", async () => {
    const { provider, closeTab } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2")]);
    const stale = provider.modelPixelGeneration();
    provider.lockAgentInput(); provider.unlockAgentInput();
    await expect(provider.closeTabForModel("tab_2", stale)).rejects.toThrow(FENCE);
    expect(closeTab).not.toHaveBeenCalled();
  });

  it("the model tool calls closeTabForModel with the generation it read, never closeTab", async () => {
    const { provider, tool, closeTab } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2")]);
    const spy = vi.spyOn(provider, "closeTabForModel");
    const humanSpy = vi.spyOn(provider, "closeTab");
    await tool!.execute({ id: "tab_2" }, context);
    expect(spy).toHaveBeenCalledWith("tab_2", provider.modelPixelGeneration());
    expect(humanSpy).not.toHaveBeenCalled();
    expect(closeTab).toHaveBeenCalledWith("tab_2");
  });

  it("is registered only when the source can close a tab for the model", () => {
    expect(createBrowserToolsForProvider(bareSource as never).some(t => t.name === "browser_close_tab")).toBe(false);
    expect(createBrowserToolsForProvider(bareSource as never).some(t => t.name === "browser_drag")).toBe(false);
  });

  it("schema-only templates still list both tools", () => {
    const names = createBrowserToolSchemaTemplates().map(t => t.name);
    expect(names).toContain("browser_close_tab");
    expect(names).toContain("browser_drag");
  });
});

describe("r5: browser_close_tab neighbour and strip (6311 P2-2, 6312)", () => {
  it("awaits an asynchronous activate before it closes, so the manager never picks a hidden neighbour", async () => {
    const { provider, activate, closeTab } = fixture([tab("hidden", "https://denied.test/"), tab("tab_1", "https://allowed.test/", true), tab("tab_2")]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    activate.mockImplementation(() => gate.then(() => undefined));
    const pending = provider.closeTabForModel("tab_1", provider.modelPixelGeneration());
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(activate).toHaveBeenCalledWith("tab_2");
    expect(closeTab).not.toHaveBeenCalled();
    release();
    await pending;
    expect(closeTab).toHaveBeenCalledWith("tab_1");
  });

  it("a rejecting activate fails the close with no close and no unhandled rejection", async () => {
    const { provider, activate, closeTab } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2")]);
    activate.mockImplementation(async () => { throw new Error("activate failed"); });
    await expect(provider.closeTabForModel("tab_1", provider.modelPixelGeneration())).rejects.toThrow(/activate failed/u);
    expect(closeTab).not.toHaveBeenCalled();
  });

  it("the returned strip never holds a denied-origin tab or its url", async () => {
    const { tool } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2"), tab("hidden", "https://denied.test/secret")]);
    const result = await tool!.execute({ id: "tab_2" }, context) as { tabs: Array<{ id: string; url: string }> };
    expect(result.tabs.map(t => t.id)).toEqual(["tab_1"]);
    expect(JSON.stringify(result)).not.toMatch(/denied\.test|hidden/u);
  });

  it("[tab_0, tab_1*, hidden] activates tab_0", async () => {
    const { provider, activate, strip } = fixture([tab("tab_0"), tab("tab_1", "https://allowed.test/", true), tab("hidden", "https://denied.test/")]);
    await provider.closeTabForModel("tab_1", provider.modelPixelGeneration());
    expect(activate).toHaveBeenCalledWith("tab_0");
    expect(strip().find(t => t.active)?.id).toBe("tab_0");
  });

  it("hidden tabs on both sides still activate a permitted neighbour", async () => {
    const { provider, activate } = fixture([tab("h1", "https://denied.test/"), tab("tab_1", "https://allowed.test/", true), tab("h2", "https://denied.test/"), tab("tab_2")]);
    await provider.closeTabForModel("tab_1", provider.modelPixelGeneration());
    expect(activate).toHaveBeenCalledWith("tab_2");
  });

  it("refusals use the exact messages, and a hidden id reads like an unknown one", async () => {
    const { provider } = fixture([tab("tab_1", "https://allowed.test/", true), tab("hidden", "https://denied.test/")]);
    const g = provider.modelPixelGeneration();
    const hidden = await provider.closeTabForModel("hidden", g).catch((e: Error) => e.message);
    const unknown = await provider.closeTabForModel("nope", g).catch((e: Error) => e.message);
    expect(hidden).toBe("Unknown browser tab; list tabs again.");
    expect(unknown).toBe(hidden);
    await expect(provider.closeTabForModel("tab_1", g)).rejects.toThrow(/^Refusing to close the last open tab: the browser session needs a page\. Open another tab first\.$/u);
  });

  it("the fence tests name the take-over refusal, not any error", async () => {
    const { provider, closeTab, ready } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2")]);
    ready.mockImplementation(async () => { provider.lockAgentInput(); provider.unlockAgentInput(); });
    await expect(provider.closeTabForModel("tab_2", provider.modelPixelGeneration())).rejects.toThrow(FENCE);
    expect(closeTab).not.toHaveBeenCalled();
  });

  it("a human close racing a model close joins the same chain: the last permitted tab survives", async () => {
    const { provider, closeTab, strip } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2")]);
    const g = provider.modelPixelGeneration();
    const human = provider.closeTab("tab_2");
    const model = provider.closeTabForModel("tab_1", g);
    const results = await Promise.allSettled([human, model]);
    expect(results[0]!.status).toBe("fulfilled");
    expect(results[1]!.status).toBe("rejected");
    expect(closeTab).toHaveBeenCalledTimes(1);
    expect(strip().map(t => t.id)).toEqual(["tab_1"]);
  });

  it("a tab that navigates to a denied origin during ready() is refused as unknown", async () => {
    const { provider, closeTab, ready, setTabs } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2")]);
    ready.mockImplementation(async () => { setTabs([tab("tab_1", "https://allowed.test/", true), tab("tab_2", "https://denied.test/")]); });
    await expect(provider.closeTabForModel("tab_2", provider.modelPixelGeneration())).rejects.toThrow(/^Unknown browser tab; list tabs again\.$/u);
    expect(closeTab).not.toHaveBeenCalled();
  });

  it("a tab that navigates to a denied origin during the close never reaches the returned strip", async () => {
    const { provider, closeTab, setTabs } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2"), tab("tab_3")]);
    closeTab.mockImplementation(async () => { setTabs([tab("tab_1", "https://allowed.test/", true), tab("tab_3", "https://denied.test/leak")]); return [tab("tab_1", "https://allowed.test/", true), tab("tab_3", "https://denied.test/leak")]; });
    const strip = await provider.closeTabForModel("tab_2", provider.modelPixelGeneration());
    expect(strip.map(t => t.id)).toEqual(["tab_1"]);
    expect(JSON.stringify(strip)).not.toMatch(/denied\.test|tab_3/u);
  });
});

describe("r5: browser_drag registration and policy (6287, 6288)", () => {
  it("registers browser_drag only when the source has drag", () => {
    const withDrag = { ...bareSource, drag: stub };
    expect(createBrowserToolsForProvider(withDrag as never).some(t => t.name === "browser_drag")).toBe(true);
    expect(createBrowserToolsForProvider(bareSource as never).some(t => t.name === "browser_drag")).toBe(false);
  });

  it("registers browser_close_tab only when the source has closeTabForModel", () => {
    const source = { ...bareSource, listTabs: stub, closeTabForModel: stub, modelPixelGeneration: () => 0, assertModelPixelPublication: () => undefined };
    expect(createBrowserToolsForProvider(source as never).some(t => t.name === "browser_close_tab")).toBe(true);
  });

  it("both tools declare browser.control, non-read-only, serial", () => {
    const source = { ...bareSource, drag: stub, listTabs: stub, closeTabForModel: stub, modelPixelGeneration: () => 0, assertModelPixelPublication: () => undefined };
    const tools = createBrowserToolsForProvider(source as never).filter(t => t.name === "browser_drag" || t.name === "browser_close_tab");
    expect(tools.map(t => t.name).sort()).toEqual(["browser_close_tab", "browser_drag"]);
    for (const t of tools) {
      expect(t.annotations).toMatchObject({
        readOnly: false,
        permissions: [expect.objectContaining({ id: "browser.control" })],
        metadata: { [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: OMEGA_TOOL_EXECUTION_ORDER_SERIAL },
      });
    }
  });

  const DENIED = /^Browser request denied by the allowed-origin policy/u;
  /** A drag fixture whose page.url() is scripted by read number (1-based) and counted. */
  function dragFixture(allowedOrigin: string, urlFor: (read: number) => string) {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, allowedOrigins: [allowedOrigin] });
    let reads = 0;
    let readsAtDrag = -1;
    const dragTo = vi.fn(async () => { readsAtDrag = reads; });
    const locator: Record<string, unknown> = { filter: () => locator, count: async () => 1, dragTo, innerText: async () => "x", ariaSnapshot: async () => "- document" };
    const page = Object.assign(new EventEmitter(), {
      url: () => { reads += 1; return urlFor(reads); }, title: async () => "t", isClosed: () => false, screenshot: async () => Buffer.alloc(1),
      locator: () => locator, evaluate: async () => ({ items: [], total: 0, truncated: false, visibleTotal: 0, visibleTruncated: false }),
      bringToFront: async () => undefined, mainFrame: () => ({}),
    });
    Object.assign(provider, { page });
    const tool = createBrowserToolsForProvider(provider).find(t => t.name === "browser_drag")!;
    const run = () => tool.execute({ source: { selector: "#a" }, target: { selector: "#b" } }, { signal: new AbortController().signal } as ToolExecutionContext);
    return { provider, dragTo, run, readsAtDrag: () => readsAtDrag };
  }

  it("refuses a drag through deliver() when allowedOrigins names another origin, with the origin-refusal text", async () => {
    const f = dragFixture("https://other.test", () => "https://allowed.test/page");
    await expect(f.run()).rejects.toThrow(DENIED);
    expect(f.dragTo).not.toHaveBeenCalled();
    await f.provider.close().catch(() => undefined);
  });

  it("refuses when the page navigates away after the first check, on the last url() read before dragTo", async () => {
    // Calibrate: an always-allowed run tells how many url() reads precede dragTo.
    const calibrate = dragFixture("https://allowed.test", () => "https://allowed.test/page");
    await calibrate.run().catch(() => undefined);
    const before = calibrate.readsAtDrag();
    expect(before).toBeGreaterThanOrEqual(2); // a first check and a just-before-dragTo check
    await calibrate.provider.close().catch(() => undefined);
    // Real run: allowed on every read but the last one before dragTo.
    const f = dragFixture("https://allowed.test", read => (read < before ? "https://allowed.test/page" : "https://denied.test/page"));
    await expect(f.run()).rejects.toThrow(DENIED);
    expect(f.dragTo).not.toHaveBeenCalled();
    await f.provider.close().catch(() => undefined);
  });
});
