// @vitest-environment jsdom
// The caller popover's actions are buttons in the app's own button look: Use a different key and Sign out are secondary buttons, reached by
// Tab in that order, with Close a quiet button set apart at the end; in the switch form Use this key is the filled primary button and Cancel a
// secondary one. A key the server accepts reloads the tab, and the reloaded page says once, in a polite live region, who it is signed in as.
// Deterministic component interactions with a mocked fetch (jsdom does no layout: the shown-ness Tab needs is stubbed); not browser evidence.
import type { StudioCaller, StudioInfo } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { forgetRefusals } from "./refusals-seen.js";
import { Header } from "../app/Header.js";

const info = (caller: StudioCaller | null): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads", "presets", "prices"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024, outputTruncationBytes: false }, caller
});
const ADA: StudioCaller = { name: "Ada Lovelace", kind: "user", id: "u_ada", may: ["run"] };
const BOB: StudioCaller = { name: "Bob Builder", kind: "user", id: "u_bob", may: [] };

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
const unmount = () => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; };
afterEach(() => { unmount(); forgetRefusals(); vi.restoreAllMocks(); vi.unstubAllGlobals(); window.sessionStorage.clear(); });
async function show(caller: StudioCaller, key: string): Promise<{ readonly page: HTMLElement; readonly connection: StudioConnection }> {
  const connection = new StudioConnection(window.location.origin, key);
  vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>
    <Header project="support-desk" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} /></ConnectionProvider>));
  return { page: host, connection };
}
async function open(page: HTMLElement): Promise<HTMLElement> {
  await act(async () => { page.querySelector<HTMLButtonElement>('[data-testid="caller-chip"]')!.click(); });
  await vi.waitFor(() => expect(page.querySelector('[data-testid="caller-popover"]')).not.toBeNull());
  return page.querySelector<HTMLElement>('[data-testid="caller-popover"]')!;
}
const find = (within: ParentNode, testid: string) => within.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
/** The server: the one key it accepts answers with its caller, any other key is refused. */
const server = (accepted: string, caller: StudioCaller) => vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
  new Headers(init?.headers).get("authorization") === `Bearer ${accepted}`
    ? new Response(JSON.stringify(info(caller)), { status: 200, headers: { "content-type": "application/json" } })
    : new Response(JSON.stringify({ error: { code: "unauthorized", message: "Unknown key" } }), { status: 401, headers: { "content-type": "application/json" } }));
/** A button in the app's button look (theme/studio.css .button), not an underlined text link, of the given variant. */
function expectButton(element: HTMLElement | null, variant: string | null): void {
  expect(element?.tagName).toBe("BUTTON");
  expect(element!.classList.contains("button")).toBe(true);
  expect(element!.classList.contains("link-button")).toBe(false);
  expect(element!.getAttribute("data-variant")).toBe(variant);
}
const pressTab = (popover: HTMLElement) => act(() => { popover.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); });

describe("the caller popover's footer is buttons", () => {
  it("Use a different key and Sign out are secondary buttons and Close a quiet button set apart at the end, reached by Tab in that order", async () => {
    // jsdom lays nothing out; every element counts as shown so the popover's own Tab handling reaches it.
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    const popover = await open((await show(ADA, "sk-ada-0001")).page);
    const footer = find(popover, "caller-popover-footer")!;
    const [switchKey, signOut, close] = [...footer.querySelectorAll<HTMLElement>("button")];
    expect([switchKey, signOut, close].map((button) => button?.textContent)).toEqual(["Use a different key", "Sign out", "Close"]);
    expect(switchKey).toBe(find(popover, "caller-switch-key"));
    expect(signOut).toBe(find(popover, "caller-sign-out"));
    expectButton(switchKey!, "secondary");
    expectButton(signOut!, "secondary");
    expect(close!.classList.contains("button")).toBe(true);
    expect(close!.classList.contains("link-button")).toBe(false);
    // Set apart: pushed to the row's end, away from the two sign-in actions.
    expect(close!.style.marginLeft).toBe("auto");
    for (const button of [switchKey!, signOut!, close!]) expect(button.tabIndex).toBe(0);
    // The last stop of the body, then Tab: Use a different key, Sign out, Close.
    popover.querySelector<HTMLElement>("summary")!.focus();
    const reached: Array<Element | null> = [];
    for (let step = 0; step < 3; step += 1) { pressTab(popover); reached.push(document.activeElement); }
    expect(reached).toEqual([switchKey, signOut, close]);
  });

  it("in the switch form Use this key is the filled primary button and Cancel a secondary one", async () => {
    const popover = await open((await show(ADA, "sk-ada-0001")).page);
    await act(async () => { find(popover, "caller-switch-key")!.click(); });
    expectButton(find(popover, "caller-key-use"), "primary");
    expect(find(popover, "caller-key-use")!.getAttribute("type")).toBe("submit");
    expectButton(find(popover, "caller-key-cancel"), "secondary");
  });
});

describe("a switched key is acknowledged once on the reloaded page", () => {
  const acknowledgements = (page: HTMLElement) => [...page.querySelectorAll('[role="status"], [aria-live="polite"]')]
    .filter((region) => /Now signed in as/.test(region.textContent ?? ""));

  it("says \"Now signed in as Ada Lovelace\" in one polite live region after the reload, and not on a later load", async () => {
    vi.stubGlobal("fetch", server("sk-ada-0001", ADA));
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    const before = await show(BOB, "sk-bob-0002");
    vi.spyOn(before.connection, "useKey").mockResolvedValue({ kind: "checking" });
    const popover = await open(before.page);
    expect(acknowledgements(before.page)).toHaveLength(0);
    await act(async () => { find(popover, "caller-switch-key")!.click(); });
    const field = find(popover, "caller-key-field") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "sk-ada-0001");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { field.form!.requestSubmit(); });
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    unmount();

    // The reloaded page, signed in with the accepted key.
    const after = await show(ADA, "sk-ada-0001");
    await vi.waitFor(() => expect(acknowledgements(after.page).map((region) => region.textContent)).toEqual(["Now signed in as Ada Lovelace"]));
    unmount();

    // A later load in this tab says nothing about it.
    const later = await show(ADA, "sk-ada-0001");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(acknowledgements(later.page)).toHaveLength(0);
    expect(later.page.textContent).not.toContain("Now signed in");
  });

  it("a key the server refuses reloads nothing and leaves nothing to acknowledge", async () => {
    vi.stubGlobal("fetch", server("sk-ada-0001", ADA));
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    const before = await show(BOB, "sk-bob-0002");
    const popover = await open(before.page);
    await act(async () => { find(popover, "caller-switch-key")!.click(); });
    const field = find(popover, "caller-key-field") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "sk-eve-0003");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { field.form!.requestSubmit(); });
    await vi.waitFor(() => expect(find(popover, "caller-key-problem")).not.toBeNull());
    expect(reload).not.toHaveBeenCalled();
    unmount();
    const later = await show(BOB, "sk-bob-0002");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(later.page.textContent).not.toContain("Now signed in");
  });
});
