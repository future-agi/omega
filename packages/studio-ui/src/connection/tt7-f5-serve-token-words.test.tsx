// @vitest-environment jsdom
// omega serve's gate names its credential the server token everywhere the page shows it, and an edit clears the gate's red
// error: once the field's value changes, the empty, wrong and digest errors go away (Open says again what is wrong).
// Deterministic component interactions with a stubbed fetch; not browser evidence.
import type { StudioCaller, StudioInfo } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { KeyLinkPrompt } from "./KeyLinkPrompt.js";
import { LinkKeyOffers } from "./link-offer.js";
import { ReconnectView } from "./ReconnectView.js";
import { SERVE_DIGEST_REFUSED } from "./reconnect-copy.js";

const SERVE_REFUSAL = "This request carries no valid bearer token for this agent server.";
const DIGEST = "sha256:" + "0f".repeat(32);

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
const done = () => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; };
afterEach(() => { done(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

async function mount(connection: StudioConnection, body: React.ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>{body}</ConnectionProvider>));
  await settle();
  return host;
}
async function serveGate(key: string | undefined): Promise<HTMLElement> {
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: { code: "unauthorized", message: SERVE_REFUSAL } }), { status: 401 }))));
  const connection = new StudioConnection("http://127.0.0.1:4190", key);
  await connection.probe();
  return mount(connection, <ReconnectView overlay={false} />);
}
const field = (page: HTMLElement) => page.querySelector<HTMLInputElement>('[data-testid="gate-key"]')!;
const problem = (page: HTMLElement) => page.querySelector('[data-testid="gate-problem"]')?.textContent ?? null;
async function type(page: HTMLElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(page), value);
    field(page).dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function open(page: HTMLElement): Promise<void> {
  await act(async () => { page.querySelector<HTMLFormElement>(".reconnect-form")!.requestSubmit(); });
  await settle(); await settle();
}

describe("the omega serve gate", () => {
  it("clears its red error as soon as the field changes, for an empty, a wrong and a digest paste", async () => {
    const page = await serveGate(undefined);
    await open(page);
    expect(problem(page)).toBe("Paste the server token first.");
    expect(field(page).getAttribute("placeholder")).toBe("Server token");
    await type(page, "s");
    expect(problem(page), "an edit clears the empty error").toBeNull();
    expect(field(page).getAttribute("aria-invalid")).toBe("false");

    await type(page, "sk-wrong-token-0002");
    await open(page);
    expect(problem(page)).toBe("That server token was not accepted. Check it and paste it again. If it still fails, ask your operator for a new server token.");
    await type(page, "sk-wrong-token-000");
    expect(problem(page), "an edit clears the not-accepted error").toBeNull();

    await type(page, DIGEST);
    await open(page);
    expect(problem(page)).toBe(SERVE_DIGEST_REFUSED);
    await type(page, "sk-right-token-0001");
    expect(problem(page), "an edit clears the digest error").toBeNull();
    expect(field(page).hasAttribute("aria-describedby")).toBe(false);
  });

  it("clears the error a refused stored token shows once the field changes", async () => {
    const page = await serveGate("sk-old-token-0001");
    expect(problem(page)).toBe("That server token was not accepted. Check it and paste it again. If it still fails, ask your operator for a new server token.");
    await type(page, "x");
    expect(problem(page)).toBeNull();
  });

  it("asks about a link's server token without calling it a key", async () => {
    const token = { name: "Deployment token", kind: "key", may: ["run"] } as StudioCaller;
    const info = {
      protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
      project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs"],
      store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null },
      limits: { maxBodyBytes: 1024 }, caller: token
    } as unknown as StudioInfo;
    const connection = new StudioConnection(window.location.origin, "sk-serve-token");
    vi.spyOn(connection.api, "info").mockResolvedValue(info);
    await connection.probe();
    let answer: (value: StudioInfo) => void = () => undefined;
    const offers = new LinkKeyOffers(() => new Promise<StudioInfo>((resolve) => { answer = resolve; }));
    const page = await mount(connection, <KeyLinkPrompt offers={offers} />);
    await act(async () => { offers.offer("b".repeat(43)); });
    const checking = page.querySelector('[data-testid="link-offer-checking"]')?.textContent ?? "";
    expect(checking).toBe("Checking the link's server token…");
    await act(async () => { answer(info); });
    const ask = page.querySelector('[data-testid="link-offer"]')?.textContent ?? "";
    expect(ask).toContain("The link you opened carries a different server token.");
    expect(page.querySelector('[data-testid="link-offer-current"]')?.textContent).toBe("Server token");
    expect(/\bkey\b/i.test(ask), `no line calls the server token a key: ${ask}`).toBe(false);
  });
});
