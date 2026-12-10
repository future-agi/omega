import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY, OMEGA_TOOL_EXECUTION_ORDER_SERIAL, type JsonObject, type ToolExecutionContext } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { createBrowserToolsForProvider, createOmegaPlaywrightBrowserToolsProvider } from "./index.js";
import type { BrowserTabDescriptor } from "./browser-tab-manager.js";

const context = {} as ToolExecutionContext;

describe("agent tab tools", () => {
  it("lists session tabs with credential-safe URLs and serial permission annotations", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    vi.spyOn(provider, "listTabs").mockResolvedValue([
      { id: "tab_1", title: "Report", url: "https://user:password@example.test/report?token=fixture#fragment", active: false },
    ]);
    const tool = createBrowserToolsForProvider(provider).find(tool => tool.name === "browser_list_tabs");
    expect(tool).toBeDefined();
    expect(tool!.annotations).toMatchObject({
      readOnly: true,
      permissions: [expect.objectContaining({ id: "browser.control" })],
      metadata: { [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: OMEGA_TOOL_EXECUTION_ORDER_SERIAL },
    });
    expect(await tool!.execute({}, context)).toMatchObject({
      tabs: [{ id: "tab_1", title: "Report", url: "https://example.test/report", active: false }],
    });
  });

  it("refuses unknown tab ids rather than reporting a successful no-op", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    vi.spyOn(provider, "listTabs").mockResolvedValue([{ id: "tab_1", title: "One", url: "https://example.test/", active: true }]);
    const activate = vi.spyOn(provider, "activateTab");
    const tool = createBrowserToolsForProvider(provider).find(tool => tool.name === "browser_activate_tab");
    expect(tool).toBeDefined();
    await expect(tool!.execute({ id: "other-session-tab" }, context)).rejects.toThrow(/unknown.*tab/i);
    expect(activate).not.toHaveBeenCalled();
  });

  it("excludes origin-denied tabs and refuses their activation on the provider path", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, allowedOrigins: ["https://allowed.test"] });
    const tabs = [
      { id: "tab_1", title: "Allowed", url: "https://allowed.test/", active: true },
      { id: "tab_2", title: "Denied", url: "https://denied.test/", active: false },
    ];
    const activate = vi.fn();
    Object.assign(provider, { page: {}, tabManager: { ready: async () => undefined, list: () => tabs, activate } });
    expect(await provider.listTabs()).toEqual([tabs[0]]);
    await expect(provider.activateTab("tab_2", provider.modelPixelGeneration())).rejects.toThrow();
    expect(activate).not.toHaveBeenCalled();
  });

  it("fences activation when takeover starts and ends during target readiness", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    const activate = vi.fn();
    Object.assign(provider, {
      page: {},
      tabManager: {
        ready: async () => { provider.lockAgentInput(); provider.unlockAgentInput(); },
        list: () => [{ id: "tab_1", title: "Report", url: "https://example.test/", active: false }],
        activate,
      },
    });
    await expect(provider.activateTab("tab_1", provider.modelPixelGeneration())).rejects.toThrow();
    expect(activate).not.toHaveBeenCalled();
  });

  it.each(["browser_list_tabs", "browser_activate_tab"])("%s does not observe or switch during takeover", async name => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    const list = vi.spyOn(provider, "listTabs");
    const activate = vi.spyOn(provider, "activateTab");
    provider.lockAgentInput();
    const tool = createBrowserToolsForProvider(provider).find(tool => tool.name === name);
    expect(tool).toBeDefined();
    await expect(tool!.execute({ id: "tab_1" }, context)).rejects.toThrow();
    expect(list).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });
});

describe.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("agent follows a permitted popup", () => {
  it("by default the popup a click opens becomes the current page", async () => {
    const server = createServer((request, response) => {
      response.setHeader("content-type", "text/html");
      response.end(request.url?.startsWith("/report-editor")
        ? "<title>Report editor</title>"
        : "<title>Opener</title><button onclick=\"window.open('/report-editor','_blank')\">Open report</button>");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    const tools = createBrowserToolsForProvider(provider);
    const execute = async (name: string, input: JsonObject) => {
      const tool = tools.find(tool => tool.name === name);
      expect(tool, name).toBeDefined();
      return await tool!.execute(input, context) as { title?: string; tabs: BrowserTabDescriptor[] };
    };
    try {
      await execute("browser_open", { url: origin });
      await execute("browser_click", { role: "button", name: "Open report" });
      await expect.poll(async () => (await execute("browser_snapshot", {})).title).toBe("Report editor");
      const listed = await execute("browser_list_tabs", {});
      expect(listed.tabs.find(tab => tab.url === `${origin}/report-editor`)?.active).toBe(true);
    } finally {
      await provider.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("with autoActivateNewTabs false, reports the background tab on click, then lists and activates its existing page state", async () => {
    const server = createServer((request, response) => {
      response.setHeader("content-type", "text/html");
      response.end(request.url?.startsWith("/report-editor")
        ? "<title>Report editor</title><button onclick=\"document.title=window.name\">Read transient state</button>"
        : "<title>Opener</title><button onclick=\"const w=window.open('/report-editor?token=fixture#state','_blank'); w.name='REPORT_STATE';\">Open report</button>");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, autoActivateNewTabs: false });
    const tools = createBrowserToolsForProvider(provider);
    const execute = async (name: string, input: JsonObject) => {
      const tool = tools.find(tool => tool.name === name);
      expect(tool, name).toBeDefined();
      return await tool!.execute(input, context) as { title?: string; tabs: BrowserTabDescriptor[] };
    };
    try {
      await execute("browser_open", { url: origin });
      const clicked = await execute("browser_click", { role: "button", name: "Open report" });
      expect(clicked.title).toBe("Opener");
      expect(clicked.tabs).toEqual(expect.arrayContaining([
        expect.objectContaining({ url: `${origin}/report-editor`, active: false }),
      ]));
      const listed = await execute("browser_list_tabs", {});
      const popup = listed.tabs.find(tab => tab.url === `${origin}/report-editor`)!;
      expect(popup).toBeDefined();
      const activated = await execute("browser_activate_tab", { id: popup.id });
      expect(activated.title).toBe("Report editor");
      expect(activated.tabs.find(tab => tab.id === popup.id)?.active).toBe(true);
      expect((await execute("browser_click", { role: "button", name: "Read transient state" })).title).toBe("REPORT_STATE");
    } finally {
      await provider.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
