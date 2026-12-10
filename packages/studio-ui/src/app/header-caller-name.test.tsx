// @vitest-environment jsdom
// Behind omega serve the header chip names the signed-in caller the server reports in info (`caller`); with none it keeps saying Caller.
// Deterministic component interactions and a stylesheet check; not browser evidence.
import type { StudioCaller, StudioInfo } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { forgetRefusals, recordRefusal } from "../connection/refusals-seen.js";
import { readFileSync } from "node:fs";
import { Header } from "./Header.js";

const info = (name: "omega serve" | "omega dev", capabilities: string[] = ["prices", "presets"]): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name, version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities,
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024, outputTruncationBytes: false }
});
const named = (caller: StudioCaller | null): StudioInfo => ({ ...info("omega serve"), caller });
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
const open = async (page: HTMLElement) => {
  await act(async () => { chip(page)!.click(); });
  await vi.waitFor(() => expect(page.querySelector('[data-testid="caller-popover"]')).not.toBeNull());
  return page.querySelector('[data-testid="caller-popover"]')!;
};

describe("the header's caller chip with a name", () => {
  it("says the name, keeps it whole in the title and the accessible name, and titles the popover Signed in as", async () => {
    const page = await show(named({ name: "Ada Lovelace", kind: "user" }));
    expect(chip(page)?.textContent).toBe("Ada Lovelace");
    expect(chip(page)?.getAttribute("title")).toContain("Ada Lovelace");
    expect(chip(page)?.getAttribute("aria-label")).toContain("Ada Lovelace");
    const popover = await open(page);
    expect(popover.querySelector("h2")?.textContent).toBe("Signed in as Ada Lovelace");
    expect(popover.textContent).toMatch(/You can't/);
  });
  it("says Signed in with a key, or as the service, for a caller that is not a person", async () => {
    const key = await show(named({ name: "Deployment token", kind: "key" }));
    expect((await open(key)).querySelector("h2")?.textContent).toBe("Signed in with the server token");
  });
  it("with a null caller or none it says Caller and keeps today's popover words", async () => {
    for (const served of [named(null), info("omega serve")]) {
      const page = await show(served);
      expect(chip(page)?.textContent).toBe("Caller");
      expect(chip(page)?.getAttribute("title")).toBe("What this caller may do");
      expect((await open(page)).querySelector("h2")?.textContent).toBe("What this caller may do on this server");
      act(() => root?.unmount()); host?.remove();
    }
  });
  it("a name the server shortened shows one ellipsis in the chip, not the server's and the stylesheet's both", async () => {
    const name = "Maximilian Alexander Wellington-Fairbanks Senior Director of Re…";
    expect([...name]).toHaveLength(64);
    const page = await show(named({ name, kind: "user" }));
    const words = chip(page)!.querySelector(".caller-chip-words")!.textContent ?? "";
    // The stylesheet cuts the words with its own ellipsis, so the text it cuts holds none of its own.
    const css = readFileSync(`${process.cwd()}/src/theme/studio.css`, "utf8");
    const cssEllipsis = /\.caller-chip-words[^{]*\{[^}]*text-overflow:\s*ellipsis/.test(css) ? 1 : 0;
    expect((words.match(/…|\.\.\./g) ?? []).length + cssEllipsis).toBeLessThanOrEqual(1);
    expect(words.startsWith("Maximilian Alexander")).toBe(true);
    expect(chip(page)!.getAttribute("title")).toContain(name);
  });
  it("a 64-character name is whole in the label and shortened by the stylesheet, on a phone too", async () => {
    const name = "W".repeat(64);
    const page = await show(named({ name, kind: "user" }));
    expect(chip(page)?.getAttribute("aria-label")).toContain(name);
    const css = readFileSync(`${process.cwd()}/src/theme/studio.css`, "utf8");
    expect(css).toMatch(/\.caller-chip-words[^{]*\{[^}]*text-overflow:\s*ellipsis/);
    expect(css).toMatch(/\.caller-chip-words[^{]*\{[^}]*max-width/);
    // On a phone the chip keeps the name (not an icon only) and stays inside the window.
    const phone = css.slice(css.indexOf("@media (max-width: 599px)"));
    expect(phone).toMatch(/\.caller-chip-named[^{]*\{[^}]*max-width/);
  });
});
