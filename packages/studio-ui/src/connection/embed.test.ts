// The child side of omega-embed/1 against a stand-in window: who it says hello to, which messages it takes
// (only its parent window, only a listed origin, then only that origin), and where routes and gates go.
// No browser: the three-engine proof with a real host page is e2e/embed.spec.ts.
import { afterEach, describe, expect, it } from "vitest";
import { embeddedIn, embedGateState, isEmbedded, reportRouteToHost, startEmbedChild, type EmbedChild, type EmbedWindow } from "./embed.js";

const FI = "http://localhost:3031";
const APP = "https://app.futureagi.com";
const TOKEN = "k".repeat(43);
const HELLO = { type: "embed.hello", protocol: "omega-embed/1" };

function stand(options: { search?: string; meta?: string | null; ancestor?: string; top?: boolean } = {}) {
  const posted: Array<{ message: unknown; origin: string }> = [];
  const parent = { postMessage: (message: unknown, origin: string) => { posted.push({ message, origin }); } };
  const listeners = new Set<(event: MessageEvent) => void>();
  const timers = new Map<number, () => void>();
  let next = 1;
  const meta = options.meta === undefined ? `${FI} ${APP}` : options.meta;
  const win: EmbedWindow = {
    parent,
    location: { search: options.search ?? "?embed=1", ...(options.ancestor === undefined ? {} : { ancestorOrigins: [options.ancestor] }) },
    document: { querySelector: (selector) => meta === null || !selector.includes("studio-embedders") ? null : { getAttribute: () => meta } },
    addEventListener: (_type, listener) => { listeners.add(listener); },
    removeEventListener: (_type, listener) => { listeners.delete(listener); },
    setInterval: (handler) => { const id = next++; timers.set(id, handler); return id; },
    clearInterval: (id) => { timers.delete(id as number); }
  };
  if (options.top === true) (win as { parent: unknown }).parent = win;
  const deliver = (data: unknown, origin: string, source: unknown = parent) => {
    for (const listener of [...listeners]) listener({ data, origin, source } as MessageEvent);
  };
  const tick = () => { for (const handler of [...timers.values()]) handler(); };
  return { win, posted, deliver, tick, timers, listeners };
}

function recorder() {
  const got: string[] = [];
  return { got, handlers: { onKey: (token: string) => got.push(`key ${token}`), onNavigate: (path: string) => got.push(`navigate ${path}`),
    onTheme: (mode: string) => got.push(`theme ${mode}`) } };
}

let children: EmbedChild[] = [];
afterEach(() => { for (const child of children) child.stop(); children = []; });
const start = (env: ReturnType<typeof stand>, embedders: readonly string[], handlers: ReturnType<typeof recorder>["handlers"]) => {
  const child = startEmbedChild(env.win, embedders, handlers);
  children.push(child);
  return child;
};

describe("which page takes part", () => {
  it("only a framed ?embed=1 page with listed origins", () => {
    expect(embeddedIn(stand().win)).toEqual([FI, APP]);
    expect(embeddedIn(stand({ top: true }).win)).toBeUndefined();
    expect(embeddedIn(stand({ search: "" }).win)).toBeUndefined();
    expect(embeddedIn(stand({ search: "?embed=0" }).win)).toBeUndefined();
    expect(embeddedIn(stand({ meta: "" }).win)).toBeUndefined();
    expect(embeddedIn(stand({ meta: null }).win)).toBeUndefined();
    expect(embeddedIn(stand({ meta: "__OMEGA_STUDIO_EMBEDDERS__" }).win)).toBeUndefined();
  });
});

describe("the omega-embed/1 handshake, child side", () => {
  it("says hello to each listed origin until its parent's is known, and to exactly the one the browser names", () => {
    const anyParent = stand();
    start(anyParent, [FI, APP], recorder().handlers);
    expect(anyParent.posted).toEqual([{ message: HELLO, origin: FI }, { message: HELLO, origin: APP }]);
    const named = stand({ ancestor: APP });
    start(named, [FI, APP], recorder().handlers);
    expect(named.posted).toEqual([{ message: HELLO, origin: APP }]);
    const unlisted = stand({ ancestor: "http://localhost:9999" });
    start(unlisted, [FI], recorder().handlers);
    expect(unlisted.posted).toEqual([{ message: HELLO, origin: FI }]);
  });

  it("takes the key only from its parent window on a listed origin, then talks only to that origin", () => {
    const env = stand();
    const { got, handlers } = recorder();
    const child = start(env, [FI, APP], handlers);
    env.deliver({ type: "embed.key", token: TOKEN }, FI, { postMessage() {} });        // another window
    env.deliver({ type: "embed.key", token: TOKEN }, "http://localhost:9999");          // the parent, an unlisted origin
    env.deliver({ type: "embed.key", token: "short" }, FI);                             // not a key
    env.deliver(JSON.stringify({ type: "embed.key", token: TOKEN }), FI);               // a string, not a message
    expect(got).toEqual([]);
    expect(child.parentOrigin).toBeUndefined();
    env.deliver({ type: "embed.key", token: TOKEN }, FI);
    expect(got).toEqual([`key ${TOKEN}`]);
    expect(child.parentOrigin).toBe(FI);
    env.posted.length = 0;
    env.deliver({ type: "embed.key", token: "z".repeat(43) }, APP);                     // listed, but not this parent
    env.deliver({ type: "embed.theme", mode: "dark" }, APP);
    expect(got).toEqual([`key ${TOKEN}`]);
    child.reportGate("ready");
    child.reportRoute("/e/router?run=run_1");
    expect(env.posted).toEqual([
      { message: { type: "embed.gate", state: "ready" }, origin: FI },
      { message: { type: "embed.route", path: "/e/router?run=run_1" }, origin: FI }
    ]);
  });

  it("follows the parent's routes and theme, refusing a route that is not one", () => {
    const env = stand();
    const { got, handlers } = recorder();
    start(env, [FI], handlers);
    env.deliver({ type: "embed.theme", mode: "dark" }, FI);
    env.deliver({ type: "embed.navigate", path: "/e/router" }, FI);
    env.deliver({ type: "embed.navigate", path: "https://evil.example/" }, FI);
    env.deliver({ type: "embed.navigate", path: "//evil.example" }, FI);
    env.deliver({ type: "embed.theme", mode: "neon" }, FI);
    expect(got).toEqual(["theme dark", "navigate /e/router"]);
  });

  it("repeats hello until a key arrives (a theme alone does not stop it), and stops when the page is ready", () => {
    const env = stand({ ancestor: FI });
    const child = start(env, [FI], recorder().handlers);
    env.tick();
    env.deliver({ type: "embed.theme", mode: "light" }, FI);
    env.tick();
    expect(env.posted.filter((item) => (item.message as { type: string }).type === "embed.hello")).toHaveLength(3);
    child.reportGate("needs-key");
    child.reportGate("needs-key");
    expect(env.timers.size).toBe(1);
    child.reportGate("ready");
    expect(env.timers.size).toBe(0);
    env.tick();
    expect(env.posted.map((item) => item.message)).toEqual([HELLO, HELLO, HELLO, { type: "embed.gate", state: "needs-key" }, { type: "embed.gate", state: "ready" }]);

    const keyed = stand({ ancestor: FI });
    start(keyed, [FI], recorder().handlers);
    keyed.deliver({ type: "embed.key", token: TOKEN }, FI);
    expect(keyed.timers.size).toBe(0);

    const silent = stand({ ancestor: FI });
    start(silent, [FI], recorder().handlers);
    for (let index = 0; index < 100; index += 1) silent.tick();
    expect(silent.posted).toHaveLength(40);
    expect(silent.timers.size).toBe(0);
  });

  it("reports routes once each through the page's route hook, and nothing once stopped", () => {
    const env = stand({ ancestor: FI });
    expect(isEmbedded()).toBe(false);
    reportRouteToHost("/");
    const child = start(env, [FI], recorder().handlers);
    expect(isEmbedded()).toBe(true);
    reportRouteToHost("/");
    reportRouteToHost("/");
    reportRouteToHost("/e/router");
    child.stop();
    reportRouteToHost("/e/other");
    env.deliver({ type: "embed.key", token: TOKEN }, FI);
    expect(isEmbedded()).toBe(false);
    expect(env.listeners.size).toBe(0);
    expect(env.posted.map((item) => item.message)).toEqual([HELLO, { type: "embed.route", path: "/" }, { type: "embed.route", path: "/e/router" }]);
  });

  it("tells the host only the gate states it acts on", () => {
    expect(["ready", "no-token", "rejected", "checking", "unreachable", "skew"].map(embedGateState))
      .toEqual(["ready", "needs-key", "refused", undefined, undefined, undefined]);
  });
});
