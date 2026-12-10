import { InMemoryPermissionStore, PermissionController, createAgentProcessRef, createInMemoryBrowserArtifactSink, type JsonObject, type ToolExecutionContext } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { createBrowserToolsForProvider, createOmegaPlaywrightBrowserToolsProvider, type OmegaBrowserToolResult } from "./index.js";
import { createDrivingBrowserSessionProvider } from "./driving-session-provider.js";
import { createPlaywrightBrowserSessionProvider } from "./session-provider.js";

const context = {
  agent: { id: "dialog-regression", name: "Dialog regression", instructions: "Test browser dialogs", model: "test" },
  sessionId: "dialog-session", runId: "dialog-run", traceId: "dialog-trace",
} as ToolExecutionContext;
type DialogResult = OmegaBrowserToolResult & { dialog?: { id: string; type: string; message: string; status: string } };

function fixture() {
  const provider = createOmegaPlaywrightBrowserToolsProvider({ confirmConsequential: async () => true, screenshot: false });
  const tools = createBrowserToolsForProvider(provider);
  return {
    provider,
    async execute(name: string, input: JsonObject): Promise<DialogResult> {
      const tool = tools.find(tool => tool.name === name);
      expect(tool, name).toBeDefined();
      return await tool!.execute(input, context) as DialogResult;
    },
  };
}

const url = `data:text/html,${encodeURIComponent(`<title>Native dialogs</title>
<button onclick="window.clicks=(window.clicks||0)+1;document.title=confirm('Send order?')?'Sent '+window.clicks:'Canceled'">Send order</button>
<button onclick="const name=prompt('Report name?','Draft');document.title=name===null?'Canceled':'Saved '+name">Name report</button>
<button onclick="if(confirm('Continue?'))document.title=prompt('Next name?')||'Empty'">Two dialogs</button>`)}`;

describe("native dialog tool contract (a3-agent-browser-02)", () => {
  it("exposes a mutating, permission-governed response instead of silently canceling", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ confirmConsequential: async () => true, screenshot: false });
    const store = new InMemoryPermissionStore();
    const tool = createBrowserToolsForProvider(provider, {
      permissionController: new PermissionController(store),
      permissionEnforcement: { mode: "all-permissions" },
    }).find(tool => tool.name === "browser_handle_dialog");
    expect(tool).toBeDefined();
    expect(tool!.annotations).toMatchObject({ readOnly: false, destructive: true, permissions: [expect.objectContaining({ id: "browser.control" })] });
    await expect(tool!.execute({ id: "dialog_1", accept: true }, context)).rejects.toMatchObject({ name: "ToolPermissionRequiredError" });
    expect(provider.hasPage()).toBe(false);
  });
});

describe.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("native confirm/prompt recovery (a3-agent-browser-02)", () => {
  function managedFixture() {
    const f = fixture();
    const recorder = createPlaywrightBrowserSessionProvider({
      page: f.provider,
      artifactSink: createInMemoryBrowserArtifactSink(),
      persistence: { persist: async () => undefined },
      persistIntervalMs: 0,
    });
    const driver = createDrivingBrowserSessionProvider({
      tools: f.provider, recorder,
      // Permit the fixture's local data URLs through the navigation governance gate.
      governance: { approver: () => ({ approved: true, approver: "fixture" }) },
    });
    return { ...f, driver };
  }

  it.each([
    { selector: "button:nth-of-type(1)", type: "confirm", title: "Sent 1", promptText: undefined },
    { selector: "button:nth-of-type(2)", type: "prompt", title: "Saved Quarterly", promptText: "Quarterly" },
  ])("returns a managed $type id before recording can block and resumes capture after resolution", async ({ selector, type, title, promptText }) => {
    const { provider, driver, execute } = managedFixture();
    const sessionId = "managed-dialog";
    try {
      await driver.ensureOpen(sessionId, createAgentProcessRef({ id: sessionId, agentId: "dialogs", agentName: "Dialogs" }));
      await driver.navigate(sessionId, { url });
      const capture = vi.spyOn(provider, "capturePng");
      const storage = vi.spyOn(provider, "storageState");
      const clicked = await driver.act(sessionId, { action: "click", selector });
      expect(clicked.dialog).toMatchObject({ type, status: "pending" });
      expect(clicked.event.data.dialog).toEqual(clicked.dialog);
      expect(clicked.capture).toBeUndefined();
      expect(capture).not.toHaveBeenCalled();
      expect(storage).not.toHaveBeenCalled();
      // Other screenshot callers must also return without executing against the blocked page.
      expect(await provider.capturePng()).toBeUndefined();
      const accepted = await execute("browser_handle_dialog", {
        id: clicked.dialog!.id, accept: true, ...(promptText !== undefined ? { promptText } : {}),
      });
      expect(accepted.title).toBe(title);
      const resumed = await driver.act(sessionId, { action: "read" });
      expect(resumed.capture).toBeDefined();
      expect(resumed.dialog).toBeUndefined();
      expect(storage).toHaveBeenCalledTimes(1);
    } finally { await provider.close(); }
  }, 25_000);

  it("returns a managed navigation dialog instead of waiting for page evidence", async () => {
    const { provider, driver, execute } = managedFixture();
    const sessionId = "managed-navigation-dialog";
    try {
      await driver.ensureOpen(sessionId, createAgentProcessRef({ id: sessionId, agentId: "dialogs", agentName: "Dialogs" }));
      const capture = vi.spyOn(provider, "capturePng");
      const storage = vi.spyOn(provider, "storageState");
      const result = await driver.navigate(sessionId, {
        url: `data:text/html,${encodeURIComponent("<script>document.title=confirm('Open report?')?'Report opened':'Canceled'</script>")}`,
      });
      expect(result.dialog).toMatchObject({ type: "confirm", message: "Open report?", status: "pending" });
      expect(result.event.data.dialog).toEqual(result.dialog);
      expect(result.capture).toBeUndefined();
      expect(capture).not.toHaveBeenCalled();
      expect(storage).not.toHaveBeenCalled();
      expect((await execute("browser_handle_dialog", { id: result.dialog!.id, accept: true })).title).toBe("Report opened");
      expect((await driver.screenshot(sessionId)).artifactRef).toBeDefined();
    } finally { await provider.close(); }
  }, 25_000);

  it("returns a pending confirm without deadlocking, then accepts the original click exactly once", async () => {
    const { provider, execute } = fixture();
    try {
      await provider.open({ url });
      const clicked = await execute("browser_click", { role: "button", name: "Send order", timeoutMs: 1_000 });
      expect(clicked.dialog).toMatchObject({ type: "confirm", message: "Send order?", status: "pending" });
      expect((await provider.snapshot()).dialog).toEqual(clicked.dialog);
      await expect(execute("browser_handle_dialog", { id: "stale-dialog", accept: true })).rejects.toThrow(/dialog/i);
      provider.lockAgentInput();
      await expect(execute("browser_handle_dialog", { id: clicked.dialog!.id, accept: true })).rejects.toThrow();
      provider.unlockAgentInput();
      const accepted = await execute("browser_handle_dialog", { id: clicked.dialog!.id, accept: true });
      expect(accepted.title).toBe("Sent 1");
      expect(accepted.dialogOutcome).toMatchObject({ id: clicked.dialog!.id, status: "accepted" });
      await expect(execute("browser_handle_dialog", { id: clicked.dialog!.id, accept: true })).rejects.toThrow(/dialog/i);
    } finally { await provider.close(); }
  }, 15_000);

  it("supplies prompt text and explicitly dismisses prompts", async () => {
    const { provider, execute } = fixture();
    try {
      await provider.open({ url });
      const clicked = await execute("browser_click", { role: "button", name: "Name report", timeoutMs: 1_000 });
      expect(clicked.dialog).toMatchObject({ type: "prompt", message: "Report name?", status: "pending" });
      const accepted = await execute("browser_handle_dialog", { id: clicked.dialog!.id, accept: true, promptText: "Quarterly report" });
      expect(accepted.title).toBe("Saved Quarterly report");
      const next = await execute("browser_click", { role: "button", name: "Name report", timeoutMs: 1_000 });
      const dismissed = await execute("browser_handle_dialog", { id: next.dialog!.id, accept: false });
      expect(dismissed.title).toBe("Canceled");
      expect(dismissed.dialogOutcome).toMatchObject({ status: "dismissed" });
    } finally { await provider.close(); }
  }, 15_000);

  it("handles consecutive dialogs and dialogs in newly opened tabs", async () => {
    const { provider, execute } = fixture();
    try {
      await provider.open({ url: "data:text/html,<title>First tab</title>" });
      const firstTab = provider.activeTabId();
      await provider.openTab();
      expect(provider.activeTabId()).not.toBe(firstTab);
      // Load the data: fixture through browser navigation, not the tab address bar's host normalization.
      await provider.open({ url });
      expect(provider.currentUrl()).toBe(url);
      const clicked = await execute("browser_click", { role: "button", name: "Two dialogs", timeoutMs: 1_000 });
      expect(clicked.dialog?.type).toBe("confirm");
      const next = await execute("browser_handle_dialog", { id: clicked.dialog!.id, accept: true });
      expect(next.dialog?.type).toBe("prompt");
      expect(next.dialog?.id).not.toBe(clicked.dialog!.id);
      expect((await execute("browser_handle_dialog", { id: next.dialog!.id, accept: true, promptText: "Finished" })).title).toBe("Finished");
    } finally { await provider.close(); }
  }, 15_000);
});
