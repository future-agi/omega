// @vitest-environment jsdom
// The gate speaks for the server the page reached: behind omega serve the stopped banner names omega serve and its server
// token (omega dev's words only on omega dev), a token this tab signed in with that the server then refuses says the server
// token changed (not "check it and paste it again", for a paste nobody made), the field's Show turns to Hide while the key is
// shown (aria-pressed), and omega serve's placeholder is short enough to show whole beside Show on a 390 px phone.
// Deterministic component interactions with a stubbed fetch; not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { ReconnectView } from "./ReconnectView.js";
import * as copy from "./reconnect-copy.js";

const SERVE_REFUSAL = "This request carries no valid bearer token for this agent server.";
const DEV_REFUSAL = "This request carries no valid Studio key. The link needs this project's Studio key: it is in .omega/studio.key in the project, readable only by you, or in OMEGA_STUDIO_TOKEN when omega dev was started with it.";
const DEV_KEY = "A".repeat(20) + "_-" + "b".repeat(21);
const info = (name: string) => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name, version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1024 }, caller: null
});
const ok = (name: string) => () => Promise.resolve(new Response(JSON.stringify(info(name)), { status: 200 }));
const refusedBy = (message: string) => () => Promise.resolve(new Response(JSON.stringify({ error: { code: "unauthorized", message } }), { status: 401 }));
const nothing = () => Promise.reject(new TypeError("fetch failed"));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.unstubAllGlobals(); });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

/** A page that reached `server` with `key`, then got `then` for every later request; the gate shown over (or in place of) the page. */
async function after(server: string, key: string, then: () => Promise<Response>, overlay: boolean): Promise<HTMLElement> {
  let answer: () => Promise<Response> = ok(server);
  vi.stubGlobal("fetch", vi.fn(() => answer()));
  const connection = new StudioConnection("http://127.0.0.1:4190", key);
  await connection.probe();
  expect(connection.gate.kind).toBe("ready");
  answer = then;
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}><ReconnectView overlay={overlay} /></ConnectionProvider>));
  await settle();
  return host;
}
const words = (page: HTMLElement) => (page.textContent ?? "").replace(/\s+/g, " ").trim();
const problem = (page: HTMLElement) => page.querySelector('[data-testid="gate-problem"]')?.textContent ?? null;
const field = (page: HTMLElement) => page.querySelector<HTMLInputElement>('[data-testid="gate-key"]')!;

describe("the stopped banner names the server the page reached", () => {
  it("behind omega serve: says omega serve stopped and names its server token, with no omega dev words", async () => {
    const page = await after("omega serve", "sk-serve-token-0001", nothing, true);
    const banner = page.querySelector('[data-gate="unreachable"]');
    expect(banner?.classList.contains("stopped-banner")).toBe(true);
    const said = words(page);
    expect(said).toMatch(/^omega serve stopped\./);
    expect(said).toContain("server token");
    expect(said).not.toMatch(/omega dev/);
    expect(said).toContain("this page reconnects by itself");
  });

  it("behind omega dev: the omega dev words", async () => {
    const page = await after("omega dev", DEV_KEY, nothing, true);
    expect(words(page)).toBe(`${copy.STOPPED_BANNER} Try again now`);
  });
});

describe("a token this tab signed in with, refused afterwards", () => {
  it("behind omega serve: says the server token changed, not to check a paste nobody made", async () => {
    const page = await after("omega serve", "sk-serve-token-0001", refusedBy(SERVE_REFUSAL), true);
    const said = problem(page) ?? "";
    expect(said).toMatch(/server token changed/i);
    expect(said).not.toMatch(/paste it again|check it/i);
    expect(words(page)).not.toMatch(/omega dev/);
  });

  it("behind omega dev: says the Studio key changed, not to check a paste nobody made", async () => {
    const page = await after("omega dev", DEV_KEY, refusedBy(DEV_REFUSAL), true);
    const said = problem(page) ?? "";
    expect(said).toMatch(/changed/i);
    expect(said).not.toMatch(/paste it again|check it/i);
  });

  it("a wrong token pasted after that still reads as a wrong paste", async () => {
    const page = await after("omega serve", "sk-serve-token-0001", refusedBy(SERVE_REFUSAL), true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(page), "sk-wrong-token-0002");
      field(page).dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { page.querySelector<HTMLFormElement>(".reconnect-form")!.requestSubmit(); });
    await settle(); await settle();
    expect(problem(page)).toBe(`${copy.SERVE_REJECTED} ${copy.NEXT_STEP_SERVER_TOKEN}`);
  });
});

describe("the key field", () => {
  it("Show turns to Hide while the key is shown, with aria-pressed, and back", async () => {
    const page = await after("omega serve", "sk-serve-token-0001", refusedBy(SERVE_REFUSAL), false);
    const show = page.querySelector<HTMLButtonElement>('[data-testid="gate-key-show"]')!;
    expect(show.textContent).toBe("Show");
    expect(show.getAttribute("aria-pressed")).toBe("false");
    expect(field(page).type).toBe("password");
    await act(async () => { show.click(); });
    expect(show.textContent).toBe("Hide");
    expect(show.getAttribute("aria-pressed")).toBe("true");
    expect(field(page).type).toBe("text");
    await act(async () => { show.click(); });
    expect(show.textContent).toBe("Show");
    expect(show.getAttribute("aria-pressed")).toBe("false");
    expect(field(page).type).toBe("password");
  });

  it("omega serve's placeholder is short, as omega dev's is, so a 390 px phone shows it whole beside Show", async () => {
    const page = await after("omega serve", "sk-serve-token-0001", refusedBy(SERVE_REFUSAL), false);
    const placeholder = field(page).getAttribute("placeholder") ?? "";
    expect(placeholder).toBe("Server token");
    expect(placeholder.length).toBeLessThanOrEqual(copy.DEV_KEY_PLACEHOLDER.length);
  });
});
