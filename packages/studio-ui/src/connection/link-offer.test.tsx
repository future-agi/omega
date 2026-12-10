// @vitest-environment jsdom
// A link's key in a tab that already holds another key never switches it on its own (a crafted link cannot sign the tab in as
// someone else): the key leaves the address bar and is not stored, the link's key is asked about with a client of its own, and
// the page asks "Sign in as <caller> on <host>?" with both identities. Only Switch changes the key; Cancel and Escape keep it; a
// link's key the server does not accept switches nothing and says so. Names are text, never markup. Deterministic component
// interactions; not browser evidence.
import { StudioClient, StudioClientError, type StudioCaller, type StudioInfo } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { followKeyLinks, linkKeyArrived } from "./key-links.js";
import { KeyLinkPrompt } from "./KeyLinkPrompt.js";
import { LinkKeyOffers, separateProbe } from "./link-offer.js";
import { intakeToken, storeToken, TOKEN_STORAGE_KEY, type StorageLike } from "./token.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const CURRENT = "sk-ada-0001";
const LINKED = "sk-eve-0666";
const info = (caller: StudioCaller | null): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024 }, caller
}) as unknown as StudioInfo;
const memory = (): StorageLike & { items: Map<string, string> } => {
  const items = new Map<string, string>();
  return { items, getItem: (key) => items.get(key) ?? null, setItem: (key, value) => { items.set(key, value); }, removeItem: (key) => { items.delete(key); } };
};
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/** A tab signed in as Ada (stored in its slot), with the link-key question mounted as main.tsx mounts it. */
async function signedInTab(probe: (token: string) => Promise<StudioInfo>) {
  const storage = memory();
  storage.items.set(TOKEN_STORAGE_KEY, CURRENT);
  const connection = new StudioConnection(window.location.origin, CURRENT, (next) => storeToken(storage, next));
  vi.spyOn(connection.api, "info").mockResolvedValue(info({ name: "Ada Lovelace", kind: "user", id: "u-ada" }));
  await connection.probe();
  const api = connection.api;
  const offers = new LinkKeyOffers(vi.fn(probe));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}><button type="button">page</button><KeyLinkPrompt offers={offers} /></ConnectionProvider>));
  const arrive = async (token: string) => { await act(async () => { linkKeyArrived(token, connection, (key) => offers.offer(key)); }); };
  return { storage, connection, api, offers, page: host, arrive };
}

describe("a link's key in a tab already signed in", () => {
  it("at load: leaves the address bar, is neither used nor stored, and is offered", () => {
    const storage = memory();
    storage.items.set(TOKEN_STORAGE_KEY, CURRENT);
    const replaced: string[] = [];
    const intake = intakeToken({ hash: `#t=${LINKED}&/e/support`, pathname: "/", search: "" }, { replaceState: (_d: unknown, _u: string, to?: string) => { replaced.push(to!); } }, storage);
    expect(intake.token).toBe(CURRENT);
    expect(intake.fromLink).toBe(false);
    expect(intake.offered).toBe(LINKED);
    expect(replaced).toEqual(["/#/e/support"]);
    expect(storage.items.get(TOKEN_STORAGE_KEY)).toBe(CURRENT);
    // A fresh tab (no key) takes the link's key, as before; the same key again is simply this tab's key.
    const fresh = memory();
    expect(intakeToken({ hash: `#t=${LINKED}`, pathname: "/", search: "" }, { replaceState: () => undefined }, fresh)).toEqual({ token: LINKED, fromLink: true });
    expect(fresh.items.get(TOKEN_STORAGE_KEY)).toBe(LINKED);
    expect(intakeToken({ hash: `#t=${LINKED}`, pathname: "/", search: "" }, { replaceState: () => undefined }, fresh)).toEqual({ token: LINKED, fromLink: true });
  });

  it("pasted into the address bar: leaves it at once and is offered, not used; a tab with no key uses it", () => {
    const location = { hash: "#/", pathname: "/", search: "" };
    const history = { replaceState: (_d: unknown, _u: string, url?: string) => { location.hash = url!.slice(url!.indexOf("#") < 0 ? url!.length : url!.indexOf("#")); } };
    const target = new EventTarget();
    const used: string[] = [];
    const offered: string[] = [];
    let held: string | undefined = CURRENT;
    const holder = { get hasKey() { return held !== undefined; }, holdsKey: (token: string) => held === token, useKey: (token: string) => { used.push(token); held = token; } };
    followKeyLinks(target, location, history, (token) => { linkKeyArrived(token, holder, (key) => offered.push(key)); });
    location.hash = `#t=${LINKED}&/e/support`;
    target.dispatchEvent(new Event("hashchange"));
    expect(location.hash).toBe("#/e/support");
    expect(used).toEqual([]);
    expect(offered).toEqual([LINKED]);
    location.hash = `#t=${CURRENT}`;
    target.dispatchEvent(new Event("hashchange"));
    expect(offered).toEqual([LINKED]);
    held = undefined;
    location.hash = `#t=${LINKED}`;
    target.dispatchEvent(new Event("hashchange"));
    expect(used).toEqual([LINKED]);
  });

  it("asks with both identities and switches only on Switch; Cancel keeps the current key; the connection is untouched while asking", async () => {
    const tab = await signedInTab(async () => info({ name: "Eve Mallory", kind: "user", id: "u-eve" }));
    await tab.arrive(LINKED);
    const dialog = tab.page.querySelector('[data-testid="link-offer"]')!;
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    expect(dialog.querySelector("h2")!.textContent).toBe(`Sign in as Eve Mallory on ${window.location.host}?`);
    expect(tab.page.querySelector('[data-testid="link-offer-current"]')!.textContent).toBe("Ada Lovelace (user u-ada)");
    expect(tab.page.querySelector('[data-testid="link-offer-next"]')!.textContent).toBe("Eve Mallory (user u-eve)");
    expect(dialog.textContent).not.toContain(LINKED);
    // Asking used a client of its own: the page's key, client, gate and this tab's slot are as they were.
    expect(tab.connection.holdsKey(CURRENT)).toBe(true);
    expect(tab.connection.api).toBe(tab.api);
    expect(tab.connection.gate.kind).toBe("ready");
    expect(tab.storage.items.get(TOKEN_STORAGE_KEY)).toBe(CURRENT);
    // Keyboard: focus starts on Cancel (inside the dialog), and Switch is a button Tab reaches.
    expect(document.activeElement).toBe(tab.page.querySelector('[data-testid="link-offer-cancel"]'));
    expect(tab.page.querySelector('[data-testid="link-offer-switch"]')!.tagName).toBe("BUTTON");
    await act(async () => { tab.page.querySelector<HTMLButtonElement>('[data-testid="link-offer-cancel"]')!.click(); });
    expect(tab.page.querySelector('[data-testid="link-offer"]')).toBeNull();
    expect(tab.connection.holdsKey(CURRENT)).toBe(true);
    expect(tab.storage.items.get(TOKEN_STORAGE_KEY)).toBe(CURRENT);

    // Escape keeps the key too.
    await tab.arrive(LINKED);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(tab.page.querySelector('[data-testid="link-offer"]')).toBeNull();
    expect(tab.connection.holdsKey(CURRENT)).toBe(true);

    // The explicit yes switches the page's key and keeps it in this tab's slot.
    await tab.arrive(LINKED);
    vi.spyOn(tab.connection, "useKey").mockImplementation(function (this: StudioConnection, token: string) {
      storeToken(tab.storage, token);
      return Promise.resolve(tab.connection.gate);
    });
    await act(async () => { tab.page.querySelector<HTMLButtonElement>('[data-testid="link-offer-switch"]')!.click(); });
    expect(tab.connection.useKey).toHaveBeenCalledWith(LINKED);
    expect(tab.storage.items.get(TOKEN_STORAGE_KEY)).toBe(LINKED);
    expect(tab.page.querySelector('[data-testid="link-offer"]')).toBeNull();
  });

  it("tells two callers of the same display name apart by kind and id", async () => {
    const tab = await signedInTab(async () => info({ name: "Ada Lovelace", kind: "user", id: "u-ada-2" }));
    await tab.arrive(LINKED);
    const current = tab.page.querySelector('[data-testid="link-offer-current"]')!.textContent;
    const next = tab.page.querySelector('[data-testid="link-offer-next"]')!.textContent;
    expect(current).toBe("Ada Lovelace (user u-ada)");
    expect(next).toBe("Ada Lovelace (user u-ada-2)");
    expect(current).not.toBe(next);
  });

  it("shows a caller's name as text only, never as markup", async () => {
    const tab = await signedInTab(async () => info({ name: "<img src=x onerror=alert(1)>", kind: "user", id: "u-x" }));
    await tab.arrive(LINKED);
    expect(tab.page.querySelector('[data-testid="link-offer-next"]')!.textContent).toBe("<img src=x onerror=alert(1)> (user u-x)");
    expect(tab.page.querySelector("h2")!.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(tab.page.querySelector("img")).toBeNull();
  });

  for (const [what, failure] of [
    ["a 401", () => new StudioClientError(401, "unauthorized", "no valid identity")],
    ["a 403", () => new StudioClientError(403, "forbidden", "no access")],
    ["no answer", () => new TypeError("Failed to fetch")]
  ] as const) {
    it(`a link's key refused with ${what}: no switch, nothing asks to switch, and the page says the key was not accepted`, async () => {
      const tab = await signedInTab(() => Promise.reject(failure()));
      const useKey = vi.spyOn(tab.connection, "useKey");
      await tab.arrive(LINKED);
      await vi.waitFor(() => expect(tab.page.querySelector('[data-testid="link-offer-refused"]')).not.toBeNull());
      expect(tab.page.querySelector('[data-testid="link-offer-refused"]')!.textContent).toContain("The link's access key was not accepted.");
      expect(tab.page.querySelector('[data-testid="link-offer"]')).toBeNull();
      expect(tab.page.querySelector('[data-testid="link-offer-switch"]')).toBeNull();
      tab.offers.accept((token) => void tab.connection.useKey(token));
      expect(useKey).not.toHaveBeenCalled();
      expect(tab.connection.holdsKey(CURRENT)).toBe(true);
      expect(tab.connection.gate.kind).toBe("ready");
      expect(tab.storage.items.get(TOKEN_STORAGE_KEY)).toBe(CURRENT);
    });
  }

  it("asks the server about the link's key with that key, on a client apart from the page's", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("authorization") ?? "");
      return new Response(JSON.stringify(info(null)), { status: 200, headers: { "content-type": "application/json" } });
    }));
    const answer = await separateProbe("http://127.0.0.1:4191")(LINKED);
    expect(answer.server.name).toBe("omega serve");
    expect(seen).toEqual([`Bearer ${LINKED}`]);
  });
});

describe("a link's key used without asking", () => {
  const OLD = "c".repeat(43), NEXT = "d".repeat(43);
  const devInfo = (caller: StudioCaller | null): StudioInfo => ({ ...info(caller), server: { name: "omega dev", version: "0.0.1" } }) as StudioInfo;
  async function mount(connection: StudioConnection, offers: LinkKeyOffers) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<ConnectionProvider connection={connection}><KeyLinkPrompt offers={offers} /></ConnectionProvider>));
    return host;
  }
  const arrive = async (token: string, connection: StudioConnection, offers: LinkKeyOffers) => {
    await act(async () => { linkKeyArrived(token, connection, (key) => offers.offer(key), (answer) => offers.signedIn(answer)); });
  };

  it("in a tab that was signed in before, says who the link signed in as once its key is accepted, the name as text only", async () => {
    const connection = new StudioConnection(window.location.origin, OLD);
    const asked = vi.spyOn(StudioClient.prototype, "info").mockResolvedValueOnce(devInfo(null)).mockRejectedValueOnce(new StudioClientError(401, "unauthorized", "no valid identity"));
    await connection.probe();
    await connection.probe();
    expect(connection.gate.kind, "the tab's key is refused").toBe("rejected");
    expect(connection.wasReady).toBe(true);
    const offers = new LinkKeyOffers(vi.fn(() => Promise.reject(new Error("not asked"))));
    const page = await mount(connection, offers);
    asked.mockResolvedValue(devInfo({ name: "<b>x</b>", kind: "user", id: "u-x" }));
    await arrive(NEXT, connection, offers);
    await vi.waitFor(() => expect(page.querySelector('[data-testid="link-signed-in"]'), "link-signed-in").not.toBeNull());
    const notice = page.querySelector('[data-testid="link-signed-in"]')!;
    expect(connection.holdsKey(NEXT)).toBe(true);
    expect(notice.getAttribute("role")).toBe("status");
    const words = page.querySelector('[data-testid="link-signed-in-words"]')!.textContent;
    expect(words === "Signed in as <b>x</b> from a link", "link-signed-in-words names the caller").toBe(true);
    expect(page.querySelector("b")).toBeNull();
    expect(page.querySelector('[data-testid="link-offer"]')).toBeNull();
    await act(async () => { page.querySelector<HTMLButtonElement>('[data-testid="link-signed-in-close"]')!.click(); });
    expect(page.querySelector('[data-testid="link-signed-in"]')).toBeNull();

    // omega dev that names no caller: the notice says only that the link signed the tab in.
    asked.mockRejectedValueOnce(new StudioClientError(401, "unauthorized", "no valid identity"));
    await act(async () => { await connection.probe(); });
    asked.mockResolvedValue(devInfo(null));
    await arrive(OLD, connection, offers);
    await vi.waitFor(() => expect(page.querySelector('[data-testid="link-signed-in"]'), "link-signed-in").not.toBeNull());
    const plain = page.querySelector('[data-testid="link-signed-in-words"]')!.textContent;
    expect(plain === "Signed in from a link", "link-signed-in-words without a caller").toBe(true);
  });

  it("in a fresh tab (never signed in in this page load), says nothing", async () => {
    const connection = new StudioConnection(window.location.origin, undefined);
    expect(connection.wasReady).toBe(false);
    // omega dev refuses a request with no key and accepts the link's key.
    vi.spyOn(StudioClient.prototype, "info").mockImplementation(async () => {
      if (!connection.hasKey) throw new StudioClientError(401, "unauthorized", "no valid identity");
      return devInfo({ name: "Ada Lovelace", kind: "user", id: "u-ada" });
    });
    const offers = new LinkKeyOffers(vi.fn(() => Promise.reject(new Error("not asked"))));
    const page = await mount(connection, offers);
    expect(connection.wasReady).toBe(false);
    await arrive(NEXT, connection, offers);
    await act(async () => { await connection.probe(); });
    expect(connection.gate.kind).toBe("ready");
    expect(connection.holdsKey(NEXT)).toBe(true);
    expect(offers.snapshot()).toBeUndefined();
    expect(page.querySelector('[data-testid="link-signed-in"]')).toBeNull();
  });
});
