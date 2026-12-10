// omega dev's link pasted into a tab that already shows Studio (a fragment-only navigation, no page load): the key is
// taken out of the address bar before the router reads it and, in a tab holding no key, used and kept for this tab (the
// connection stores the key it uses); a fragment with no key is left to the router. A tab holding another key is asked
// first (link-offer.test.tsx).
import { describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioInfo } from "@omega/studio-protocol/client";
import { StudioConnection } from "./connection.js";
import { followKeyLinks, linkKeyArrived } from "./key-links.js";
import { storeToken, TOKEN_STORAGE_KEY, type StorageLike } from "./token.js";

// Skip loading the view tree; the entry point still installs the connection and its listeners.
vi.mock("../app/App.js", () => ({ App: () => null }));

const KEY = "A".repeat(20) + "_-" + "b".repeat(21);
const memory = (): StorageLike & { items: Map<string, string> } => {
  const items = new Map<string, string>();
  return { items, getItem: (key) => items.get(key) ?? null, setItem: (key, value) => { items.set(key, value); }, removeItem: (key) => { items.delete(key); } };
};

function tab(hash: string) {
  const location = { hash, pathname: "/", search: "" };
  const replaced: string[] = [];
  const history = {
    replaceState: (_data: unknown, _unused: string, url?: string) => {
      replaced.push(url!);
      const at = url!.indexOf("#");
      location.hash = at < 0 ? "" : url!.slice(at);
    }
  };
  return { target: new EventTarget(), location, history, replaced };
}

describe("a printed link opened in a tab already on Studio", () => {
  it("takes the key out of the address bar before the router sees it and, in a tab holding no key, uses it once and keeps it", () => {
    const page = tab("#/e/router");
    const storage = memory();
    const used: string[] = [];
    const routerSaw: string[] = [];
    // A tab holding no key, whose connection keeps the key it uses in this tab's slot (main.tsx).
    let held: string | undefined;
    const holder = { get hasKey() { return held !== undefined; }, holdsKey: (token: string) => held === token,
      useKey: (token: string) => { held = token; used.push(token); storeToken(storage, token); } };
    followKeyLinks(page.target, page.location, page.history, (token) => { linkKeyArrived(token, holder, () => { throw new Error("no offer expected"); }); });
    // The router listens after the page did (it mounts later), so it reads the address as the key handler left it.
    page.target.addEventListener("hashchange", () => routerSaw.push(page.location.hash));
    page.target.addEventListener("popstate", () => routerSaw.push(page.location.hash));
    page.location.hash = `#t=${KEY}`;
    page.target.dispatchEvent(new Event("popstate"));
    page.target.dispatchEvent(new Event("hashchange"));
    expect(used).toEqual([KEY]);
    expect(page.replaced).toEqual(["/"]);
    expect(page.location.hash).toBe("");
    expect(routerSaw.every((hash) => !hash.includes(KEY))).toBe(true);
    expect(storage.items.get(TOKEN_STORAGE_KEY)).toBe(KEY);
  });

  it("uses a fragment key once through the Studio connection and stores it for reload", async () => {
    const page = tab("#/e/router");
    const storage = memory();
    const window = Object.assign(page.target, {
      location: Object.assign(page.location, { origin: "http://127.0.0.1:4191" }),
      history: page.history,
      sessionStorage: storage
    });
    const used = vi.spyOn(StudioConnection.prototype, "useKey");
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", { getElementById: () => null });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(info("omega dev")))));
    try {
      await import("../app/main.js");
      expect(storage.getItem(TOKEN_STORAGE_KEY)).toBeNull();
      window.location.hash = `#t=${KEY}`;
      window.dispatchEvent(new Event("popstate"));
      window.dispatchEvent(new Event("hashchange"));
      expect(used.mock.calls).toEqual([[KEY]]);
      await expect(used.mock.results[0]?.value).resolves.toMatchObject({ kind: "ready" });
      expect(storage.getItem(TOKEN_STORAGE_KEY)).toBe(KEY);
    } finally {
      used.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the rest of the fragment, and leaves a fragment with no key to the router", () => {
    const page = tab("#/");
    const used: string[] = [];
    const stop = followKeyLinks(page.target, page.location, page.history, (token) => used.push(token));
    page.location.hash = "#/e/router";
    page.target.dispatchEvent(new Event("hashchange"));
    expect(used).toEqual([]);
    expect(page.replaced).toEqual([]);
    page.location.hash = `#/e/router?run=r1&t=${KEY}`;
    page.target.dispatchEvent(new Event("hashchange"));
    expect(used).toEqual([KEY]);
    expect(page.replaced).toEqual(["/#/e/router?run=r1"]);
    stop();
    page.location.hash = `#t=${KEY}`;
    page.target.dispatchEvent(new Event("hashchange"));
    expect(used).toEqual([KEY]);
  });
});

const info = (name: "omega dev" | "omega serve") => ({ protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name, version: "0.0.1" } }) as unknown as StudioInfo;
const unauthorized = () => new StudioClientError(401, "unauthorized", "no valid identity");

describe("a link opened in a tab whose key the server refused", () => {
  it("on omega dev: uses omega dev's own key shape without a question, and asks again once the tab's key is accepted", async () => {
    const OLD = "c".repeat(43), NEXT = "d".repeat(43), OTHER = "e".repeat(43);
    const connection = new StudioConnection("http://127.0.0.1:4191", OLD);
    // The tab last reached omega dev, then omega dev answered 401 for its key (omega dev restarted with a new key).
    const asked = vi.spyOn(connection.api, "info").mockResolvedValueOnce(info("omega dev")).mockRejectedValue(unauthorized());
    await connection.probe();
    await connection.probe();
    expect(asked).toHaveBeenCalledTimes(2);
    expect(connection.gate.kind).toBe("rejected");
    const offered: string[] = [];
    const used = vi.spyOn(connection, "useKey").mockImplementation(async () => connection.gate);
    expect(linkKeyArrived(NEXT, connection, (key) => offered.push(key))).toBe("used");
    expect(used).toHaveBeenCalledWith(NEXT);
    used.mockRestore();
    // Once the server accepts the tab's key, another link's key is asked about first.
    const ready = new StudioConnection("http://127.0.0.1:4191", OLD);
    const answer = vi.spyOn(ready.api, "info").mockRejectedValueOnce(unauthorized());
    await ready.probe();
    answer.mockResolvedValue(info("omega dev"));
    await ready.probe();
    expect(ready.gate.kind).toBe("ready");
    expect(linkKeyArrived(OTHER, ready, (key) => offered.push(key))).toBe("offered");
    expect(offered).toEqual([OTHER]);
  });

  it("anywhere else: a 401 (which a failing authenticate hook also answers) leaves the link's key to be asked about, not used", async () => {
    const APP_KEY = "sk-eve-0001", DEV_SHAPE = "f".repeat(43);
    const offered: string[] = [];
    // omega serve answered 401 for the tab's key: an app key link, and even one of omega dev's shape, is offered.
    const serve = new StudioConnection("http://127.0.0.1:4191", "sk-ada-0001");
    vi.spyOn(serve.api, "info").mockResolvedValueOnce(info("omega serve")).mockRejectedValue(unauthorized());
    await serve.probe();
    await serve.probe();
    expect(serve.gate.kind).toBe("rejected");
    const used = vi.spyOn(serve, "useKey").mockImplementation(async () => serve.gate);
    expect(linkKeyArrived(APP_KEY, serve, (key) => offered.push(key))).toBe("offered");
    expect(linkKeyArrived(DEV_SHAPE, serve, (key) => offered.push(key))).toBe("offered");
    // omega dev answered 401, but the link's key is not omega dev's shape: offered.
    const dev = new StudioConnection("http://127.0.0.1:4191", "c".repeat(43));
    vi.spyOn(dev.api, "info").mockResolvedValueOnce(info("omega dev")).mockRejectedValue(unauthorized());
    await dev.probe();
    await dev.probe();
    const devUsed = vi.spyOn(dev, "useKey").mockImplementation(async () => dev.gate);
    expect(linkKeyArrived(APP_KEY, dev, (key) => offered.push(key))).toBe("offered");
    // A tab refused before any server answered it ready does not know it is on omega dev: offered.
    const cold = new StudioConnection("http://127.0.0.1:4191", "c".repeat(43));
    vi.spyOn(cold.api, "info").mockRejectedValue(unauthorized());
    await cold.probe();
    const coldUsed = vi.spyOn(cold, "useKey").mockImplementation(async () => cold.gate);
    expect(linkKeyArrived(DEV_SHAPE, cold, (key) => offered.push(key))).toBe("offered");
    expect(offered).toEqual([APP_KEY, DEV_SHAPE, APP_KEY, DEV_SHAPE]);
    expect(used).not.toHaveBeenCalled();
    expect(devUsed).not.toHaveBeenCalled();
    expect(coldUsed).not.toHaveBeenCalled();
  });
});
