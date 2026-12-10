// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:4190"}
// A printed link with another key asks first in a ready tab. Stand-in fetch, no server, no vendor.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.js";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { followKeyLinks } from "./key-links.js";
import { KEY_KEPT, KEY_REFUSED, KEY_REFUSED_NEXT } from "./KeyDialogs.js";
import { ReconnectView } from "./ReconnectView.js";
import { KEY_OFFER } from "./reconnect-copy.js";
import { storeToken, TOKEN_STORAGE_KEY, type StorageLike } from "./token.js";

const BASE = "http://127.0.0.1:4190";
const KEY = "A".repeat(20) + "_-" + "b".repeat(21);
const OTHER = "Z".repeat(43);
const INFO = { protocol: "studio-protocol/1.0", supported: ["1.0"], project: { name: "Example project" } };

vi.mock("../home/HomeScreen.js", () => ({ HomeScreen: () => <main><h1>Agents</h1></main> }));

const server = { accepted: new Set<string>([KEY]), asked: [] as string[] };
let root: Root | undefined;
let host: HTMLDivElement | undefined;
beforeEach(() => {
  server.accepted = new Set([KEY]);
  server.asked = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const presented = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
    server.asked.push(presented);
    if (!server.accepted.has(presented)) {
      return new Response(JSON.stringify({ error: { code: "unauthorized", message: "no" } }), { status: 401, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify(INFO), { status: 200, headers: { "content-type": "application/json" } });
  }));
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A tab holding KEY, wired as main.tsx wires it: a link's key is offered to the connection. */
async function tab(ready = true) {
  const items = new Map<string, string>();
  const storage: StorageLike = { getItem: (key) => items.get(key) ?? null, setItem: (key, value) => { items.set(key, value); }, removeItem: (key) => { items.delete(key); } };
  storeToken(storage, KEY);
  if (!ready) server.accepted = new Set();
  const connection = new StudioConnection(BASE, KEY, (next) => storeToken(storage, next));
  const location = { hash: "#/", pathname: "/", search: "" };
  const history = { replaceState: (_data: unknown, _unused: string, url?: string) => { location.hash = url!.slice(url!.indexOf("#")); } };
  const target = new EventTarget();
  followKeyLinks(target, location, history, storage, (next) => connection.offerKey(next));
  await connection.probe();
  server.asked = [];
  const openLink = async (key: string) => {
    location.hash = `#t=${key}&/`;
    target.dispatchEvent(new Event("hashchange"));
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  return { connection, openLink, stored: () => items.get(TOKEN_STORAGE_KEY) };
}

/** The banner in a root of its own; `shown` waits for its lazily loaded dialog or alert to arrive. */
async function banner(connection: StudioConnection, shown = true): Promise<string> {
  const container = document.createElement("div");
  document.body.append(container);
  const own = createRoot(container);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  await act(async () => own.render(<ConnectionProvider connection={connection}><ReconnectView overlay /></ConnectionProvider>));
  if (shown) await vi.waitFor(() => expect(container.querySelector('[data-testid^="key-offer"]')).not.toBeNull());
  else await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  const html = container.innerHTML;
  act(() => own.unmount());
  container.remove();
  return html;
}

async function renderTab(connection: StudioConnection, page: ReactElement): Promise<void> {
  const container = document.createElement("div");
  host = container;
  document.body.append(container);
  root = createRoot(container);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  // Chromium covers native modality; jsdom only needs the open state.
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  await act(async () => root!.render(<ConnectionProvider connection={connection}>{page}</ConnectionProvider>));
}

async function mount(connection: StudioConnection): Promise<HTMLButtonElement> {
  await renderTab(connection, <div className="studio">
    <button type="button" data-testid="theme-toggle">Change theme</button>
    <button type="button" data-testid="prior">Prior control</button>
    <ReconnectView overlay />
    <button type="button" data-testid="next">Next control</button>
  </div>);
  return element<HTMLButtonElement>("prior");
}

const element = <T extends HTMLElement = HTMLElement>(id: string) => host!.querySelector<T>(`[data-testid="${id}"]`)!;
const press = (key: string, shiftKey = false) => act(() => {
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
});

describe("a link with another key opened in a ready tab asks first", () => {
  it("nothing is sent with the other key, the stored key stays the tab's own, and the banner asks", async () => {
    const { connection, openLink, stored } = await tab();
    const epoch = connection.epoch;
    await openLink(OTHER);
    expect(connection.offer).toBe(OTHER);
    expect(server.asked).not.toContain(OTHER);
    expect(stored()).toBe(KEY);
    expect([connection.gate.kind, connection.epoch]).toEqual(["ready", epoch]);
    expect(connection.pageLink("#/")).toContain(KEY);
    const html = await banner(connection);
    expect(html).toContain('data-testid="key-offer"');
    expect(html).toContain(KEY_OFFER);
    expect(html).toContain("Use the link's key");
    expect(html).toContain("Keep this tab's key");
  });

  it("opens a labelled modal on Keep, traps Tab in both directions, and restores focus on Escape", async () => {
    const { connection, openLink, stored } = await tab();
    const prior = await mount(connection);
    prior.focus();
    await act(() => openLink(OTHER));
    const dialog = element("key-offer");
    const keep = element("key-offer-keep");
    const use = element("key-offer-use");
    expect(document.activeElement).toBe(keep);
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toBe("Another key");
    expect(document.getElementById(dialog.getAttribute("aria-describedby")!)?.textContent).toBe(KEY_OFFER);
    for (const [reverse, target] of [[false, use], [false, keep], [true, use], [true, keep]] as const) {
      press("Tab", reverse);
      expect(document.activeElement).toBe(target);
    }
    press("Escape");
    expect(element("key-offer")).toBeNull();
    expect(document.activeElement).toBe(prior);
    expect(server.asked).not.toContain(OTHER);
    expect(stored()).toBe(KEY);
  });

  it("does not send dialog keystrokes to the page shortcut listener", async () => {
    const { connection, openLink } = await tab();
    await mount(connection);
    await act(() => openLink(OTHER));
    const shortcut = vi.fn();
    window.addEventListener("keydown", shortcut);
    try {
      press("?");
      expect(shortcut).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", shortcut);
    }
  });

  it("shows a visible title and uses bordered action button variants", async () => {
    const { connection, openLink } = await tab();
    await mount(connection);
    await act(() => openLink(OTHER));
    expect(element("key-offer").querySelector("h2")?.textContent).toBe("Another key");
    for (const id of ["key-offer-use", "key-offer-keep"]) {
      expect(element(id).matches('button.button[data-variant]')).toBe(true);
    }
  });

  it("focuses the refusal alert and restores the focus from before the offer on dismissal", async () => {
    const { connection, openLink, stored } = await tab();
    const prior = await mount(connection);
    prior.focus();
    await act(() => openLink(OTHER));
    await act(async () => element<HTMLButtonElement>("key-offer-use").click());
    const alert = element("key-offer-refused");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.contains(document.activeElement)).toBe(true);
    act(() => alert.querySelector("button")!.click());
    expect(element("key-offer-refused")).toBeNull();
    expect(document.activeElement).toBe(prior);
    expect(stored()).toBe(KEY);
  });

  it("focuses the alert for a second refusal even if the first was not dismissed", async () => {
    const { connection, openLink } = await tab();
    const prior = await mount(connection);
    prior.focus();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await act(() => openLink(OTHER));
      await act(async () => element<HTMLButtonElement>("key-offer-use").click());
      expect(element("key-offer-refused").contains(document.activeElement)).toBe(true);
      prior.focus();
    }
  });

  it("restores focus to a header control if the offer opened with focus on the body", async () => {
    const { connection, openLink } = await tab();
    await mount(connection);
    expect(document.activeElement).toBe(document.body);
    await act(() => openLink(OTHER));
    press("Escape");
    expect(document.activeElement).toBe(element("theme-toggle"));
  });

  it("names the buttons for whose key each one keeps", async () => {
    const { connection, openLink } = await tab();
    await mount(connection);
    await act(() => openLink(OTHER));
    expect(element("key-offer-keep").textContent).toBe("Keep this tab's key");
    expect(element("key-offer-use").textContent).toBe("Use the link's key");
  });

  it("the refusal alert gives the reason and the next step, with a bordered Dismiss that Escape also presses", async () => {
    const { connection, openLink, stored } = await tab();
    const prior = await mount(connection);
    prior.focus();
    await act(() => openLink(OTHER));
    await act(async () => element<HTMLButtonElement>("key-offer-use").click());
    const alert = element("key-offer-refused");
    expect(alert.textContent).toContain("The link's key was refused, so Studio kept this tab's key.");
    expect(alert.textContent).toContain(KEY_REFUSED_NEXT);
    expect(KEY_REFUSED_NEXT).toContain("open the newest link omega dev printed");
    const dismiss = alert.querySelector("button")!;
    expect(dismiss.matches('button.button[data-variant="secondary"]')).toBe(true);
    expect(dismiss.textContent).toBe("Dismiss");
    const shortcut = vi.fn();
    window.addEventListener("keydown", shortcut);
    try {
      press("Escape");
    } finally {
      window.removeEventListener("keydown", shortcut);
    }
    expect(shortcut).not.toHaveBeenCalled();
    expect(element("key-offer-refused")).toBeNull();
    expect(document.activeElement).toBe(prior);
    expect(stored()).toBe(KEY);
  });

  it("keeping this tab's key says so in a polite status, which a later offer clears", async () => {
    const { connection, openLink } = await tab();
    await mount(connection);
    await act(() => openLink(OTHER));
    act(() => element<HTMLButtonElement>("key-offer-keep").click());
    const status = element("key-offer-kept");
    expect(status.getAttribute("role")).toBe("status");
    // The region was inert behind the modal: its words arrive in a later update, once the modal has closed.
    expect(status.textContent).toBe("");
    await vi.waitFor(() => expect(status.textContent).toBe(KEY_KEPT));
    expect(KEY_KEPT).toBe("Still using this tab's key.");
    await act(() => openLink(OTHER));
    expect(element("key-offer-kept").textContent).toBe("");
    press("Escape");
    await vi.waitFor(() => expect(element("key-offer-kept").textContent).toBe(KEY_KEPT));
  });

  it("a refusal notice left open does not erase the status of a later Keep", async () => {
    const { connection, openLink } = await tab();
    const prior = await mount(connection);
    prior.focus();
    await act(() => openLink(OTHER));
    await act(async () => element<HTMLButtonElement>("key-offer-use").click());
    expect(element("key-offer-refused")).not.toBeNull();
    await act(() => openLink(OTHER));
    act(() => element<HTMLButtonElement>("key-offer-keep").click());
    await vi.waitFor(() => expect(element("key-offer-kept").textContent).toBe(KEY_KEPT));
  });

  it("keeps the refusal notice open when focus moves past Dismiss", async () => {
    const { connection, openLink } = await tab();
    const prior = await mount(connection);
    prior.focus();
    await act(() => openLink(OTHER));
    await act(async () => element<HTMLButtonElement>("key-offer-use").click());
    const alert = element("key-offer-refused");
    const dismiss = alert.querySelector("button")!;
    act(() => dismiss.focus());
    expect(document.activeElement).toBe(dismiss);
    act(() => element("next").focus());
    expect(document.activeElement).toBe(element("next"));
    expect(element("key-offer-refused")).toBe(alert);
  });

  it("leaves focus where it is when the notice closes after focus moved on and that control went", async () => {
    const { connection, openLink } = await tab();
    const prior = await mount(connection);
    prior.focus();
    await act(() => openLink(OTHER));
    await act(async () => element<HTMLButtonElement>("key-offer-use").click());
    expect(document.activeElement).toBe(element("key-offer-refused"));
    act(() => element("next").focus());
    act(() => element("next").remove());
    expect(document.activeElement).toBe(document.body);
    act(() => connection.dismissOfferRefusal());
    expect(element("key-offer-refused")).toBeNull();
    expect(document.activeElement).not.toBe(prior);
  });

  it("gives the refusal a banner row between the header and the ready view", async () => {
    const { connection, openLink } = await tab();
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    await renderTab(connection, <App />);
    const studio = element("studio");
    expect(studio.dataset.gate).toBe("ready");
    expect(studio.dataset.banner).toBe("false");
    await act(() => openLink(OTHER));
    await act(async () => element<HTMLButtonElement>("key-offer-use").click());
    const alert = element("key-offer-refused");
    expect(alert.parentElement).toBe(studio);
    expect(alert.previousElementSibling).toBe(element("header"));
    expect(studio.querySelector(":scope > .key-refused ~ .view")).not.toBeNull();
    expect(studio.dataset.gate).toBe("ready");
    expect(studio.dataset.banner).toBe("true");
    act(() => alert.querySelector("button")!.click());
    expect(element("key-offer-refused")).toBeNull();
    expect(studio.dataset.banner).toBe("false");
  });

  it("a mouse click on Keep gives focus back without a keyboard focus ring", async () => {
    const { connection, openLink } = await tab();
    const prior = await mount(connection);
    prior.focus();
    await act(() => openLink(OTHER));
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    act(() => { element<HTMLButtonElement>("key-offer-keep").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); });
    expect(document.activeElement).toBe(prior);
    expect(focus.mock.contexts.at(-1)).toBe(prior);
    expect(focus.mock.calls.at(-1)).toEqual([{ focusVisible: false }]);

    // A click inside the dialog that does not close it leaves Escape on the keyboard path.
    focus.mockClear();
    await act(() => openLink(OTHER));
    act(() => { element("key-offer").querySelector("p")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); });
    press("Escape");
    expect(document.activeElement).toBe(prior);
    expect(focus.mock.calls.some((call) => call.length > 0)).toBe(false);
  });

  it("keeping this key changes nothing: the banner goes and the tab stays ready on its own key", async () => {
    const { connection, openLink, stored } = await tab();
    await openLink(OTHER);
    connection.declineOffer();
    expect(connection.offer).toBeUndefined();
    expect(await banner(connection, false)).not.toContain("key-offer");
    expect(server.asked).not.toContain(OTHER);
    expect([connection.gate.kind, stored()]).toEqual(["ready", KEY]);
  });

  it("using the new key asks the server about it: an accepted key takes over, a refused one gives the connection back", async () => {
    const accepted = await tab();
    server.accepted.add(OTHER);
    await accepted.openLink(OTHER);
    expect((await accepted.connection.acceptOffer())?.kind).toBe("ready");
    expect([accepted.connection.offer, accepted.stored(), server.asked.at(-1)]).toEqual([undefined, OTHER, OTHER]);

    server.accepted = new Set([KEY]);
    const refused = await tab();
    await refused.openLink(OTHER);
    expect((await refused.connection.acceptOffer())?.kind).toBe("ready");
    expect([refused.stored(), server.asked.at(-1)]).toEqual([KEY, KEY]);
  });

  it("a refused offer tells the person the tab kept its key, and a later accepted key clears the notice", async () => {
    const { connection, openLink, stored } = await tab();
    await openLink(OTHER);
    expect(await banner(connection, false)).not.toContain('data-testid="key-offer-refused"');
    await connection.acceptOffer();

    const html = await banner(connection);
    expect(html).toContain('data-testid="key-offer-refused"');
    expect(html).toContain('role="alert"');
    expect(html).toContain(KEY_REFUSED);
    expect(html).toContain(KEY_REFUSED_NEXT);
    expect(html).toContain(">Dismiss</button>");
    expect(stored()).toBe(KEY);

    await openLink(KEY);
    expect(await banner(connection)).toContain('data-testid="key-offer-refused"');
    connection.dismissOfferRefusal();
    expect(await banner(connection, false)).not.toContain('data-testid="key-offer-refused"');

    await openLink(OTHER);
    await connection.acceptOffer();
    server.accepted.add(OTHER);
    await openLink(OTHER);
    expect(await banner(connection)).toContain('data-testid="key-offer-refused"');
    await connection.acceptOffer();
    expect(stored()).toBe(OTHER);
    expect(await banner(connection, false)).not.toContain('data-testid="key-offer-refused"');
  });

  it("the tab's own key, or a key while the page is not ready, is used at once with no banner", async () => {
    const same = await tab();
    await same.openLink(KEY);
    expect(same.connection.offer).toBeUndefined();
    expect(server.asked.at(-1)).toBe(KEY);

    const refused = await tab(false);
    expect(refused.connection.gate.kind).toBe("rejected");
    server.accepted = new Set([OTHER]);
    await refused.openLink(OTHER);
    expect(refused.connection.offer).toBeUndefined();
    expect(server.asked.at(-1)).toBe(OTHER);
    expect(refused.stored()).toBe(OTHER);
  });

  it("an offer goes once a key is used another way: the banner does not name the key in use as another", async () => {
    const { connection, openLink } = await tab();
    await openLink(OTHER);
    expect(connection.offer).toBe(OTHER);
    // omega dev restarted with the offered key: the tab's own key is refused, and the link is opened again.
    server.accepted = new Set([OTHER]);
    await connection.probe();
    expect(connection.gate.kind).toBe("rejected");
    await openLink(OTHER);
    expect(connection.gate.kind).toBe("ready");
    expect(connection.offer).toBeUndefined();
    expect(await banner(connection, false)).not.toContain("key-offer");
  });
});
