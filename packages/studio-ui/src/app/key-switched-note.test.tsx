// @vitest-environment jsdom
// The page a switched key reloads into says once who it is signed in as: in a live region the chip draws before anything fills it,
// cleared for good when the chip opens, and cleared after a while under StrictMode as without it. Deterministic component
// interactions with a mocked server answer; not browser or screen-reader evidence.
import type { StudioCaller, StudioInfo } from "@omega/studio-protocol/client";
import { act, StrictMode } from "react";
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
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined;
  vi.useRealTimers(); vi.restoreAllMocks(); window.sessionStorage.clear();
});
async function show(strict = false): Promise<HTMLElement> {
  const connection = new StudioConnection(window.location.origin, "sk-ada-0001");
  vi.spyOn(connection.api, "info").mockResolvedValue(info(ADA));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const page = <ConnectionProvider connection={connection}>
    <Header project="support-desk" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} /></ConnectionProvider>;
  await act(async () => root!.render(strict ? <StrictMode>{page}</StrictMode> : page));
  return host;
}
const region = (page: HTMLElement) => page.querySelector<HTMLElement>('.caller-said[role="status"]');
const chip = (page: HTMLElement) => page.querySelector<HTMLButtonElement>('[data-testid="caller-chip"]')!;

describe("the key-switch note", () => {
  it("the chip draws its empty live region on every served page, before any note fills it", async () => {
    const page = await show();
    expect(region(page), "present while served").not.toBeNull();
    expect(region(page)!.textContent).toBe("");
  });

  it("is said once: opening the chip clears it, and closing the chip does not say it again", async () => {
    noteSwitched();
    const page = await show();
    await vi.waitFor(() => expect(region(page)?.textContent).toBe("Now signed in as Ada Lovelace"));
    await act(async () => { chip(page).click(); });
    expect(region(page)!.textContent).toBe("");
    await act(async () => { chip(page).click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(region(page)!.textContent, "not said a second time").toBe("");
  });

  it("clears itself after a while under StrictMode", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    noteSwitched();
    const page = await show(true);
    await vi.waitFor(() => expect(region(page)?.textContent).toBe("Now signed in as Ada Lovelace"));
    await act(async () => { vi.advanceTimersByTime(9000); });
    expect(region(page)!.textContent).toBe("");
  });
});
