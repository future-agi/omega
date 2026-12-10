import { LocalSandbox, type JsonObject, type ToolExecutionContext } from "@omega/core";
import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import {
  createBrowserToolsForProvider,
  createOmegaPlaywrightBrowserToolsProvider,
  type OmegaBrowserToolResult,
} from "./index.js";
import { browserTargetFacts } from "./consequential-action.js";

function toolContext(signal: AbortSignal): ToolExecutionContext {
  return {
    runId: "run_cancel", traceId: "trace_cancel", sessionId: "session_cancel", signal,
    agent: { id: "agent_cancel", name: "Cancellation test", instructions: "Test", model: "test" },
    sandbox: new LocalSandbox("."),
    remember: async (record) => ({ id: "memory_cancel", createdAt: "2026-01-01", updatedAt: "2026-01-01", ...record }),
    learn: async () => undefined,
  };
}

function fixture() {
  const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  const target = {
    filter: () => target,
    count: async () => 1,
    isVisible: async () => true,
    inputValue: async () => "draft",
    // The page answers the consequence check with a plain control; a page that cannot answer is asked about (fail closed).
    // The focus read (a page script the provider sends before keys) finds the target itself holding focus.
    evaluate: vi.fn(async (fn: unknown) => {
      const facts = { name: "Save", submitControl: false, formHasPassword: false, formHasCard: false };
      if (fn === browserTargetFacts) return facts;
      return typeof (fn as { pageScript?: unknown }).pageScript === "string" ? { kind: "facts", facts } : undefined;
    }),
    focus: vi.fn(async (): Promise<void> => undefined),
    fill: vi.fn(async (): Promise<void> => undefined),
    type: vi.fn(async (): Promise<void> => undefined),
    press: vi.fn(async (): Promise<void> => undefined),
    click: vi.fn(async (): Promise<void> => undefined),
  };
  const page = { locator: () => target, close: vi.fn(async (): Promise<void> => undefined) };
  const getPage = vi.spyOn(provider as unknown as { getPage(): Promise<Page> }, "getPage")
    .mockResolvedValue(page as unknown as Page);
  vi.spyOn(provider, "snapshot").mockResolvedValue({ action: "snapshot" } as OmegaBrowserToolResult);
  const recovery = vi.spyOn(provider, "interactionRecoveryContext").mockResolvedValue("must not recover an aborted action");
  const tools = createBrowserToolsForProvider(provider);
  const execute = (name: string, input: JsonObject, signal: AbortSignal) =>
    tools.find((tool) => tool.name === name)!.execute(input, toolContext(signal));
  return { provider, target, page, getPage, recovery, execute };
}

describe("a3-agent-chat-integration-01: browser action cancellation", () => {
  it("does not even acquire a page for a pre-aborted tool", async () => {
    const { execute, getPage, target } = fixture();
    const controller = new AbortController();
    const stopped = new Error("Stop requested");
    controller.abort(stopped);
    await expect(execute("browser_click", { selector: "button" }, controller.signal)).rejects.toBe(stopped);
    expect(getPage).not.toHaveBeenCalled();
    expect(target.click).not.toHaveBeenCalled();
  });

  it("closes the action's captured page, not the replacement session, and waits for the action to settle", async () => {
    const { provider, target, page, recovery, execute } = fixture();
    const controller = new AbortController();
    const stopped = new Error("Stop requested");
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    let submitted = false;
    let closed = false;
    target.click.mockImplementation(async () => {
      entered();
      await wait;
      if (closed) throw new Error("Target closed");
      submitted = true;
    });
    page.close.mockImplementation(async () => { closed = true; });
    const pending = execute("browser_click", { selector: "button" }, controller.signal)
      .then(() => undefined, (error: unknown) => error);
    await started;
    const replacement = { close: vi.fn(async (): Promise<void> => undefined) };
    // A late abort must never look up whichever page/session is now current.
    (provider as unknown as { page: unknown }).page = replacement;
    provider.bindSession("replacement_session");
    controller.abort(stopped);
    release();
    expect(await pending).toBe(stopped);
    expect(submitted).toBe(false);
    expect(page.close).toHaveBeenCalledOnce();
    expect(replacement.close).not.toHaveBeenCalled();
    expect(recovery).not.toHaveBeenCalled();
  });

  it.each([true, false])("does not press Enter after a stopped fill/type stage (clear=%s)", async (clear) => {
    const { target, execute, recovery } = fixture();
    const controller = new AbortController();
    const stopped = new Error("Stop before Enter");
    const stop = async () => { controller.abort(stopped); };
    target.fill.mockImplementation(stop);
    target.type.mockImplementation(stop);
    await expect(execute("browser_type", {
      selector: "input", text: "draft", clear, pressEnter: true,
    }, controller.signal)).rejects.toBe(stopped);
    expect(target.press).not.toHaveBeenCalled();
    expect(recovery).not.toHaveBeenCalled();
  });

  it("does not fill another field or submit after Stop", async () => {
    const { target, execute } = fixture();
    const controller = new AbortController();
    const stopped = new Error("Stop during form fill");
    target.fill.mockImplementation(async () => { controller.abort(stopped); });
    await expect(execute("browser_fill_form", {
      fields: [
        { selector: "#first", type: "text", value: "draft" },
        { selector: "#second", type: "text", value: "draft" },
      ],
      submit: { selector: "button" },
    }, controller.signal)).rejects.toBe(stopped);
    expect(target.fill).toHaveBeenCalledTimes(1);
    expect(target.click).not.toHaveBeenCalled();
  });

  it("removes the abort listener after success so a later abort cannot close the tab", async () => {
    const { page, target, execute } = fixture();
    const controller = new AbortController();
    await execute("browser_type", { selector: "input", text: "draft", pressEnter: true }, controller.signal);
    expect(target.fill).toHaveBeenCalledOnce();
    expect(target.press).toHaveBeenCalledWith("Enter", {});
    controller.abort();
    expect(page.close).not.toHaveBeenCalled();
  });
});
