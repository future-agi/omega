// Key custody: the key that holds a ready connection keeps it. The same key arriving again (the printed link opened in
// the tab, the host handing it over again, omega dev answering again after a stop) changes nothing the person sees: no
// card, the same epoch, the same stored key and stream group. A different key is asked about first: one the server
// refuses does not take over, so the page stays ready on its own key, client, stored key and stream group; one the
// server accepts (omega dev started with a new key) takes over. A pasted key at the card (no ready connection) is
// used at once: connection.test.ts covers that. Stand-in fetch, no server, no vendor.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REPORT_DELAY_MS, StudioConnection } from "./connection.js";
import { startEmbedChild, type EmbedChild, type EmbedWindow } from "./embed.js";
import type { GateKind, GateState } from "./gate.js";
import { followKeyLinks } from "./key-links.js";
import { storeToken, TOKEN_STORAGE_KEY, type StorageLike } from "./token.js";

const BASE = "http://127.0.0.1:4190";
const KEY = "A".repeat(20) + "_-" + "b".repeat(21);
const OTHER = "Z".repeat(43);
const THIRD = "Q".repeat(43);
const INFO = { protocol: "studio-protocol/1.0", supported: ["1.0"] };

const memory = (): StorageLike & { items: Map<string, string> } => {
  const items = new Map<string, string>();
  return { items, getItem: (key) => items.get(key) ?? null, setItem: (key, value) => { items.set(key, value); }, removeItem: (key) => { items.delete(key); } };
};

/** The server: answers info for the keys it accepts, 401 for any other, nothing at all while stopped. */
const server = { accepted: new Set<string>([KEY]), answering: true, asked: [] as string[], hold: undefined as Promise<void> | undefined };
beforeEach(() => {
  server.accepted = new Set([KEY]);
  server.answering = true;
  server.asked = [];
  server.hold = undefined;
  vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const presented = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
    server.asked.push(presented);
    if (server.hold !== undefined) await server.hold;
    if (!server.answering) throw new TypeError("Failed to fetch");
    if (!server.accepted.has(presented)) {
      return new Response(JSON.stringify({ error: { code: "unauthorized", message: "no" } }), { status: 401, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify(INFO), { status: 200, headers: { "content-type": "application/json" } });
  }));
});
let child: EmbedChild | undefined;
afterEach(() => { child?.stop(); child = undefined; vi.unstubAllGlobals(); });

/** A standalone tab holding KEY, ready, the way main.tsx wires it: the tab's slot, the connection, the link follower. */
async function readyTab() {
  const storage = memory();
  storeToken(storage, KEY);
  const connection = new StudioConnection(BASE, KEY, (next) => storeToken(storage, next));
  const seen: GateKind[] = [];
  connection.subscribe((gate) => seen.push(gate.kind));
  const location = { hash: "#/e/router", pathname: "/", search: "" };
  const history = {
    replaceState: (_data: unknown, _unused: string, url?: string) => {
      const at = url!.indexOf("#");
      location.hash = at < 0 ? "" : url!.slice(at);
    }
  };
  const target = new EventTarget();
  let pending: Promise<GateState> | undefined;
  followKeyLinks(target, location, history, storage, (next) => { pending = connection.useKey(next); });
  expect((await connection.probe()).kind).toBe("ready");
  seen.length = 0;
  server.asked = [];
  /** The printed link pasted into this tab's address bar: a fragment-only navigation. */
  const openLink = async (key: string): Promise<GateState> => {
    location.hash = `#t=${key}&/e/router`;
    target.dispatchEvent(new Event("hashchange"));
    expect(pending, "the link's key was handed to the connection").toBeDefined();
    const answer = await pending!;
    pending = undefined;
    return answer;
  };
  return { storage, connection, seen, location, openLink };
}

/** The same page framed by a host on APP: the host's key goes to the connection, as main.tsx does. */
async function framedPage() {
  const APP = "https://app.futureagi.com";
  const listeners = new Set<(event: MessageEvent) => void>();
  const parent = { postMessage: () => undefined };
  const win: EmbedWindow = {
    parent, location: { search: "?embed=1" },
    document: { querySelector: () => ({ getAttribute: () => APP }) },
    addEventListener: (_type, listener) => { listeners.add(listener); },
    removeEventListener: (_type, listener) => { listeners.delete(listener); },
    setInterval: () => 1, clearInterval: () => undefined
  };
  const connection = new StudioConnection(BASE, undefined);
  let pending: Promise<GateState> | undefined;
  child = startEmbedChild(win, [APP], { onKey: (key) => { pending = connection.useKey(key); }, onNavigate: () => undefined, onTheme: () => undefined });
  const handKey = async (key: string): Promise<GateState> => {
    for (const listener of [...listeners]) listener({ data: { type: "embed.key", token: key }, origin: APP, source: parent } as unknown as MessageEvent);
    const answer = await pending!;
    pending = undefined;
    return answer;
  };
  expect((await handKey(KEY)).kind).toBe("ready");
  const seen: GateKind[] = [];
  connection.subscribe((gate) => seen.push(gate.kind));
  server.asked = [];
  return { connection, seen, handKey };
}

describe("the same key reconnects silently", () => {
  it("the printed link with the tab's own key, opened in a ready tab: no card, the same epoch, stored key and stream group", async () => {
    const tab = await readyTab();
    const epoch = tab.connection.epoch;
    const group = tab.connection.streamGroup("/studio/v1/changes");
    expect((await tab.openLink(KEY)).kind).toBe("ready");
    expect(tab.seen).toEqual(["ready"]);
    expect(tab.connection.epoch).toBe(epoch);
    expect(tab.connection.streamGroup("/studio/v1/changes")).toBe(group);
    expect(tab.storage.items.get(TOKEN_STORAGE_KEY)).toBe(KEY);
    expect(tab.location.hash).toBe("#/e/router");
    expect(server.asked).toEqual([KEY]);
  });

  it("the host handing the same key again: no card, the same epoch", async () => {
    const page = await framedPage();
    const epoch = page.connection.epoch;
    expect((await page.handKey(KEY)).kind).toBe("ready");
    expect(page.seen).toEqual(["ready"]);
    expect(page.connection.epoch).toBe(epoch);
  });

  it("omega dev answering again on the same key after a stop: ready by itself under a new epoch, with no key card at any point", async () => {
    const tab = await readyTab();
    const epoch = tab.connection.epoch;
    server.answering = false;
    tab.connection.report(new TypeError("Failed to fetch"));
    await new Promise((resolve) => setTimeout(resolve, REPORT_DELAY_MS + 50));
    expect(tab.connection.gate.kind).toBe("unreachable");
    server.answering = true;
    // The stopped banner's 2 s question (ReconnectView), with the key the tab already holds.
    expect((await tab.connection.probe()).kind).toBe("ready");
    expect(tab.seen).toEqual(["unreachable", "ready"]);
    expect(tab.connection.epoch).toBe(epoch + 1);
    expect(server.asked.every((presented) => presented === KEY)).toBe(true);
    expect(tab.storage.items.get(TOKEN_STORAGE_KEY)).toBe(KEY);
  });

  it("two tabs with the same key on the same server share one stream group; a tab with another key is its own", () => {
    const path = "/studio/v1/changes";
    expect(new StudioConnection(BASE, KEY).streamGroup(path)).toBe(new StudioConnection(BASE, KEY).streamGroup(path));
    expect(new StudioConnection(BASE, OTHER).streamGroup(path)).not.toBe(new StudioConnection(BASE, KEY).streamGroup(path));
  });
});

describe("a different key does not take over a ready connection", () => {
  it("a printed link with a key the server refuses: asked about first, then the tab stays ready on its own key, client, stored key and stream group", async () => {
    const tab = await readyTab();
    const epoch = tab.connection.epoch;
    const api = tab.connection.api;
    const group = tab.connection.streamGroup("/studio/v1/changes");
    expect((await tab.openLink(OTHER)).kind).toBe("ready");
    // The server was asked about the other key; the refusal did not reach the page as a key card.
    expect(server.asked[0]).toBe(OTHER);
    expect(tab.seen).not.toContain("rejected");
    expect(tab.connection.gate.kind).toBe("ready");
    expect(tab.connection.epoch).toBe(epoch);
    expect(tab.connection.api).toBe(api);
    expect(tab.connection.streamGroup("/studio/v1/changes")).toBe(group);
    expect(tab.connection.pageLink("#/e/router")).toBe(`${BASE}/#t=${KEY}&/e/router`);
    // A reload in this tab reads the key that works, and the address bar holds neither key.
    expect(tab.storage.items.get(TOKEN_STORAGE_KEY)).toBe(KEY);
    expect(tab.location.hash).toBe("#/e/router");
    // The next request carries the tab's own key.
    server.asked = [];
    await tab.connection.call((client) => client.info());
    expect(server.asked).toEqual([KEY]);
  });

  it("a key the host hands over that the server refuses: the framed page stays ready on the key it holds", async () => {
    const page = await framedPage();
    const api = page.connection.api;
    expect((await page.handKey(OTHER)).kind).toBe("ready");
    expect(page.seen).not.toContain("rejected");
    expect(page.connection.api).toBe(api);
    server.asked = [];
    await page.connection.call((client) => client.info());
    expect(server.asked).toEqual([KEY]);
  });

  it("a second refused key while the first is asked about: the tab keeps the key that held the connection, not the first one", async () => {
    const tab = await readyTab();
    let release!: () => void;
    server.hold = new Promise<void>((resolve) => { release = resolve; });
    const first = tab.connection.useKey(OTHER);
    const second = tab.connection.useKey(THIRD);
    release();
    server.hold = undefined;
    await first;
    expect((await second).kind).toBe("ready");
    expect(tab.seen).not.toContain("rejected");
    expect(tab.storage.items.get(TOKEN_STORAGE_KEY)).toBe(KEY);
    server.asked = [];
    await tab.connection.call((client) => client.info());
    expect(server.asked).toEqual([KEY]);
  });

  it("a different key the server accepts (omega dev started with a new key) takes over, and the tab keeps it", async () => {
    const tab = await readyTab();
    const group = tab.connection.streamGroup("/studio/v1/changes");
    server.accepted = new Set([OTHER]);
    expect((await tab.openLink(OTHER)).kind).toBe("ready");
    expect(tab.seen).not.toContain("rejected");
    expect(tab.storage.items.get(TOKEN_STORAGE_KEY)).toBe(OTHER);
    expect(tab.connection.streamGroup("/studio/v1/changes")).not.toBe(group);
    server.asked = [];
    await tab.connection.call((client) => client.info());
    expect(server.asked).toEqual([OTHER]);
  });

  it("a tab whose own key the server refuses takes a pasted or linked key at once (the card's way in)", async () => {
    const tab = await readyTab();
    server.accepted = new Set([OTHER]);
    expect((await tab.connection.probe()).kind).toBe("rejected");
    expect((await tab.openLink(OTHER)).kind).toBe("ready");
    expect(tab.storage.items.get(TOKEN_STORAGE_KEY)).toBe(OTHER);
  });
});
