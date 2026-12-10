// VNC-BROWSER Phase 5 — the PER-SESSION container seam, unit-tested WITHOUT a real browser: the provider's
// canVnc/vncEndpoint route through a fake registry resolver keyed by the BOUND session (so the agent, the human
// VNC, and the /vnc proxy resolve the SAME per-session container), bindSession selects it, and the
// storageState inject-on-attach helper seeds cookies + origin-guarded localStorage from the durable store.

import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { createInMemoryBrowserArtifactSink } from "@omega/core";
import {
  createOmegaPlaywrightBrowserToolsProvider,
  createPlaywrightBrowserSessionProvider,
  injectPersistedStorageState,
  type BrowserContainerAttachment,
  type BrowserContainerResolver,
  type BrowserPageSource,
  type StorageStateInjectable
} from "./index.js";

const AGENT = { protocol: "omega-agent-process-ref/v0", id: "proc-x" } as never;

/** A fake registry resolver: only the sessions in `ready` peek/resolve to a distinct per-session container. */
function fakeContainerResolver(ready: Set<string>): BrowserContainerResolver & { resolves: string[] } {
  const attachmentFor = (sessionId: string): BrowserContainerAttachment => ({
    cdpEndpoint: `http://127.0.0.1:${9200 + sessionId.length}`,
    vncEndpoint: { host: "127.0.0.1", novncPort: 6000 + sessionId.length, cdpPort: 9200 + sessionId.length }
  });
  const self = {
    resolves: [] as string[],
    async resolve(sessionId: string) {
      self.resolves.push(sessionId);
      return ready.has(sessionId) ? attachmentFor(sessionId) : undefined;
    },
    peek(sessionId: string) {
      return ready.has(sessionId) ? attachmentFor(sessionId) : undefined;
    }
  };
  return self;
}

describe("OmegaPlaywrightBrowserToolsProvider — per-session container routing (Phase 5)", () => {
  it("canVnc/vncEndpoint resolve PER SESSION from the registry (never the env singleton)", () => {
    const resolver = fakeContainerResolver(new Set(["s-ready"]));
    const provider = createOmegaPlaywrightBrowserToolsProvider({ containerResolver: resolver });

    // A provisioned session ⇒ the premium tier is offered, pointing at THAT session's container.
    expect(provider.canVnc("s-ready")).toBe(true);
    expect(provider.vncEndpoint("s-ready")).toEqual({ host: "127.0.0.1", novncPort: 6007, cdpPort: 9207 });

    // A session with no container ⇒ fail-closed (never offer a tier the session can't serve).
    expect(provider.canVnc("s-cold")).toBe(false);
    expect(provider.vncEndpoint("s-cold")).toBeUndefined();
  });

  it("bindSession selects which session canVnc()/vncEndpoint() answer for (no explicit id)", () => {
    const resolver = fakeContainerResolver(new Set(["s1"]));
    const provider = createOmegaPlaywrightBrowserToolsProvider({ containerResolver: resolver });

    // No bound session yet ⇒ fail-closed.
    expect(provider.canVnc()).toBe(false);
    provider.bindSession("s1");
    expect(provider.canVnc()).toBe(true);
    expect(provider.vncEndpoint()).toEqual({ host: "127.0.0.1", novncPort: 6002, cdpPort: 9202 });
    // Rebinding to a session with no container flips it back closed.
    provider.bindSession("s2");
    expect(provider.canVnc()).toBe(false);
  });

  it("the fixed-endpoint (Phase 4) and in-process paths are unchanged when no resolver is set", () => {
    const inProcess = createOmegaPlaywrightBrowserToolsProvider();
    expect(inProcess.canVnc()).toBe(false);
    expect(inProcess.canVnc("anything")).toBe(false);

    const fixed = createOmegaPlaywrightBrowserToolsProvider({
      cdpEndpoint: "http://127.0.0.1:9222",
      vncEndpoint: { host: "127.0.0.1", novncPort: 6080 }
    });
    expect(fixed.canVnc()).toBe(true);
    expect(fixed.vncEndpoint()).toEqual({ host: "127.0.0.1", cdpPort: 9222, novncPort: 6080 });
  });
});

describe("PlaywrightBrowserSessionProvider — canVncTakeover routes the sessionId to the page (Phase 5)", () => {
  it("binds the active session at ensureOpen and offers VNC only for the session whose container is up", async () => {
    const bound: string[] = [];
    // A container page whose VNC capability is PER SESSION: only "hot" has a container.
    const page: BrowserPageSource = {
      hasPage: () => true,
      currentUrl: () => "https://app.co/login",
      capturePng: async () => ({ bytes: new Uint8Array([1]), totalBytes: 1, truncated: false }),
      pageText: async () => "",
      pageTitle: async () => "",
      storageState: async () => undefined,
      canScreencast: () => true,
      startScreencast: async () => undefined,
      stopScreencast: async () => undefined,
      dispatchInput: async () => undefined,
      canVnc: (sessionId?: string) => sessionId === "hot",
      bindSession: (sessionId: string) => bound.push(sessionId)
    };
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });

    await provider.ensureOpen("hot", AGENT);
    expect(bound).toContain("hot"); // the active session was bound onto the page before any drive

    await provider.startTakeover("hot", { actor: "user", reason: "login" });
    expect(provider.canVncTakeover("hot")).toBe(true); // container up for THIS session ⇒ VNC offered

    // The shared browser permits one active human takeover at a time. Hand it back before routing the same
    // capability check through another session's container.
    await provider.endTakeover("hot", { reason: "switch_session" });

    // A different session, same window semantics, but no container ⇒ VNC fail-closed even though a window is open.
    await provider.ensureOpen("cold", AGENT);
    await provider.startTakeover("cold", { actor: "user", reason: "login" });
    expect(provider.canVncTakeover("cold")).toBe(false);
    expect(provider.canStreamTakeover("cold")).toBe(true); // the light CDP tier is still available
  });
});

describe("a3-agent-browser-01: restored storage is a seed, not a document-load reset", () => {
  // Real generated scripts, isolated document globals, and shared origin storage. No browser process.
  function storageContext(initial: Record<string, string> = {}) {
    const values = new Map(Object.entries(initial));
    const cookies: Array<{ name: string; value: string; [key: string]: unknown }> = [];
    const documentScripts: string[] = [];
    const localStorage = {
      get length() { return values.size; },
      getItem: (name: string) => values.get(name) ?? null,
      setItem: (name: string, value: string) => { values.set(name, value); }
    };
    const load = (origin = "https://app.co", scripts = documentScripts) => {
      for (const script of scripts) runInNewContext(script, { window: { location: { origin }, localStorage } });
    };
    const attach = () => ({
      async addCookies(next: typeof cookies) { cookies.push(...next); },
      async cookies() { return cookies; },
      async addInitScript(script: { content: string }) { documentScripts.push(script.content); },
      async newPage() {
        const scripts: string[] = [];
        return {
          async addInitScript(script: { content: string }) { scripts.push(script.content); },
          async route() {},
          async goto(url: string) { load(new URL(url).origin, scripts); },
          async close() {}
        };
      }
    } as unknown as StorageStateInjectable);
    return { values, cookies, load, attach };
  }

  const saved = {
    cookies: [],
    origins: [{ origin: "https://app.co", localStorage: [{ name: "theme", value: "light" }, { name: "token", value: "old" }] }]
  };

  it("keeps a changed preference and a removed token through later documents and fresh CDP wrappers", async () => {
    const browser = storageContext();
    await injectPersistedStorageState(browser.attach(), saved);
    browser.load();
    expect(browser.values.get("theme")).toBe("light");
    browser.values.set("theme", "dark");
    browser.values.delete("token");
    browser.load();
    expect(browser.values.get("theme")).toBe("dark");
    expect(browser.values.has("token")).toBe(false);

    // Reconnection creates a new Playwright context wrapper over the same remote browser storage.
    await injectPersistedStorageState(browser.attach(), saved);
    browser.load();
    expect(browser.values.get("theme")).toBe("dark");
    expect(browser.values.has("token")).toBe(false);
  });

  it("does not undo clearing all localStorage, even after reattachment", async () => {
    const browser = storageContext();
    await injectPersistedStorageState(browser.attach(), saved);
    browser.load();
    browser.values.clear();
    await injectPersistedStorageState(browser.attach(), saved);
    browser.load();
    expect([...browser.values]).toEqual([]);
  });

  it("preserves an already populated warm origin and still seeds an independent fresh context", async () => {
    const warm = storageContext({ theme: "dark" });
    await injectPersistedStorageState(warm.attach(), saved);
    warm.load();
    expect([...warm.values]).toEqual([["theme", "dark"]]);
    const fresh = storageContext();
    // Even a raw Playwright snapshot containing internal context metadata is safe to restore elsewhere.
    await injectPersistedStorageState(fresh.attach(), { ...saved, cookies: warm.cookies });
    fresh.load("https://elsewhere.co");
    fresh.load();
    expect(fresh.values.get("theme")).toBe("light");
    expect(fresh.values.get("token")).toBe("old");
  });
});

describe("injectPersistedStorageState — inject-on-attach seeds a fresh container (§6)", () => {
  function fakeContext() {
    const cookies: Array<{ name: string; value: string; [key: string]: unknown }> = [];
    const initScripts: string[] = [];
    const ctx: StorageStateInjectable = {
      async addCookies(next) {
        cookies.push(...next);
        return undefined;
      },
      async cookies() { return cookies; },
      async newPage() {
        return {
          async route() {},
          async addInitScript(script: { content: string }) { initScripts.push(script.content); },
          async goto() { return null; },
          async close() {}
        } as Awaited<ReturnType<StorageStateInjectable["newPage"]>>;
      }
    };
    return { ctx, cookies, initScripts };
  }

  it("adds cookies and an origin-GUARDED localStorage init script per origin", async () => {
    const { ctx, cookies, initScripts } = fakeContext();
    const state = {
      cookies: [{ name: "sid", value: "abc", domain: "app.co", path: "/" }],
      origins: [{ origin: "https://app.co", localStorage: [{ name: "tok", value: "xyz" }] }]
    };
    const counts = await injectPersistedStorageState(ctx, state);
    expect(counts).toEqual({ cookies: 1, origins: 1 });
    expect(cookies).toHaveLength(2); // saved cookie plus context-local restoration marker
    expect(initScripts).toHaveLength(1);
    // The init script is origin-guarded (only writes when the document's origin matches) + carries the entry.
    expect(initScripts[0]).toContain('window.location.origin === "https://app.co"');
    expect(initScripts[0]).toContain("localStorage.setItem");
    expect(initScripts[0]).toContain("tok");
  });

  it("is a NO-OP on a missing / empty / malformed store (a fresh container just starts unauthenticated)", async () => {
    for (const empty of [undefined, null, {}, { cookies: [], origins: [] }, "nonsense", { cookies: [{ bogus: 1 }] }]) {
      const { ctx, cookies, initScripts } = fakeContext();
      const counts = await injectPersistedStorageState(ctx, empty as unknown);
      expect(counts).toEqual({ cookies: 0, origins: 0 });
      expect(cookies).toHaveLength(0);
      expect(initScripts).toHaveLength(0);
    }
  });

  it("skips the init script for an origin with no localStorage but still adds its cookies", async () => {
    const { ctx, cookies, initScripts } = fakeContext();
    const counts = await injectPersistedStorageState(ctx, {
      cookies: [{ name: "a", value: "1" }],
      origins: [{ origin: "https://app.co", localStorage: [] }]
    });
    expect(counts).toEqual({ cookies: 1, origins: 0 });
    expect(cookies).toHaveLength(2); // saved cookie plus context-local restoration marker
    expect(initScripts).toHaveLength(0);
  });
});
