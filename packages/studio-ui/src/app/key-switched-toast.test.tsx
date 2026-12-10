// @vitest-environment jsdom
// The key-switch note is a toast: it floats clear of the header (fixed, so the header's row neither grows nor shifts when it shows),
// top right under the header on a wide window and centred at the bottom on a phone; its words are said once in the chip's live
// region; its close button or Escape takes it away. Deterministic component interactions with a mocked server answer and
// stylesheet rules read as text; jsdom lays nothing out, so this is not browser evidence.
import type { StudioCaller, StudioInfo } from "@omega/studio-protocol/client";
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { noteSwitched } from "../connection/key-switched.js";
import { Header } from "./Header.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024 }, caller
}) as unknown as StudioInfo;
const ADA: StudioCaller = { name: "Ada Lovelace", kind: "user", id: "u_ada", may: ["run"] };
const css = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
/** Every declaration block whose selector list names `selector`, in `sheet` (media blocks flattened). */
const rules = (sheet: string, selector: RegExp) => [...sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .filter((match) => selector.test(match[1]!)).map((match) => match[2]!);

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined;
  vi.restoreAllMocks(); window.sessionStorage.clear();
});
async function show(): Promise<HTMLElement> {
  const connection = new StudioConnection(window.location.origin, "sk-ada-0001");
  vi.spyOn(connection.api, "info").mockResolvedValue(info(ADA));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>
    <Header project="support-desk" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} /></ConnectionProvider>));
  return host;
}
const region = (page: HTMLElement) => page.querySelector<HTMLElement>('.caller-said[role="status"]');
const toast = (page: HTMLElement) => page.querySelector<HTMLElement>('[data-testid="caller-switched-toast"]');

describe("the key-switch toast", () => {
  it("holds the live region, says who the page is signed in as, and its close button takes it away", async () => {
    noteSwitched();
    const page = await show();
    await vi.waitFor(() => expect(region(page)?.textContent).toBe("Now signed in as Ada Lovelace"));
    expect(toast(page), "the toast is drawn").not.toBeNull();
    expect(toast(page)!.contains(region(page)), "the live region is the toast's words").toBe(true);
    const close = toast(page)!.querySelector<HTMLButtonElement>("button");
    expect(close?.getAttribute("aria-label")).toBe("Dismiss");
    await act(async () => { close!.click(); });
    expect(region(page)!.textContent).toBe("");
    expect(toast(page)!.querySelector("button"), "no close button once it is gone").toBeNull();
  });

  it("Escape takes it away", async () => {
    noteSwitched();
    const page = await show();
    await vi.waitFor(() => expect(region(page)?.textContent).toBe("Now signed in as Ada Lovelace"));
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(region(page)!.textContent).toBe("");
  });

  it("the live region is in place, empty, before anything is said", async () => {
    const page = await show();
    expect(region(page)?.textContent).toBe("");
    expect(toast(page)!.querySelector("button")).toBeNull();
  });

  it("floats out of the header's flow: fixed, top right on a wide window and centred at the bottom on a phone", () => {
    const sheet = css("./caller-toast.css");
    const base = rules(sheet, /^\s*\.caller-toast\s*$/);
    expect(base.join(";")).toMatch(/position:\s*fixed/);
    expect(base.join(";")).toMatch(/right:/);
    const phone = sheet.slice(sheet.indexOf("@media (max-width: 599px)"));
    expect(phone.length < sheet.length, "a phone rule").toBe(true);
    expect(rules(phone, /\.caller-toast\b/).join(";")).toMatch(/bottom:/);
  });
});
