// @vitest-environment jsdom
// The caller chip, graded: what this caller may do from the server's own answer, a labelled id, a key shown as a key with a sign-out, and a phone
// header that does not wrap. Deterministic component interactions and a stylesheet check; not browser evidence.
import type { StudioCaller, StudioInfo } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { forgetRefusals, recordRefusal } from "../connection/refusals-seen.js";
import { Header } from "./Header.js";

const info = (caller: StudioCaller | null): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads", "presets", "prices"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024, outputTruncationBytes: false }, caller
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.restoreAllMocks(); });
async function show(caller: StudioCaller | null, connection = new StudioConnection("http://127.0.0.1:4190", undefined)): Promise<HTMLElement> {
  vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>
    <Header project="support-desk" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} /></ConnectionProvider>));
  return host;
}
const chip = (page: HTMLElement) => page.querySelector<HTMLButtonElement>('[data-testid="caller-chip"]')!;
const open = async (page: HTMLElement) => {
  await act(async () => { chip(page).click(); });
  await vi.waitFor(() => expect(page.querySelector('[data-testid="caller-popover"]')).not.toBeNull());
  return page.querySelector('[data-testid="caller-popover"]')!;
};
const items = (popover: Element, testid: string) => [...popover.querySelectorAll(`[data-testid="${testid}"] li`)].map((item) => item.textContent ?? "");

describe("finding 2: what this caller may do comes from the server's answer for this caller", () => {
  it("a caller the server says may run and stop this server is told so, and is told what they may not do", async () => {
    const popover = await open(await show({ name: "Ada Lovelace", kind: "user", may: ["run", "assistants:create", "deployment:stop"] }));
    expect(items(popover, "caller-may")).toEqual(expect.arrayContaining(["Run agents and send chat messages", "Create agents", "Stop this server"]));
    expect(items(popover, "caller-refused")).toEqual(expect.arrayContaining(["Open Deploy and deploy — Only the server operator can deploy", "Change prices", "Delete agents"]));
    expect(popover.textContent).not.toContain("Nothing has been refused");
  });
  it("a viewer the server refuses a run is not told they can run, and the refusal's reason shows beside it", async () => {
    const page = await show({ name: "Vera", kind: "user", may: [] });
    act(() => recordRefusal("run", "Viewers cannot start runs."));
    const popover = await open(page);
    expect(items(popover, "caller-may").join("|")).not.toMatch(/Run agents/);
    expect(items(popover, "caller-refused")).toContain("Run agents or send chat messages — Viewers cannot start runs.");
  });
  it("a refusal met on the page leaves the list that said none, with or without the server's own answer", async () => {
    const page = await show({ name: "Ada", kind: "user" });
    let popover = await open(page);
    expect(popover.textContent).toContain("Nothing has been refused on this page yet");
    recordRefusal("prices", "Prices are read-only.");
    await vi.waitFor(() => expect(popover.textContent).not.toContain("Nothing has been refused"));
    expect(items(popover, "caller-refused")).toEqual(["Change prices — Prices are read-only."]);
    popover = page.querySelector('[data-testid="caller-popover"]')!;
    expect(popover).not.toBeNull();
  });
});

describe("finding 3: an id is labelled, a long name is whole in the popover", () => {
  it("a principal with no display name is named by its id, not claimed as a person", async () => {
    const page = await show({ name: "u_9f3a1c27", kind: "user", unnamed: true });
    expect(chip(page).getAttribute("aria-label")).toContain("Signed in as u_9f3a1c27 (no display name)");
    expect(chip(page).getAttribute("title")).toContain("Signed in as u_9f3a1c27 (no display name)");
    expect(chip(page).getAttribute("aria-label")).not.toMatch(/\buser\b/);
    const heading = (await open(page)).querySelector("h2")?.textContent;
    expect(heading).toBe("Signed in as u_9f3a1c27 (no display name)");
    expect(heading).not.toMatch(/\buser\b/);
  });
  it("the popover title is the whole capped name and wraps; only the chip cuts it", async () => {
    const name = `${"Maximilian ".repeat(5)}Alexander`.slice(0, 63) + "…";
    const page = await show({ name, kind: "user" });
    // The heading keeps the server's marker "…" and says the cut in words after it.
    expect((await open(page)).querySelector("h2")?.textContent).toBe(`Signed in as ${name} (shortened by the server)`);
    const css = readFileSync(`${process.cwd()}/src/theme/studio.css`, "utf8");
    expect(css).toMatch(/\.caller-popover-title[^{]*\{[^}]*overflow-wrap:\s*anywhere/);
  });
});

describe("finding 4: a key is shown as a key, and every caller can sign out", () => {
  it("a dispatch key says API key with its label and a key icon; omega serve's token says Server token", async () => {
    let page = await show({ name: "dispatch:ci", kind: "key" });
    expect(chip(page).textContent).toBe("API key: dispatch:ci");
    expect(chip(page).querySelector("svg")?.innerHTML).toContain("circle");
    expect((await open(page)).querySelector("h2")?.textContent).toBe("Signed in with API key: dispatch:ci");
    act(() => root?.unmount()); host?.remove();
    page = await show({ name: "Deployment token", kind: "key" });
    expect(chip(page).textContent).toBe("Server token");
  });
  it("each kind has Sign out and Use a different key; only Sign out forgets the key", async () => {
    for (const [caller, testId, words, forgets] of [[{ name: "Ada", kind: "user" }, "caller-sign-out", "Sign out", 1], [{ name: "dispatch:ci", kind: "key" }, "caller-switch-key", "Use a different key", 0], [null, "caller-sign-out", "Sign out", 1]] as const) {
      const connection = new StudioConnection("http://127.0.0.1:4190", "k".repeat(43));
      const out = vi.spyOn(connection, "signOut").mockImplementation(() => undefined);
      vi.stubGlobal("location", { ...window.location, reload: vi.fn() });
      const popover = await open(await show(caller, connection));
      const button = popover.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
      expect(button.textContent).toBe(words);
      await act(async () => { button.click(); });
      // Sign out waits for the popover's history entry to come off (use-back-closes.ts) before it signs out.
      await vi.waitFor(() => expect(out).toHaveBeenCalledTimes(forgets));
      act(() => root?.unmount()); host?.remove();
      vi.unstubAllGlobals();
    }
  });
  it("signing out forgets the stored key and sends no key afterwards", () => {
    const forget = vi.fn();
    const connection = new StudioConnection("http://127.0.0.1:4190", "k".repeat(43), undefined, forget);
    connection.signOut();
    expect(forget).toHaveBeenCalledTimes(1);
    expect(connection.pageLink("#/")).toBe("http://127.0.0.1:4190/#/");
  });
});

describe("finding 5: the phone header", () => {
  it("gives the chip a 44 px box with a readable icon, and cuts the name inside the chip", () => {
    const css = readFileSync(`${process.cwd()}/src/theme/studio.css`, "utf8");
    const phone = css.slice(css.indexOf("@media (max-width: 599px)"));
    expect(phone).toMatch(/\.caller-chip \{[^}]*height:\s*44px/);
    expect(phone).toMatch(/\.caller-chip-icon \{[^}]*width:\s*20px/);
    expect(phone).toMatch(/\.caller-chip-named \.caller-chip-words \{[^}]*text-overflow:\s*ellipsis/);
  });
});
