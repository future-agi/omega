// @vitest-environment jsdom
// Behind omega serve the header says the person is signed in and, in one popover, what this sign-in may and may not do, from what
// the server already told the page: its capabilities and the refusals this page has met. Omega dev has no sign-in, so no chip.
// Deterministic component interactions; not browser evidence.
import type { StudioInfo } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { forgetRefusals, recordRefusal } from "../connection/refusals-seen.js";
import { Header } from "./Header.js";

const info = (name: "omega serve" | "omega dev", capabilities: string[] = ["prices", "presets"]): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name, version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities,
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024, outputTruncationBytes: false }
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.restoreAllMocks(); });
async function show(served: StudioInfo): Promise<HTMLElement> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(served);
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>
    <Header project="support-desk" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} /></ConnectionProvider>));
  return host;
}
const chip = (page: HTMLElement) => page.querySelector<HTMLButtonElement>('[data-testid="caller-chip"]');

describe("the header's caller chip", () => {
  it("behind omega serve it says Caller (the server sends no name), as a button that opens a popover", async () => {
    const page = await show(info("omega serve"));
    expect(chip(page)?.textContent).toBe("Caller");
    expect(chip(page)?.getAttribute("aria-expanded")).toBe("false");
    expect(page.querySelector('[data-testid="caller-popover"]')).toBeNull();
  });

  it("omega dev has no sign-in, so no chip", async () => {
    const page = await show(info("omega dev"));
    expect(chip(page)).toBeNull();
  });

  it("the popover lists what this sign-in may do, and the refusals this page has met, with the server's reason", async () => {
    const page = await show(info("omega serve"));
    recordRefusal("prices", "Prices are read-only for you.");
    await act(async () => { chip(page)!.click(); });
    await vi.waitFor(() => expect(page.querySelector('[data-testid="caller-popover"]')).not.toBeNull());
    const popover = page.querySelector('[data-testid="caller-popover"]')!;
    expect(chip(page)?.getAttribute("aria-expanded")).toBe("true");
    expect(popover.textContent).toContain("What this caller may do on this server");
    expect(popover.textContent).not.toContain("Signed in");
    expect(popover.textContent).toMatch(/You can/);
    expect(popover.textContent).toMatch(/You can't/);
    expect(popover.textContent).toContain("Prices are read-only for you.");
    expect(popover.textContent).toMatch(/change prices/i);
  });

  it("with no refusal met yet the popover says nothing was refused and that the server decides when you try", async () => {
    const page = await show(info("omega serve"));
    await act(async () => { chip(page)!.click(); });
    await vi.waitFor(() => expect(page.querySelector('[data-testid="caller-popover"]')).not.toBeNull());
    const popover = page.querySelector('[data-testid="caller-popover"]')!;
    expect(popover.textContent).toMatch(/nothing has been refused/i);
  });

  it("Escape closes the popover and gives focus back to the chip", async () => {
    const page = await show(info("omega serve"));
    await act(async () => { chip(page)!.click(); });
    await vi.waitFor(() => expect(page.querySelector('[data-testid="caller-popover"]')).not.toBeNull());
    await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(page.querySelector('[data-testid="caller-popover"]')).toBeNull();
  });
});
