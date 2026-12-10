import { OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY, OMEGA_TOOL_EXECUTION_ORDER_SERIAL, type ToolExecutionContext } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { createBrowserToolsForProvider, createOmegaPlaywrightBrowserToolsProvider } from "./index.js";
import type { BrowserTabDescriptor } from "./browser-tab-manager.js";

const context = {} as ToolExecutionContext;
const tab = (id: string, url = "https://allowed.test/", active = false): BrowserTabDescriptor => ({ id, title: id, url, active });
const FENCE = /OMEGA_BROWSER|take-?over|suspended|agent input/iu;

/** A provider whose tab manager is a fake strip; `closeTab` removes the tab like the real manager does. */
function fixture(initial: BrowserTabDescriptor[], options: Record<string, unknown> = {}) {
  const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, allowedOrigins: ["https://allowed.test"], ...options });
  let tabs = initial;
  const activate = vi.fn((id: string) => { tabs = tabs.map(t => ({ ...t, active: t.id === id })); });
  const closeTab = vi.fn(async (id: string) => { await Promise.resolve(); tabs = tabs.filter(t => t.id !== id); return tabs; });
  const ready = vi.fn(async () => undefined);
  Object.assign(provider, { page: {}, tabManager: { ready, list: () => tabs, closeTab, activate, activeTabId: () => tabs.find(t => t.active)?.id } });
  const tool = createBrowserToolsForProvider(provider).find(t => t.name === "browser_close_tab");
  return { provider, closeTab, ready, tool, activate, strip: () => tabs };
}

describe("browser_close_tab", () => {
  it("closes a permitted tab by id and returns the strip without it", async () => {
    const { tool, closeTab } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2")]);
    expect(tool).toBeDefined();
    const result = await tool!.execute({ id: "tab_2" }, context) as { tabs: Array<{ id: string }> };
    expect(closeTab).toHaveBeenCalledWith("tab_2");
    expect(result.tabs.map(t => t.id)).toEqual(["tab_1"]);
  });

  it("returns credential-safe urls in the strip", async () => {
    const { tool } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2"), tab("tab_3", "https://user:pw@allowed.test/x?token=1#f")]);
    const result = await tool!.execute({ id: "tab_2" }, context) as { tabs: Array<{ id: string; url: string }> };
    expect(result.tabs.find(t => t.id === "tab_3")!.url).toBe("https://allowed.test/x");
  });

  it("refuses an unknown id without closing anything", async () => {
    const { tool, closeTab } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2")]);
    await expect(tool!.execute({ id: "other-session-tab" }, context)).rejects.toThrow(/Unknown browser tab; list tabs again\./u);
    expect(closeTab).not.toHaveBeenCalled();
  });

  it("refuses a tab the origin policy hides, as unknown", async () => {
    const { tool, closeTab } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2", "https://denied.test/")]);
    await expect(tool!.execute({ id: "tab_2" }, context)).rejects.toThrow(/Unknown browser tab/u);
    expect(closeTab).not.toHaveBeenCalled();
  });

  it("refuses to close the last permitted tab, even when a hidden tab exists", async () => {
    const { tool, closeTab } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2", "https://denied.test/")]);
    await expect(tool!.execute({ id: "tab_1" }, context)).rejects.toThrow(/^Refusing to close the last open tab/u);
    expect(closeTab).not.toHaveBeenCalled();
  });

  it("never closes the last two tabs together when two closes run at once", async () => {
    const { provider, closeTab, strip } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2")]);
    const g = provider.modelPixelGeneration();
    const results = await Promise.allSettled([provider.closeTabForModel("tab_1", g), provider.closeTabForModel("tab_2", g)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
    expect(closeTab).toHaveBeenCalledTimes(1);
    expect(strip()).toHaveLength(1);
  });

  it("hands the page to a permitted neighbor, never a hidden tab, when the active tab closes", async () => {
    const { provider, activate, strip } = fixture([
      tab("hidden", "https://denied.test/"), tab("tab_1", "https://allowed.test/", true), tab("tab_2"),
    ]);
    await provider.closeTabForModel("tab_1", provider.modelPixelGeneration());
    expect(activate).toHaveBeenCalledWith("tab_2");
    expect(strip().find(t => t.active)?.id).toBe("tab_2");
  });

  it("waits for the take-over channel to re-point before it reports the strip", async () => {
    const { provider } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2")]);
    const order: string[] = [];
    Object.assign(provider, { takeoverChannel: { settle: async () => { await Promise.resolve(); order.push("settled"); } } });
    await provider.closeTabForModel("tab_1", provider.modelPixelGeneration());
    order.push("returned");
    expect(order).toEqual(["settled", "returned"]);
  });

  it("does not close during a human take-over", async () => {
    const { provider, tool, closeTab } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2")]);
    provider.lockAgentInput();
    await expect(tool!.execute({ id: "tab_2" }, context)).rejects.toThrow(/locked|take-over|OMEGA_BROWSER/iu);
    expect(closeTab).not.toHaveBeenCalled();
  });

  it("fences the close when a take-over starts and ends while the tab list is being read", async () => {
    const { provider, closeTab, ready } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2")]);
    ready.mockImplementation(async () => { provider.lockAgentInput(); provider.unlockAgentInput(); });
    await expect(provider.closeTabForModel("tab_2", provider.modelPixelGeneration())).rejects.toThrow(FENCE);
    expect(closeTab).not.toHaveBeenCalled();
  });

  it("refuses to report a close that finished inside a take-over window", async () => {
    const { provider, closeTab } = fixture([tab("tab_1", "https://allowed.test/", true), tab("tab_2")]);
    closeTab.mockImplementation(async (id: string) => { provider.lockAgentInput(); provider.unlockAgentInput(); return [tab("tab_1")].filter(t => t.id !== id); });
    await expect(provider.closeTabForModel("tab_2", provider.modelPixelGeneration())).rejects.toThrow(FENCE);
  });

  it("is registered as a non-read-only serial tool under browser.control with a required id", () => {
    const { tool } = fixture([tab("tab_1")]);
    expect(tool!.annotations).toMatchObject({
      readOnly: false,
      destructive: true,
      permissions: [expect.objectContaining({ id: "browser.control" })],
      metadata: { [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: OMEGA_TOOL_EXECUTION_ORDER_SERIAL },
    });
    expect(tool!.inputSchema).toMatchObject({ required: ["id"], additionalProperties: false });
  });

  it("(control) the provider's own closeTab without a generation still closes any tab", async () => {
    const { provider, closeTab } = fixture([tab("tab_1", "https://allowed.test/", true)]);
    await provider.closeTab("tab_1");
    expect(closeTab).toHaveBeenCalledWith("tab_1");
  });

  it("is not registered when the source cannot close a tab for the model", () => {
    const stub = async () => ({}) as never;
    const bare = { open: stub, click: stub, type: stub, snapshot: stub, scroll: stub, pressKey: stub, hover: stub, selectOption: stub, waitFor: stub, navigate: stub, listTabs: async () => [tab("tab_1"), tab("tab_2")] };
    expect(createBrowserToolsForProvider(bare as never).find(t => t.name === "browser_close_tab")).toBeUndefined();
  });
});
