// @vitest-environment jsdom
// Notices sit in the notices strip under the header, in the page's flow, so they push the page down instead of covering it (the
// key-switch note is a toast of its own, out of the header's flow); the
// link-key check in flight closes on nothing; a rejected key reads at one text size wherever it is said. Deterministic component
// interactions and stylesheet rules; jsdom lays nothing out, so this is not browser evidence.
import { StudioClientError, type StudioCaller, type StudioInfo } from "@omega/studio-protocol/client";
import { readFileSync } from "node:fs";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { KeyLinkPrompt } from "./KeyLinkPrompt.js";
import { LinkKeyOffers } from "./link-offer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const css = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
/** Every declaration block whose selector list names `selector`. */
const rules = (sheet: string, selector: RegExp) => [...sheet.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .filter((match) => selector.test(match[1]!)).map((match) => match[2]!);
const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024 }, caller
}) as unknown as StudioInfo;
const ADA: StudioCaller = { name: "Ada Lovelace", kind: "user", id: "ada", may: ["run"] };
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.restoreAllMocks(); });
async function mount(element: ReactElement): Promise<HTMLElement> {
  const connection = new StudioConnection(window.location.origin, "sk-ada-0001");
  vi.spyOn(connection.api, "info").mockResolvedValue(info(ADA));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>{element}</ConnectionProvider>));
  return host;
}
const find = (page: ParentNode, testid: string) => page.querySelector<HTMLElement>(`[data-testid="${testid}"]`);

describe("notices sit in the page's flow under the header", () => {
  it("the wrong-link toast is drawn in the notices strip after the header, not fixed over the page", async () => {
    const offers = new LinkKeyOffers(() => Promise.reject(new StudioClientError(401, "unauthorized", "no valid identity")));
    const page = await mount(<div className="studio"><header className="header" /><div className="notices" id="studio-notices" />
      <main><h1>Agents</h1></main><KeyLinkPrompt offers={offers} /></div>);
    await act(async () => { offers.offer("sk-eve-0666"); });
    await vi.waitFor(() => expect(find(page, "link-offer-refused")).not.toBeNull());
    expect(find(page, "link-offer-refused")!.closest(".notices"), "inside the strip under the header").not.toBeNull();
    for (const block of rules(css("./link-offer.css"), /\.toast-region/)) expect(block).not.toMatch(/position:\s*(fixed|absolute)/);
    const strip = rules(css("../theme/studio.css"), /(^|,)\s*\.notices\b/);
    expect(strip.length, "the strip has its own rule").toBeGreaterThan(0);
    for (const block of strip) expect(block).not.toMatch(/position:\s*(fixed|absolute)/);
  });

  it("the key-switch note is a toast out of the header's flow (app/caller-toast.css), not a notice in the strip", () => {
    const toast = rules(css("../app/caller-toast.css"), /^\s*\.caller-toast\s*$/);
    expect(toast.length).toBeGreaterThan(0);
    expect(toast[0]).toMatch(/position:\s*fixed/);
    for (const block of toast) expect(block).not.toMatch(/position:\s*(static|relative)/);
  });
});

describe("the link-key check in flight", () => {
  it("an Escape meant for something else on the page leaves the check showing and its answer to come", async () => {
    const offers = new LinkKeyOffers(() => new Promise(() => undefined));
    const page = await mount(<><main><h1>Agents</h1></main><KeyLinkPrompt offers={offers} /></>);
    await act(async () => { offers.offer("sk-eve-0666"); });
    expect(find(page, "link-offer-checking")).not.toBeNull();
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(find(page, "link-offer-checking"), "the check is still showing").not.toBeNull();
    expect(offers.snapshot()?.kind).toBe("checking");
  });
});

describe("a rejected key reads at one size", () => {
  it("the key-problem look sets its own text size, so the sign-in card and the popover's switch form say it alike", () => {
    const blocks = rules(css("./reconnect.css"), /^\s*\.key-problem\s*$/);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatch(/font-size:\s*14px/);
  });
});
