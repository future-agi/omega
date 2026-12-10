// @vitest-environment jsdom
// The caller popover says who is signed in, as what, and where: the caller's role (from info.caller's kind and may), its id, the
// server's host, and what a reload keeps. Deterministic component interactions; not browser evidence.
import { STUDIO_CALLER_ABILITIES, type StudioCaller, type StudioInfo } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { keepWords } from "../connection/CallerPopover.js";
import { forgetRefusals } from "../connection/refusals-seen.js";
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
async function show(caller: StudioCaller | null): Promise<HTMLElement> {
  const connection = new StudioConnection(window.location.origin, "k".repeat(43));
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
async function popoverOf(caller: StudioCaller | null): Promise<Element> {
  const page = await show(caller);
  await act(async () => { chip(page).click(); });
  await vi.waitFor(() => expect(page.querySelector('[data-testid="caller-popover"]')).not.toBeNull());
  return page.querySelector('[data-testid="caller-popover"]')!;
}
/** The popover's labelled facts: label -> value. */
const facts = (popover: Element): Record<string, string> => Object.fromEntries([...popover.querySelectorAll('[data-testid="caller-facts"] > div')]
  .map((row) => [row.querySelector("dt")?.textContent ?? "", row.querySelector("dd")?.textContent ?? ""]));
const done = () => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; };

describe("the caller popover names the role, the id and the server", () => {
  it("shows the role from kind and may, the id labelled ID, the server's host only, and what a reload keeps", async () => {
    // Every ability but the operator's own (Deploy, Stop, an agent's code and a call's try), from the protocol's list so a new ability is in it:
    // an Editor whose deploy and code are the operator's, never "Full access" beside a refusal.
    let popover = await popoverOf({ name: "Ada Lovelace", kind: "user", id: "u-7f3a9c",
      may: STUDIO_CALLER_ABILITIES.filter((ability) => ability !== "deployment:deploy" && ability !== "deployment:stop" && ability !== "source:read" && ability !== "calls:try") });
    const shown = facts(popover);
    expect(shown.Role).toBe("Editor (deploy and code are operator-only)");
    expect(shown.ID).toBe("u-7f3a9c");
    expect(shown.Server).toBe(window.location.host);
    expect(shown.Server).not.toMatch(/[/?#]/);
    // A copied link carries no key behind omega serve, so a new tab opened from one asks for the key as any new tab does.
    // A signed-in person's credential is named as the key page names it: their access key.
    expect(popover.textContent).toContain("Reloading this tab keeps you signed in. A new tab asks for your access key again, even one opened from a link you copied here.");
    expect(popover.textContent).not.toContain("k".repeat(43));
    done();

    popover = await popoverOf({ name: "Vera", kind: "user", id: "u-viewer", may: [] });
    expect(facts(popover).Role).toBe("Viewer");
    done();
    popover = await popoverOf({ name: "Deployment token", kind: "key", may: ["run"] });
    // omega serve's token is named first as the key page names it, its role beside it.
    expect(facts(popover).Role).toBe("Server token (Editor)");
    expect(facts(popover).ID).toBeUndefined();
    done();
    popover = await popoverOf({ name: "Platform service", kind: "service" });
    expect(facts(popover).Role).toBe("Platform service; the server decides each action");
    done();
    // An id-only principal: its id is the name the server gave, and it has the ID row every caller with an id gets.
    popover = await popoverOf({ name: "u_9f3a1c27", kind: "user", unnamed: true });
    expect(facts(popover).ID).toBe("u_9f3a1c27");
    done();
    // An id that reads as an email address is not shown.
    popover = await popoverOf({ name: "Ada", kind: "user", id: "ada@example.com" });
    expect(facts(popover).ID).toBeUndefined();
    expect(popover.textContent).not.toContain("@");
  });
});

describe("one ID row for every caller, and a role named from what the caller may do", () => {
  it("shows the ID row with the same markup for a named caller and for one with no display name", async () => {
    const row = (popover: Element) => [...popover.querySelectorAll('[data-testid="caller-facts"] > div')].find((item) => item.querySelector("dt")?.textContent === "ID");
    const name = "Maximilian Alexander Wellington-Fairbanks Senior Director of Re…";
    const named = row(await popoverOf({ name, kind: "user", id: "u_long" }));
    expect(named?.querySelector("dd")?.textContent).toBe("u_long");
    const namedMarkup = named?.outerHTML.replace("u_long", "<id>");
    done();
    const unnamed = row(await popoverOf({ name: "u_8f2c41", kind: "user", unnamed: true }));
    expect(unnamed?.querySelector("dd")?.textContent).toBe("u_8f2c41");
    expect(unnamed?.outerHTML.replace("u_8f2c41", "<id>")).toBe(namedMarkup);
  });
  it("names a caller refused only what no app caller may do as an Editor whose deploy and code are the operator's, apart from Ada who is refused deletes", async () => {
    const operatorOnly: readonly string[] = ["deployment:deploy", "deployment:stop", "source:read", "calls:try"];
    const full = STUDIO_CALLER_ABILITIES.filter((ability) => !operatorOnly.includes(ability));
    const fullRole = facts(await popoverOf({ name: "Grace Hopper", kind: "user", id: "u_full", may: full })).Role;
    done();
    const adaRole = facts(await popoverOf({ name: "Ada Lovelace", kind: "user", id: "u_ada",
      may: full.filter((ability) => !ability.endsWith(":delete")) })).Role;
    expect(fullRole).toBe("Editor (deploy and code are operator-only)");
    expect(fullRole).not.toMatch(/full access/i);
    expect(adaRole).not.toBe(fullRole);
  });
});

describe("what a reload and a new tab keep", () => {
  it("names a copied local access link as signing a new tab in only for omega dev's own key", () => {
    expect(keepWords(true, null)).toBe("Reloading this tab keeps you signed in. A local access link copied here opens a new tab signed in; any other new tab asks for the Studio key again.");
    expect(keepWords(false, null)).not.toMatch(/signed in;/);
  });
});

describe("a long name is readable whole, and a nameless chip shows the bare id", () => {
  it("the popover shows the whole given name and says the server shortened it; the chip's title and label hold it whole; the nameless chip says the id", async () => {
    // An 80-character name, as the server gives it: cut at 64 characters, ending in its cap marker.
    const given = `${"Maximilian Alexander ".repeat(4)}`.slice(0, 80);
    const name = `${[...given].slice(0, 63).join("")}…`;
    let page = await show({ name, kind: "user", id: "u-7f3a9c" });
    expect(chip(page).getAttribute("title")).toContain(name);
    expect(chip(page).getAttribute("aria-label")).toContain(name);
    await act(async () => { chip(page).click(); });
    await vi.waitFor(() => expect(page.querySelector('[data-testid="caller-popover"]')).not.toBeNull());
    // Every character the server kept and its marker "…", then the cut said in words.
    expect(page.querySelector('[data-testid="caller-popover"] h2')?.textContent).toBe(`Signed in as ${name} (shortened by the server)`);
    done();
    // A name that is not at the cap, or at the cap without the marker, is not called shortened.
    for (const whole of ["Ada…", "W".repeat(64)]) {
      const popover = await popoverOf({ name: whole, kind: "user" });
      expect(popover.querySelector("h2")?.textContent).toBe(`Signed in as ${whole}`);
      done();
    }
    page = await show({ name: "u-7f3a9c", kind: "user", unnamed: true });
    expect(chip(page).textContent).toBe("u-7f3a9c");
    expect(chip(page).getAttribute("aria-label")).toContain("Signed in as u-7f3a9c (no display name)");
    await act(async () => { chip(page).click(); });
    await vi.waitFor(() => expect(page.querySelector('[data-testid="caller-popover"]')).not.toBeNull());
    expect(page.querySelector('[data-testid="caller-popover"] h2')?.textContent).toBe("Signed in as u-7f3a9c (no display name)");
  });
});
