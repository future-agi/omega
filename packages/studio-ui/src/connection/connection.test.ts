// Key intake and the connection gate, without a browser: the key leaves the address bar and is kept for this
// tab only; a gate follows only from a real answer (401, nothing answering, or an unknown protocol).
import { describe, expect, it, vi } from "vitest";
import { isStudioToken, StudioClientError, StudioStreamRefused, type StudioInfo } from "@omega/studio-protocol/client";
import { REPORT_DELAY_MS, StudioConnection } from "./connection.js";
import { gateForFailure, gateForInfo } from "./gate.js";
import { intakeToken, TOKEN_STORAGE_KEY, tokenFromPaste, type StorageLike } from "./token.js";

const KEY = "A".repeat(20) + "_-" + "b".repeat(21);
const memory = (): StorageLike & { items: Map<string, string> } => {
  const items = new Map<string, string>();
  return { items, getItem: (key) => items.get(key) ?? null, setItem: (key, value) => { items.set(key, value); }, removeItem: (key) => { items.delete(key); } };
};

describe("the page key", () => {
  it("is taken out of the address bar, keeping the rest of the fragment, and kept for this tab", () => {
    const replaced: string[] = [];
    const storage = memory();
    const history = { replaceState: (_data: unknown, _unused: string, url?: string) => { replaced.push(url!); } };
    const intake = intakeToken({ hash: `#/e/router?run=r1&t=${KEY}`, pathname: "/", search: "" }, history, storage);
    expect(intake).toEqual({ token: KEY, fromLink: true });
    expect(replaced).toEqual(["/#/e/router?run=r1"]);
    expect(storage.items.get(TOKEN_STORAGE_KEY)).toBe(KEY);
    // A reload in the same tab: no key in the link, the tab's key is used, the address bar is untouched.
    const again = intakeToken({ hash: "#/", pathname: "/", search: "" }, { replaceState: () => { throw new Error("no rewrite expected"); } }, storage);
    expect(again).toEqual({ token: KEY, fromLink: false });
  });

  it("works with storage refused, and accepts a pasted link or bare key only", () => {
    const refusing: StorageLike = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => undefined };
    expect(intakeToken({ hash: `#t=${KEY}`, pathname: "/", search: "" }, { replaceState: () => undefined }, refusing).token).toBe(KEY);
    expect(intakeToken({ hash: "", pathname: "/", search: "" }, { replaceState: () => undefined }, refusing).token).toBeUndefined();
    expect(tokenFromPaste(` http://127.0.0.1:4190/#t=${KEY} `)).toBe(KEY);
    expect(tokenFromPaste(KEY)).toBe(KEY);
    expect(tokenFromPaste("http://127.0.0.1:4190/")).toBeUndefined();
    expect(tokenFromPaste("#t=short")).toBeUndefined();
  });

  it("takes a project's access key (not omega dev's shape) from a link, this tab's storage on a reload, and a pasted link", () => {
    const APP_KEY = "sk-ada-0001";
    const storage = memory();
    const replaced: string[] = [];
    expect(intakeToken({ hash: `#t=${APP_KEY}&/e/support`, pathname: "/", search: "" }, { replaceState: (_d: unknown, _u: string, to?: string) => { replaced.push(to!); } }, storage))
      .toEqual({ token: APP_KEY, fromLink: true });
    expect(replaced).toEqual(["/#/e/support"]);
    expect(storage.items.get(TOKEN_STORAGE_KEY)).toBe(APP_KEY);
    expect(intakeToken({ hash: "", pathname: "/", search: "" }, { replaceState: () => undefined }, storage)).toEqual({ token: APP_KEY, fromLink: false });
    expect(tokenFromPaste(` http://127.0.0.1:4190/#t=${APP_KEY} `)).toBe(APP_KEY);
    expect(tokenFromPaste(APP_KEY)).toBe(APP_KEY);
    // A base64 key keeps its padding; omega dev's card narrows the shape to its own key.
    expect(tokenFromPaste("#t=abc+/def==")).toBe("abc+/def==");
    expect(tokenFromPaste(APP_KEY, isStudioToken)).toBeUndefined();
    expect(tokenFromPaste(`http://127.0.0.1:4190/#t=${KEY}`, isStudioToken)).toBe(KEY);
    // Whitespace, a fragment separator, a control character or an oversize value is not a key, and a malformed t= part still leaves the address bar.
    for (const junk of ["sk-ada 0001", "sk-ada\u00010001", "x".repeat(2049), "sk-ada-0001\u202e"]) {
      const kept = memory();
      kept.items.set(TOKEN_STORAGE_KEY, junk);
      expect(intakeToken({ hash: "", pathname: "/", search: "" }, { replaceState: () => undefined }, kept).token).toBeUndefined();
      expect(tokenFromPaste(junk)).toBeUndefined();
    }
    const cleaned: string[] = [];
    expect(intakeToken({ hash: "#t=a%20b&/e/support", pathname: "/", search: "" }, { replaceState: (_d: unknown, _u: string, to?: string) => { cleaned.push(to!); } }, memory()).token).toBeUndefined();
    expect(cleaned).toEqual(["/#/e/support"]);
  });
});

describe("a typed key (the key field, not a link)", () => {
  it("takes any printable key in the length bounds and leaves the server to decide, while a link's key keeps the link shape", () => {
    // Printable characters outside a bearer token's set: a typed key keeps them, and this tab keeps it for a reload.
    for (const typed of ["sk!ada$0001", "key:with@sign", "p%40ss[word]", "a=b&c#d,e;f", "x".repeat(2048)]) {
      expect(tokenFromPaste(` ${typed} `)).toBe(typed);
      const kept = memory();
      kept.items.set(TOKEN_STORAGE_KEY, typed);
      expect(intakeToken({ hash: "", pathname: "/", search: "" }, { replaceState: () => undefined }, kept).token).toBe(typed);
    }
    // The length bounds stay, and whitespace or a control character is still no key.
    for (const junk of ["sk!ada7", "x".repeat(2049), "sk!ada 0001", "sk!ada\t0001", "sk!ada\u00010001", "sk!ada\u007f0001", "sk!ada-0001\u202e"]) {
      expect(tokenFromPaste(junk)).toBeUndefined();
    }
    // A link still gives up only a key of the link shape: a #t= part with other characters is no key, pasted or opened.
    expect(tokenFromPaste("http://127.0.0.1:4190/#t=sk!ada$0001")).toBeUndefined();
    expect(tokenFromPaste("#t=sk!ada$0001")).toBeUndefined();
    expect(intakeToken({ hash: "#t=sk!ada$0001&/e/support", pathname: "/", search: "" }, { replaceState: () => undefined }, memory()).token).toBeUndefined();
    // omega dev's card narrows a typed key to its own shape.
    expect(tokenFromPaste("sk!ada$0001", isStudioToken)).toBeUndefined();
  });
});

describe("a copied link (Copy link to this turn, STUDIO-10X §5.1)", () => {
  it("carries omega dev's key the way omega dev prints it, and opening it puts back the same view with the key out of the address bar", async () => {
    const connection = new StudioConnection("http://127.0.0.1:4191", KEY);
    // Only omega dev's own key goes in a copied link, once omega dev answered (copy-link-keys.test.ts has the other keys).
    vi.spyOn(connection.api, "info").mockResolvedValue({ protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "0.0.1" } } as unknown as StudioInfo);
    await connection.probe();
    const link = connection.pageLink("#/t/thread_1?run=run_2");
    expect(link).toBe(`http://127.0.0.1:4191/#t=${KEY}&/t/thread_1?run=run_2`);
    const replaced: string[] = [];
    const url = new URL(link);
    const intake = intakeToken({ hash: url.hash, pathname: url.pathname, search: url.search }, { replaceState: (_d: unknown, _u: string, to?: string) => { replaced.push(to!); } }, memory());
    expect(intake).toEqual({ token: KEY, fromLink: true });
    expect(replaced).toEqual(["/#/t/thread_1?run=run_2"]);
    // A route whose query has several values keeps them all.
    expect(connection.pageLink("#/e/router?run=r1&step=2")).toBe(`http://127.0.0.1:4191/#t=${KEY}&/e/router?run=r1&step=2`);
    // No key (a framed page): the plain link.
    expect(new StudioConnection("http://127.0.0.1:4191", undefined).pageLink("#/e/support")).toBe("http://127.0.0.1:4191/#/e/support");
  });
});

describe("the connection gate", () => {
  const info = (supported: string[]) => ({ protocol: "studio-protocol/1.0", supported }) as unknown as StudioInfo;

  it("is ready only for a server that speaks this page's protocol", () => {
    expect(gateForInfo(info(["1.0"])).kind).toBe("ready");
    expect(gateForInfo(info(["2.0"]))).toEqual({ kind: "skew", serverVersions: ["2.0"] });
  });

  it("names a refused key, a missing key and a server that did not answer, and nothing else", () => {
    expect(gateForFailure(new StudioClientError(401, "unauthorized", "no"), true)).toEqual({ kind: "rejected" });
    expect(gateForFailure(new StudioClientError(401, "unauthorized", "no"), false)).toEqual({ kind: "no-token" });
    expect(gateForFailure(new StudioStreamRefused(401, ""), true)).toEqual({ kind: "rejected" });
    expect(gateForFailure(new TypeError("Failed to fetch"), true)).toEqual({ kind: "unreachable" });
    expect(gateForFailure(new StudioClientError(409, "run_not_cancellable", "ended"), true)).toBeUndefined();
    expect(gateForFailure(new StudioStreamRefused(404, ""), true)).toBeUndefined();
  });
});

describe("a page being left", () => {
  it("does not ask the server again for a request a reload or a close cut short; shown again, it does, a moment later", async () => {
    const asked: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => { asked.push(String(input)); throw new TypeError("Load failed"); }) as typeof fetch;
    try {
      const connection = new StudioConnection("http://127.0.0.1:4190", KEY);
      connection.setLeaving(true);
      connection.report(new TypeError("Load failed"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(asked).toEqual([]);
      connection.setLeaving(false);
      connection.report(new TypeError("Load failed"));
      // A report waits a moment first: the page may be on its way out (a reload cuts streams before pagehide).
      connection.report(new TypeError("Load failed"));
      connection.setLeaving(true);
      await new Promise((resolve) => setTimeout(resolve, REPORT_DELAY_MS + 50));
      expect(asked).toEqual([]);
      connection.setLeaving(false);
      connection.report(new TypeError("Load failed"));
      await new Promise((resolve) => setTimeout(resolve, REPORT_DELAY_MS + 50));
      expect(asked).toEqual(["http://127.0.0.1:4190/studio/v1/info"]);
      expect(connection.gate.kind).toBe("unreachable");
    } finally { globalThis.fetch = original; }
  });
});

describe("the network going and coming back", () => {
  it("makes a page that could not reach omega dev ask again at once; any other gate waits for a real answer", async () => {
    const asked: string[] = [];
    let answering = false;
    const info = { protocol: "studio-protocol/1.0", supported: ["1.0"] };
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      asked.push(String(input));
      if (!answering) throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify(info), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const connection = new StudioConnection("http://127.0.0.1:4190", KEY);
      // Ready: the network coming back asks nothing.
      answering = true;
      await connection.probe();
      expect(connection.gate.kind).toBe("ready");
      const epoch = connection.epoch;
      connection.networkBack();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(asked).toHaveLength(1);
      // Unreachable: asked again at once, without Retry; the server answers, so the page is ready under a new epoch.
      answering = false;
      await connection.probe();
      expect(connection.gate.kind).toBe("unreachable");
      answering = true;
      connection.networkBack();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(asked).toHaveLength(3);
      expect(connection.gate.kind).toBe("ready");
      expect(connection.epoch).toBe(epoch + 1);
      // A page being left asks nothing.
      answering = false;
      await connection.probe();
      connection.setLeaving(true);
      connection.networkBack();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(asked).toHaveLength(4);
    } finally { globalThis.fetch = original; }
  });

  it("makes a ready page ask at once when the network goes: one still answering stays ready, one not goes to the gate", async () => {
    const asked: string[] = [];
    let answering = true;
    const info = { protocol: "studio-protocol/1.0", supported: ["1.0"] };
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      asked.push(String(input));
      if (!answering) throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify(info), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const connection = new StudioConnection("http://127.0.0.1:4190", KEY);
      await connection.probe();
      const epoch = connection.epoch;
      // omega dev on this machine usually still answers: asked once, still ready, under the same epoch (nothing re-read).
      connection.networkGone();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect([asked.length, connection.gate.kind, connection.epoch]).toEqual([2, "ready", epoch]);
      // Nothing answers: the gate at once, without waiting for a request of the page's own to fail.
      answering = false;
      connection.networkGone();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect([asked.length, connection.gate.kind]).toEqual([3, "unreachable"]);
      // Already at a gate, or being left: nothing is asked.
      connection.networkGone();
      connection.setLeaving(true);
      connection.networkGone();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(asked).toHaveLength(3);
    } finally { globalThis.fetch = original; }
  });
});

describe("a new key while the old one is still being asked about", () => {
  it("is asked about at once, and the old key's late refusal does not undo it", async () => {
    const info = { protocol: "studio-protocol/1.0", supported: ["1.0"] };
    const OLD = "Z".repeat(43);
    let refuseOld: () => void = () => undefined;
    const original = globalThis.fetch;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      if (auth.includes(OLD)) {
        await new Promise<void>((resolve) => { refuseOld = resolve; });
        return new Response(JSON.stringify({ error: { code: "unauthorized", message: "old key" } }), { status: 401, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify(info), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const connection = new StudioConnection("http://127.0.0.1:4190", OLD);
      const old = connection.probe();
      // The printed link arrives while the 2 s poll's question (old key) is on its way.
      const fresh = await connection.useKey(KEY);
      expect(fresh.kind).toBe("ready");
      refuseOld();
      await old;
      expect(connection.gate.kind).toBe("ready");
      // Nothing is left in flight: the next question is a new one.
      expect((await connection.probe()).kind).toBe("ready");
    } finally { globalThis.fetch = original; }
  });
});


// T3: use the real connection and transport boundary, not an admission connection double.
describe("connection identity subscriptions", () => {
  it("notifies once synchronously after replacement and before probing, and respects unsubscribe", async () => {
    const events: string[] = [];
    const original = globalThis.fetch;
    let release!: (response: Response) => void;
    const pendingResponse = new Promise<Response>((resolve) => { release = resolve; });
    let probes = 0, notifications = 0, removedNotifications = 0;
    const response = () => new Response(JSON.stringify({ protocol: "studio-protocol/1.0", supported: ["1.0"] }),
      { status: 200, headers: { "content-type": "application/json" } });
    globalThis.fetch = (async () => {
      events.push("probe");
      probes += 1;
      return probes === 1 ? pendingResponse : response();
    }) as typeof fetch;
    const connection = new StudioConnection("http://127.0.0.1:4190", KEY);
    const initialApi = connection.api;
    let observedApi: StudioConnection["api"] | undefined;
    const stopRemoved = connection.subscribeIdentity(() => { removedNotifications += 1; });
    stopRemoved();
    const stop = connection.subscribeIdentity(() => {
      notifications += 1;
      observedApi = connection.api;
      events.push("identity");
    });
    try {
      const probing = connection.useKey(KEY);
      // This assertion is before any await: notification cannot wait for a probe answer.
      expect(notifications).toBe(1);
      expect(observedApi).toBe(connection.api);
      expect(observedApi).not.toBe(initialApi);
      expect(connection.gate.kind).toBe("checking");
      await Promise.resolve();
      expect(events).toEqual(["identity", "probe"]);
      expect(removedNotifications).toBe(0);
      release(response());
      expect((await probing).kind).toBe("ready");
      expect(notifications).toBe(1);
      stop();
      stop(); // Cleanup is idempotent.
      expect((await connection.useKey(KEY)).kind).toBe("ready");
      expect(probes).toBe(2);
      expect(notifications).toBe(1);
      expect(removedNotifications).toBe(0);
      expect(events).toEqual(["identity", "probe", "probe"]);
    } finally {
      stop();
      release(response());
      globalThis.fetch = original;
    }
  });
});
