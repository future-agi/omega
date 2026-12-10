import { describe, expect, it } from "vitest";
import { createAgentProcessRef, createInMemoryBrowserArtifactSink, detectLoginWall, urlLooksLikeLogin, type BrowserArtifactSink } from "@omega/core";
import { createPlaywrightBrowserSessionProvider, type BrowserPageSource } from "./session-provider.js";

/** A deterministic fake live browser: a settable URL + text, and a counter of screenshots actually taken. */
function fakePage(initial: { url?: string; text?: string } = {}): BrowserPageSource & {
  set(url: string, text?: string): void;
  captures: number;
} {
  let url = initial.url ?? "about:blank";
  let text = initial.text ?? "";
  let captures = 0;
  return {
    captures: 0,
    set(nextUrl: string, nextText?: string) {
      url = nextUrl;
      if (nextText !== undefined) text = nextText;
    },
    hasPage() {
      return url !== "about:blank";
    },
    currentUrl() {
      return url;
    },
    async capturePng() {
      captures += 1;
      this.captures = captures;
      return { bytes: new TextEncoder().encode(`png:${url}:${captures}`), totalBytes: 12, truncated: false };
    },
    async pageText() {
      return text;
    },
    async pageTitle() {
      return "Fake";
    },
    async storageState() {
      return { cookies: [{ name: "li_at", value: "session-token" }], origins: [] };
    }
  };
}

const AGENT = createAgentProcessRef({ id: "proc-1", agentId: "agent-1", agentName: "Omega" });

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("PlaywrightBrowserSessionProvider", () => {
  it("publishes a complete post-event snapshot to live durability subscribers", async () => {
    const page = fakePage();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    const observed: Array<{ kind: string; eventCount: number }> = [];
    const unsubscribe = provider.subscribeEvents((event, snapshot) => {
      observed.push({ kind: event.kind, eventCount: snapshot.events.length });
    });

    await provider.openSession({ agentRef: AGENT });
    unsubscribe();
    await provider.openSession({ agentRef: { ...AGENT, id: "agent-process-2" } });

    expect(observed).toEqual([{ kind: "session.opened", eventCount: 1 }]);
  });

  it("sanitizes page and artifact URLs before metadata, state, events, refs, or subscribers can retain them", async () => {
    const secret = "URL_SECRET";
    const page = fakePage();
    const putMetadata: unknown[] = [];
    const sink: BrowserArtifactSink = {
      async put(_content, options) {
        putMetadata.push(options.metadata);
        return {
          protocol: "omega-artifact-ref/v0",
          id: "artifact-1",
          kind: options.kind,
          uri: `https://artifacts.example.test/shot.png?signature=${secret}#fragment`,
          metadata: { sourceUrl: `https://example.test/private?token=${secret}#fragment` }
        } as never;
      }
    };
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: sink, clock: () => 0 });
    const publications: unknown[] = [];
    provider.subscribeEvents((event, snapshot) => publications.push({ event, snapshot }));
    await provider.ensureOpen("safe-urls", AGENT);
    const raw = `https://user:${secret}@example.test/private?token=${secret}#fragment`;
    page.set(raw);

    const result = await provider.recordNavigate("safe-urls", raw);
    const snapshot = await provider.getSession("safe-urls");
    const serialized = JSON.stringify({ result, snapshot, putMetadata, publications });

    expect(snapshot.currentUrl).toBe("https://example.test/private");
    expect(result.event.data["requestedUrl"]).toBe("https://example.test/private");
    expect(result.capture?.uri).toBe("https://artifacts.example.test/shot.png");
    expect(result.capture?.metadata?.["sourceUrl"]).toBe("https://example.test/private");
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("#fragment");
  });

  it("keeps each concurrent browser drive bound to one session until its raw action and recording finish", async () => {
    const page = fakePage();
    const events: string[] = [];
    page.bindSession = (sessionId) => events.push(`bind:${sessionId}`);
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 0
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = provider.withSession("session-a", async () => {
      events.push("run:a:start");
      await firstGate;
      events.push("run:a:end");
    });
    await Promise.resolve();
    const second = provider.withSession("session-b", async () => {
      events.push("run:b:start");
      events.push("run:b:end");
    });
    await Promise.resolve();

    expect(events).toEqual(["bind:session-a", "run:a:start"]);
    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual([
      "bind:session-a",
      "run:a:start",
      "run:a:end",
      "bind:session-b",
      "run:b:start",
      "run:b:end"
    ]);
  });

  it("binds immutable canonical origin policies before each serialized task drive", async () => {
    const page = fakePage();
    const events: string[] = [];
    page.bindSession = (sessionId) => events.push(`bind:${sessionId}`);
    page.bindSessionAllowedOrigins = (sessionId, origins) => {
      events.push(`policy:${sessionId}:${origins.join(",")}`);
    };
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 0
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const firstStartedGate = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    const first = provider.withSession("task-a", async () => {
      await provider.bindSessionAllowedOrigins("task-a", ["https://A.example.test:443/"]);
      events.push("raw:a:start");
      firstStarted();
      await firstGate;
      events.push("raw:a:end");
    });
    await firstStartedGate;
    const second = provider.withSession("task-b", async () => {
      await provider.bindSessionAllowedOrigins("task-b", ["http://b.example.test:80/"]);
      events.push("raw:b:start");
      events.push("raw:b:end");
    });
    await Promise.resolve();

    expect(events).toContain("policy:task-a:https://a.example.test");
    expect(events.indexOf("policy:task-a:https://a.example.test")).toBeLessThan(events.indexOf("raw:a:start"));
    expect(events).not.toContain("raw:b:start");

    releaseFirst();
    await Promise.all([first, second]);

    expect(events.indexOf("policy:task-b:http://b.example.test")).toBeLessThan(events.indexOf("raw:b:start"));
    await expect(provider.bindSessionAllowedOrigins("task-a", ["http://b.example.test"])).rejects.toMatchObject({
      code: "invalid_input"
    });
  });

  it("releases the session drive queue when binding or execution fails", async () => {
    const page = fakePage();
    page.bindSession = (sessionId) => {
      if (sessionId === "broken") throw new Error("bind failed");
    };
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 0
    });

    await expect(provider.withSession("broken", async () => undefined)).rejects.toThrow("bind failed");
    await expect(provider.withSession("healthy", async () => "continued")).resolves.toBe("continued");
    await expect(provider.withSession("healthy", async () => {
      throw new Error("operation failed");
    })).rejects.toThrow("operation failed");
    await expect(provider.withSession("healthy", async () => "continued again")).resolves.toBe("continued again");
  });

  it("raises the close gate synchronously, drains an admitted capture, and mints counts from the final state", async () => {
    const page = fakePage({ url: "https://example.com/start" });
    const captureStarted = deferred();
    const releaseCapture = deferred();
    const originalCapture = page.capturePng.bind(page);
    page.capturePng = async () => {
      captureStarted.resolve();
      await releaseCapture.promise;
      return originalCapture();
    };
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    await provider.ensureOpen("closing-race", AGENT);

    const navigation = provider.recordNavigate("closing-race", "https://example.com/start");
    await captureStarted.promise;
    let closeSettled = false;
    const close = provider.closeSession("closing-race", { reason: "done" }).then((receipt) => {
      closeSettled = true;
      return receipt;
    });

    await expect(provider.recordAction("closing-race", { action: "click", selector: "#late" })).rejects.toThrow(/closing/i);
    await Promise.resolve();
    expect(closeSettled).toBe(false);

    releaseCapture.resolve();
    await navigation;
    const receipt = await close;
    const session = await provider.getSession("closing-race");
    expect(receipt.metadata).toMatchObject({ navigations: 1, screenshots: 1 });
    expect(session.status).toBe("closed");
    expect(session.summary).toMatchObject({ navigations: 1, actions: 0, screenshots: 1 });
    expect(session.events.at(-1)?.data).toMatchObject({ navigations: 1, actions: 0, screenshots: 1 });
  });

  it("refuses to close a session until its credential takeover hands control back", async () => {
    const page = fakePage({ url: "https://example.com/login" });
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 0
    });
    await provider.ensureOpen("close-takeover", AGENT);
    await provider.startTakeover("close-takeover", { actor: "operator", reason: "login" });

    await expect(provider.closeSession("close-takeover")).rejects.toMatchObject({ code: "takeover_active" });
    expect(provider.isObservationSuspended("close-takeover")).toBe(true);

    await provider.endTakeover("close-takeover", { reason: "login complete" });
    await expect(provider.closeSession("close-takeover")).resolves.toMatchObject({ status: "passed" });
    expect((await provider.getSession("close-takeover")).status).toBe("closed");
  });

  it("records navigate + one screenshot per step, keyed by task id, and projects real events", async () => {
    const page = fakePage();
    const sink = createInMemoryBrowserArtifactSink();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: sink, clock: () => 0 });

    await provider.ensureOpen("task-1", AGENT, "check messages");
    page.set("https://news.ycombinator.com/");
    await provider.recordNavigate("task-1", "https://news.ycombinator.com/", { title: "Hacker News" });

    const session = await provider.getSession("task-1");
    expect(session.id).toBe("task-1");
    expect(session.currentUrl).toBe("https://news.ycombinator.com/");
    expect(session.summary.navigations).toBe(1);
    expect(session.summary.screenshots).toBe(1);

    // Events carry a screenshot ArtifactRef whose bytes are readable back (the panel feed).
    const shot = session.events.find((e) => e.kind === "screenshot");
    expect(shot?.artifactRef?.sha256).toBeDefined();
    expect(sink.getBytes(shot!.artifactRef!)).toBeDefined();
    expect(page.captures).toBe(1);
  });

  it("refreshes the live URL after an action and returns its post-action capture", async () => {
    const page = fakePage();
    const sink = createInMemoryBrowserArtifactSink();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: sink, clock: () => 0 });

    await provider.ensureOpen("task-redirect", AGENT);
    page.set("https://example.com/start");
    await provider.recordNavigate("task-redirect", "https://example.com/start");
    page.set("https://example.com/after-click");
    const action = await provider.recordAction("task-redirect", { action: "click", selector: "#next" });

    expect(action.url).toBe("https://example.com/after-click");
    expect(action.capture?.sha256).toBeDefined();
    expect((await provider.getSession("task-redirect")).currentUrl).toBe("https://example.com/after-click");
  });

  it("refuses truncated screenshots and a URL change while pixels are being captured", async () => {
    const truncated = fakePage({ url: "https://example.com/large" });
    truncated.capturePng = async () => ({ bytes: new Uint8Array([1, 2]), totalBytes: 10_000, truncated: true });
    const truncatedProvider = createPlaywrightBrowserSessionProvider({
      page: truncated,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 0
    });
    await truncatedProvider.ensureOpen("task-truncated", AGENT);
    await expect(truncatedProvider.screenshot("task-truncated")).rejects.toThrow(/exceeded its byte cap/i);

    let url = "https://example.com/before";
    const racingPage: BrowserPageSource = {
      hasPage: () => true,
      currentUrl: () => url,
      async capturePng() {
        url = "https://example.com/after";
        return { bytes: new Uint8Array([1, 2, 3]), totalBytes: 3, truncated: false };
      },
      pageText: async () => "",
      pageTitle: async () => "Race",
      storageState: async () => ({ cookies: [], origins: [] })
    };
    const racingProvider = createPlaywrightBrowserSessionProvider({
      page: racingPage,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 0
    });
    await racingProvider.ensureOpen("task-race", AGENT);
    await expect(racingProvider.screenshot("task-race")).rejects.toThrow(/URL changed while capturing/i);
  });

  it("HALTS the screenshot pump + refuses every capture while a take-over window is open (credential safety)", async () => {
    const page = fakePage();
    const sink = createInMemoryBrowserArtifactSink();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: sink, clock: () => 0 });

    await provider.ensureOpen("task-2", AGENT);
    page.set("https://www.linkedin.com/login", "Please enter your password to continue");
    await provider.recordNavigate("task-2", "https://www.linkedin.com/login");
    const capturesBefore = page.captures;

    // Login wall detected → open the take-over window.
    const detection = detectLoginWall({ url: page.currentUrl(), textPreview: "Please enter your password" });
    expect(detection.detected).toBe(true);
    await provider.startTakeover("task-2", { actor: "user", reason: "login" });
    expect(provider.isObservationSuspended("task-2")).toBe(true);

    // Every agent capture/record during the window is REFUSED and NO png is taken.
    await expect(provider.recordNavigate("task-2", "https://www.linkedin.com/feed")).rejects.toThrow(/observation is suspended/i);
    await expect(provider.screenshot("task-2")).rejects.toThrow(/observation is suspended/i);
    await expect(provider.readDom("task-2")).rejects.toThrow(/observation is suspended/i);
    expect(page.captures).toBe(capturesBefore); // pump halted — the fake browser was never screenshotted

    // The honest gap is in the log; resume mints a receipt counting the refusals.
    const events = await provider.events("task-2");
    expect(events.some((e) => e.kind === "takeover.started")).toBe(true);
    expect(events.filter((e) => e.kind === "observation.suspended").length).toBe(3);

    const receipt = await provider.endTakeover("task-2", { reason: "user resumed" });
    expect(receipt.actor).toBe("user");
    expect(receipt.suspendedObservations).toBe(3);
    expect(provider.isObservationSuspended("task-2")).toBe(false);

    // After hand-back the pump resumes.
    await provider.recordNavigate("task-2", "https://www.linkedin.com/messaging");
    expect(page.captures).toBe(capturesBefore + 1);
  });

  it("exposes the last pre-login screenshot ref + snapshots storage state (log in once)", async () => {
    const page = fakePage();
    const sink = createInMemoryBrowserArtifactSink();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: sink, clock: () => 0 });
    await provider.ensureOpen("task-3", AGENT);
    page.set("https://www.linkedin.com/login");
    await provider.recordNavigate("task-3", "https://www.linkedin.com/login");
    const last = provider.lastScreenshotRef("task-3");
    expect(last?.sha256).toBeDefined();
    const state = (await provider.snapshotStorageState()) as { cookies: { name: string }[] };
    expect(state.cookies[0]?.name).toBe("li_at");
  });

  it("registerSessionLabel sets the session `task` (the panel's conversation link key)", async () => {
    const page = fakePage();
    const sink = createInMemoryBrowserArtifactSink();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: sink, clock: () => 0 });
    // Registered BEFORE the session opens (the service does this at dispatch).
    provider.registerSessionLabel("task-5", "Check my LinkedIn messages");
    await provider.ensureOpen("task-5", AGENT);
    expect((await provider.getSession("task-5")).task).toBe("Check my LinkedIn messages");
    // Registered AFTER open (race) still labels a not-yet-labeled session.
    await provider.ensureOpen("task-6", AGENT);
    provider.registerSessionLabel("task-6", "Second chat");
    expect((await provider.getSession("task-6")).task).toBe("Second chat");
  });

  it("flags credential-prompt content on a DOM read (escalation, not a block)", async () => {
    const page = fakePage();
    const sink = createInMemoryBrowserArtifactSink();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: sink, clock: () => 0 });
    await provider.ensureOpen("task-4", AGENT);
    page.set("https://example.com/x", "Enter your password and your one-time code");
    await provider.recordNavigate("task-4", "https://example.com/x");
    const read = await provider.readDom("task-4");
    expect(read.flagged?.some((f) => f.class === "credential_prompt")).toBe(true);
  });

  it("shuts down idempotently, rejects new work, drains admitted session drives, and flushes persistence", async () => {
    const page = fakePage({ url: "https://example.com/start" });
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const persisted: unknown[] = [];
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 10_000,
      persistence: { persist: (storage) => void persisted.push(storage) }
    });
    const completed: string[] = [];

    const first = provider.withSession("shutdown-a", async () => {
      firstStarted.resolve();
      await releaseFirst.promise;
      await provider.ensureOpen("shutdown-a", AGENT);
      page.set("https://example.com/a");
      await provider.recordNavigate("shutdown-a", "https://example.com/a");
      completed.push("a");
    });
    await firstStarted.promise;
    const second = provider.withSession("shutdown-b", async () => {
      await provider.ensureOpen("shutdown-b", AGENT);
      page.set("https://example.com/b");
      await provider.recordNavigate("shutdown-b", "https://example.com/b");
      completed.push("b");
    });

    const shutdown = provider.shutdown();
    expect(provider.shutdown()).toBe(shutdown);
    await expect(provider.ensureOpen("too-late", AGENT)).rejects.toThrow(/not accepted/i);
    await expect(provider.withSession("too-late", async () => undefined)).rejects.toThrow(/not accepted/i);

    releaseFirst.resolve();
    await Promise.all([first, second, shutdown]);
    expect(completed).toEqual(["a", "b"]);
    expect((await provider.getSession("shutdown-a")).summary.navigations).toBe(1);
    expect((await provider.getSession("shutdown-b")).summary.navigations).toBe(1);
    expect(persisted.length).toBeGreaterThan(0);
    await expect(provider.recordAction("shutdown-b", { action: "click" })).rejects.toThrow(/not accepted/i);
  });
});

/** Let queued best-effort persistence sink microtasks drain. */
const drain = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("PlaywrightBrowserSessionProvider — durable persistence hooks", () => {
  it("holds a delayed storage read in the session drive and preserves cross-session attribution and bytes", async () => {
    const page = fakePage({ url: "https://example.com/start" });
    const captureAStarted = deferred();
    const releaseCaptureA = deferred();
    let boundSessionId: string | undefined;
    let bDriveEntered = false;
    page.bindSession = (sessionId) => {
      boundSessionId = sessionId;
    };
    page.storageState = async () => {
      if (boundSessionId === "tenant-a-task") {
        captureAStarted.resolve();
        await releaseCaptureA.promise;
      }
      return {
        cookies: [{ name: "session", value: `${boundSessionId}-cookie-bytes` }],
        origins: []
      };
    };

    const encoder = new TextEncoder();
    const persisted: Array<{ sessionId: string; bytes: number[] }> = [];
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 1_000,
      persistIntervalMs: 10_000,
      persistence: {
        persist: (snapshot, sessionId) => {
          persisted.push({ sessionId, bytes: [...encoder.encode(JSON.stringify(snapshot))] });
        }
      }
    });

    const drive = (sessionId: string) =>
      provider.withSession(sessionId, async () => {
        if (sessionId === "tenant-b-task") bDriveEntered = true;
        await provider.ensureOpen(sessionId, AGENT);
        await provider.recordNavigate(sessionId, `https://example.com/${sessionId}`);
      });

    const aDrive = drive("tenant-a-task");
    await captureAStarted.promise;
    const bDrive = drive("tenant-b-task");
    await drain();
    const bEnteredBeforeAReadCompleted = bDriveEntered;
    releaseCaptureA.resolve();
    await Promise.all([aDrive, bDrive]);
    await provider.flushPersistence();

    const expectedBytes = (sessionId: string) => [
      ...encoder.encode(
        JSON.stringify({
          cookies: [{ name: "session", value: `${sessionId}-cookie-bytes` }],
          origins: []
        })
      )
    ];
    expect(bEnteredBeforeAReadCompleted).toBe(false);
    expect(persisted).toEqual([
      { sessionId: "tenant-a-task", bytes: expectedBytes("tenant-a-task") },
      { sessionId: "tenant-b-task", bytes: expectedBytes("tenant-b-task") }
    ]);
  });

  it("attributes queued writes and retries to their originating server-owned session", async () => {
    const page = fakePage({ url: "https://example.com/start" });
    const attempts: string[] = [];
    let rejectA = true;
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 1_000,
      persistIntervalMs: 10_000,
      persistence: {
        persist: (_snapshot, sessionId) => {
          attempts.push(sessionId);
          if (sessionId === "tenant-a-task" && rejectA) {
            throw new Error("tenant A store unavailable");
          }
        }
      }
    });

    await provider.ensureOpen("tenant-a-task", AGENT);
    await provider.recordNavigate("tenant-a-task", "https://example.com/a");
    await drain();
    await provider.ensureOpen("tenant-b-task", AGENT);
    await provider.recordNavigate("tenant-b-task", "https://example.com/b");
    await drain();

    // B gets its own first-write allowance even at the same clock tick, and accepting B cannot supersede A's
    // failed full-state snapshot.
    expect(attempts).toEqual(["tenant-a-task", "tenant-b-task"]);
    rejectA = false;
    await provider.flushPersistence();
    expect(attempts).toEqual(["tenant-a-task", "tenant-b-task", "tenant-a-task"]);
  });

  it("does not resolve takeover hand-back or its flush barrier before durable storage accepts the snapshot", async () => {
    const page = fakePage({ url: "https://www.linkedin.com/login" });
    let releasePersist!: () => void;
    let markPersistStarted!: () => void;
    const persistGate = new Promise<void>((resolve) => {
      releasePersist = resolve;
    });
    const persistStarted = new Promise<void>((resolve) => {
      markPersistStarted = resolve;
    });
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 0,
      persistence: {
        persist: async () => {
          markPersistStarted();
          await persistGate;
        }
      }
    });
    await provider.ensureOpen("t-barrier", AGENT);
    await provider.startTakeover("t-barrier", { actor: "user", reason: "login" });

    let handBackSettled = false;
    const handBack = provider.endTakeover("t-barrier", { reason: "done" }).then((receipt) => {
      handBackSettled = true;
      return receipt;
    });
    await persistStarted;
    const flush = provider.flushPersistence();
    await Promise.resolve();
    expect(handBackSettled).toBe(false);

    releasePersist();
    await expect(handBack).resolves.toMatchObject({ sessionId: "t-barrier" });
    await expect(flush).resolves.toBeUndefined();
  });

  it("captures a detached immutable storage snapshot before a forced write waits behind the queue", async () => {
    const page = fakePage({ url: "https://example.com/start" });
    let storage = { cookies: [{ name: "session", value: "one" }], origins: [] as unknown[] };
    let captures = 0;
    const secondCapture = deferred();
    page.storageState = async () => {
      captures += 1;
      if (captures === 2) secondCapture.resolve();
      return storage;
    };
    const firstPersistStarted = deferred();
    const releaseFirstPersist = deferred();
    const attempts: unknown[] = [];
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 1_000,
      persistence: {
        persist: async (snapshot) => {
          attempts.push(snapshot);
          if (attempts.length === 1) {
            firstPersistStarted.resolve();
            await releaseFirstPersist.promise;
          }
        }
      }
    });
    await provider.ensureOpen("immutable", AGENT);
    await provider.recordNavigate("immutable", "https://example.com/start");
    await firstPersistStarted.promise;

    storage = { cookies: [{ name: "session", value: "two" }], origins: [] };
    const close = provider.closeSession("immutable");
    await secondCapture.promise;
    await drain(); // let the drive-serialized read be cloned; the first sink write still blocks the queue.
    storage.cookies[0]!.value = "three";
    releaseFirstPersist.resolve();
    await close;

    expect(attempts).toHaveLength(2);
    expect((attempts[0] as typeof storage).cookies[0]?.value).toBe("one");
    expect((attempts[1] as typeof storage).cookies[0]?.value).toBe("two");
    expect(Object.isFrozen(attempts[1])).toBe(true);
    expect(Object.isFrozen((attempts[1] as typeof storage).cookies)).toBe(true);
  });

  it("does not throttle a retry from a failed timestamp, then throttles from successful sink acceptance", async () => {
    const page = fakePage({ url: "https://example.com/start" });
    let now = 1_000;
    let attempts = 0;
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => now,
      persistIntervalMs: 10_000,
      persistence: {
        persist: () => {
          attempts += 1;
          if (attempts === 1) throw new Error("transient persistence failure");
        }
      }
    });
    await provider.ensureOpen("timestamp", AGENT);
    await provider.recordNavigate("timestamp", "https://example.com/start");
    await drain();
    expect(attempts).toBe(1);

    now += 1;
    await provider.recordAction("timestamp", { action: "click", selector: "#retry" });
    await drain();
    expect(attempts).toBe(2);

    now += 1;
    await provider.recordAction("timestamp", { action: "click", selector: "#throttled" });
    await drain();
    expect(attempts).toBe(2);
  });

  it("surfaces a forced close persistence failure, keeps the close gate raised, and retries the same snapshot", async () => {
    const page = fakePage({ url: "https://example.com/start" });
    let accepting = false;
    const attempts: unknown[] = [];
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 2_000,
      persistence: {
        persist: (snapshot) => {
          attempts.push(snapshot);
          if (!accepting) throw new Error("durable sink unavailable");
        }
      }
    });
    await provider.ensureOpen("close-retry", AGENT);

    await expect(provider.closeSession("close-retry")).rejects.toThrow("durable sink unavailable");
    expect((await provider.getSession("close-retry")).status).toBe("open");
    await expect(provider.recordAction("close-retry", { action: "click" })).rejects.toThrow(/closing/i);

    accepting = true;
    const receipt = await provider.closeSession("close-retry");
    expect(receipt.status).toBe("passed");
    expect((await provider.getSession("close-retry")).status).toBe("closed");
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toBe(attempts[0]);
  });

  it("persists (throttled) after an authenticated navigation, not again within the interval, then again after it", async () => {
    const page = fakePage();
    const sink = createInMemoryBrowserArtifactSink();
    const persisted: unknown[] = [];
    let now = 1_000_000;
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: sink,
      clock: () => now,
      persistIntervalMs: 10_000,
      persistence: { persist: (s) => void persisted.push(s) }
    });

    await provider.ensureOpen("t1", AGENT);
    page.set("https://www.linkedin.com/feed");
    await provider.recordNavigate("t1", "https://www.linkedin.com/feed");
    await drain();
    expect(persisted.length).toBe(1); // first authenticated nav persists
    expect((persisted[0] as { cookies: { name: string }[] }).cookies[0]?.name).toBe("li_at");

    // A second nav within the interval is throttled — no extra persist.
    await provider.recordNavigate("t1", "https://www.linkedin.com/feed");
    await drain();
    expect(persisted.length).toBe(1);

    // After the interval elapses, the next nav persists again.
    now += 20_000;
    await provider.recordNavigate("t1", "https://www.linkedin.com/messaging");
    await drain();
    expect(persisted.length).toBe(2);
  });

  it("FORCES a persist on take-over end (login just completed) and persists NOTHING during the window", async () => {
    const page = fakePage();
    const sink = createInMemoryBrowserArtifactSink();
    const persisted: unknown[] = [];
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: sink,
      clock: () => 5_000_000,
      persistence: { persist: (s) => void persisted.push(s) }
    });

    await provider.ensureOpen("t2", AGENT);
    page.set("https://www.linkedin.com/login", "Please enter your password");
    await provider.recordNavigate("t2", "https://www.linkedin.com/login");
    await drain();
    const beforeTakeover = persisted.length;

    await provider.startTakeover("t2", { actor: "user", reason: "login" });
    // No agent capture happens during the window, so nothing is persisted.
    await drain();
    expect(persisted.length).toBe(beforeTakeover);

    // Resume: the login just completed → a forced snapshot lands.
    await provider.endTakeover("t2", { reason: "user resumed" });
    await drain();
    expect(persisted.length).toBe(beforeTakeover + 1);
  });

  it("FORCES a persist on session close", async () => {
    const page = fakePage();
    const sink = createInMemoryBrowserArtifactSink();
    const persisted: unknown[] = [];
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: sink,
      clock: () => 7_000_000,
      persistence: { persist: (s) => void persisted.push(s) }
    });
    await provider.ensureOpen("t3", AGENT);
    page.set("https://www.linkedin.com/feed");
    await provider.closeSession("t3");
    await drain();
    expect(persisted.length).toBeGreaterThanOrEqual(1);
  });

  it("does nothing when no persistence sink is configured", async () => {
    const page = fakePage();
    const sink = createInMemoryBrowserArtifactSink();
    const provider = createPlaywrightBrowserSessionProvider({ page, artifactSink: sink, clock: () => 0 });
    await provider.ensureOpen("t4", AGENT);
    page.set("https://example.com/");
    await expect(provider.recordNavigate("t4", "https://example.com/")).resolves.toBeDefined(); // no throw, no sink
  });
});

describe("detectLoginWall", () => {
  it("matches sign-in URL patterns", () => {
    expect(urlLooksLikeLogin("https://www.linkedin.com/login")).toBe(true);
    expect(urlLooksLikeLogin("https://accounts.google.com/o/oauth2/v2/auth")).toBe(true);
    expect(urlLooksLikeLogin("https://example.com/checkpoint/lg/login-submit")).toBe(true);
    expect(urlLooksLikeLogin("https://news.ycombinator.com/")).toBe(false);
  });

  it("matches on credential-prompt page text even when the URL is clean", () => {
    const r = detectLoginWall({ url: "https://portal.example.com/home", textPreview: "Please verify your identity" });
    expect(r.detected).toBe(true);
    if (r.detected) expect(r.contentDetectors.length).toBeGreaterThan(0);
  });

  it("does not detect on a normal page", () => {
    expect(detectLoginWall({ url: "https://news.ycombinator.com/", textPreview: "Top stories" }).detected).toBe(false);
  });
});
