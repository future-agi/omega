import { describe, expect, it } from "vitest";
import { createAgentProcessRef, createInMemoryBrowserArtifactSink } from "@omega/core";
import { createPlaywrightBrowserSessionProvider, type BrowserPageSource } from "./session-provider.js";

const AGENT = createAgentProcessRef({ id: "browser-concurrency-agent" });

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fakePage(): BrowserPageSource & {
  readonly binds: string[];
  lockCalls: number;
  unlockCalls: number;
  unlockAgentInputImpl?: () => void;
  stopScreencastImpl?: () => Promise<void>;
  storageStateImpl?: () => Promise<{ cookies: unknown[]; origins: unknown[] } | undefined>;
} {
  const page = {
    binds: [] as string[],
    lockCalls: 0,
    unlockCalls: 0,
    unlockAgentInputImpl: undefined as (() => void) | undefined,
    stopScreencastImpl: undefined as (() => Promise<void>) | undefined,
    storageStateImpl: undefined as (() => Promise<{ cookies: unknown[]; origins: unknown[] } | undefined>) | undefined,
    hasPage: () => true,
    currentUrl: () => "https://example.test/login",
    capturePng: async () => ({ bytes: new TextEncoder().encode("png"), totalBytes: 3, truncated: false }),
    pageText: async () => "Sign in",
    pageTitle: async () => "Sign in",
    storageState: async () => page.storageStateImpl?.() ?? { cookies: [], origins: [] },
    bindSession(sessionId: string) {
      page.binds.push(sessionId);
    },
    lockAgentInput() {
      page.lockCalls += 1;
    },
    unlockAgentInput() {
      page.unlockCalls += 1;
      page.unlockAgentInputImpl?.();
    },
    canScreencast: () => true,
    startScreencast: async () => undefined,
    stopScreencast: async () => page.stopScreencastImpl?.()
  };
  return page;
}

async function openSessions(
  provider: ReturnType<typeof createPlaywrightBrowserSessionProvider>,
  ...sessionIds: string[]
): Promise<void> {
  for (const sessionId of sessionIds) await provider.ensureOpen(sessionId, AGENT);
}

function exactLease(state: { readonly leaseId?: string; readonly generation?: number }): {
  readonly leaseId: string;
  readonly generation: number;
} {
  if (state.leaseId === undefined || state.generation === undefined) {
    throw new Error("takeover did not return its lease identity");
  }
  return { leaseId: state.leaseId, generation: state.generation };
}

describe("PlaywrightBrowserSessionProvider - bounded takeover concurrency", () => {
  it("drives a session of another browser inside a drive, and still refuses a second session of the same one", async () => {
    const make = () => createPlaywrightBrowserSessionProvider({ page: fakePage(), artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    const first = make();
    const second = make();
    await openSessions(first, "session-a", "session-b");
    await openSessions(second, "session-b");
    await first.withSession("session-a", async () => {
      await expect(second.withSession("session-b", async () => {
        await expect(first.withSession("session-b", async () => "bound")).rejects.toMatchObject({ code: "invalid_input" });
        return first.withSession("session-a", async () => "joined");
      })).resolves.toBe("joined");
    });
  });

  it("rejects foreign drive/takeover/end before callback or bind, then admits the session after handback", async () => {
    const page = fakePage();
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 0
    });
    await openSessions(provider, "session-a", "session-b");
    await provider.startTakeover("session-a", { actor: "user", reason: "login" });
    page.binds.splice(0);

    let callbackCalled = false;
    await expect(
      provider.withSession("session-b", async () => {
        callbackCalled = true;
      })
    ).rejects.toMatchObject({
      code: "browser_busy",
      details: { reason: "human_takeover_active", retryable: true }
    });
    await expect(provider.startTakeover("session-b", { actor: "user" })).rejects.toMatchObject({ code: "browser_busy" });
    await expect(provider.endTakeover("session-b")).rejects.toMatchObject({ code: "browser_busy" });
    await expect(provider.recordAction("session-b", { action: "click" })).rejects.toMatchObject({ code: "browser_busy" });
    expect(callbackCalled).toBe(false);
    expect(page.binds).not.toContain("session-b");
    expect(page.lockCalls).toBe(1);
    expect(page.unlockCalls).toBe(0);

    await provider.endTakeover("session-a", { reason: "done" });
    await expect(
      provider.withSession("session-b", async () => {
        callbackCalled = true;
        return "driven";
      })
    ).resolves.toBe("driven");
    expect(callbackCalled).toBe(true);
    expect(page.binds).toContain("session-b");
    expect(page.unlockCalls).toBe(1);
  });

  it("keeps foreign sessions busy through pending stream teardown and durable persistence", async () => {
    const page = fakePage();
    const stopStarted = deferred();
    const releaseStop = deferred();
    page.stopScreencastImpl = async () => {
      stopStarted.resolve();
      await releaseStop.promise;
    };
    const persistStarted = deferred();
    const releasePersist = deferred();
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 0,
      persistence: {
        persist: async () => {
          persistStarted.resolve();
          await releasePersist.promise;
        }
      }
    });
    await openSessions(provider, "session-a", "session-b");
    await provider.startTakeover("session-a", { actor: "user", reason: "login" });
    await provider.subscribeTakeoverFrames("session-a", () => undefined);

    const handback = provider.endTakeover("session-a", { reason: "done" });
    await stopStarted.promise;
    await expect(provider.withSession("session-b", async () => "raw-called")).rejects.toMatchObject({ code: "browser_busy" });

    releaseStop.resolve();
    await persistStarted.promise;
    await expect(provider.withSession("session-b", async () => "raw-called")).rejects.toMatchObject({ code: "browser_busy" });

    releasePersist.resolve();
    await handback;
    await expect(provider.withSession("session-b", async () => "available")).resolves.toBe("available");
  });

  it("rechecks ownership after the drive tail and rejects a foreign drive queued behind takeover start", async () => {
    const page = fakePage();
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 0
    });
    await openSessions(provider, "blocker", "session-a", "session-b");
    page.binds.splice(0);
    const blockerStarted = deferred();
    const releaseBlocker = deferred();
    const blocker = provider.withSession("blocker", async () => {
      blockerStarted.resolve();
      await releaseBlocker.promise;
    });
    await blockerStarted.promise;

    const takeover = provider.startTakeover("session-a", { actor: "user", reason: "login" });
    let callbackCalled = false;
    const foreignDrive = provider.withSession("session-b", async () => {
      callbackCalled = true;
    });
    releaseBlocker.resolve();

    await blocker;
    await takeover;
    await expect(foreignDrive).rejects.toMatchObject({ code: "browser_busy" });
    expect(callbackCalled).toBe(false);
    expect(page.binds).toEqual(["blocker", "session-a"]);
    await provider.endTakeover("session-a");
  });

  it("rolls back the lease and raw lock when takeover start fails", async () => {
    const page = fakePage();
    const containerCalls: string[] = [];
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 0,
      takeoverContainer: {
        provision(sessionId) {
          containerCalls.push(`provision:${sessionId}`);
          throw new Error("provision failed");
        },
        release(sessionId) {
          containerCalls.push(`release:${sessionId}`);
        }
      }
    });
    await openSessions(provider, "session-a", "session-b");

    await expect(provider.startTakeover("session-a", { actor: "user" })).rejects.toThrow("provision failed");
    expect(provider.isObservationSuspended("session-a")).toBe(false);
    expect(page.lockCalls).toBe(1);
    expect(page.unlockCalls).toBe(1);
    expect(containerCalls).toEqual(["provision:session-a", "release:session-a"]);
    await expect(provider.withSession("session-b", async () => "available")).resolves.toBe("available");
  });

  it("does not strand provider-wide exclusivity when start rollback hooks also fail", async () => {
    const page = fakePage();
    page.unlockAgentInputImpl = () => {
      throw new Error("unlock rollback failed");
    };
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      takeoverContainer: {
        provision: () => {
          throw new Error("provision failed");
        },
        release: () => {
          throw new Error("container rollback failed");
        }
      }
    });
    await openSessions(provider, "session-a", "session-b");

    await expect(provider.startTakeover("session-a", { actor: "user" })).rejects.toThrow("provision failed");
    expect(provider.isObservationSuspended("session-a")).toBe(false);
    await expect(provider.withSession("session-b", async () => "available")).resolves.toBe("available");
  });

  it("requires the exact actor, conversation, lease, and generation for handback", async () => {
    const page = fakePage();
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 0,
      idFactory: (prefix) => `${prefix}-opaque`
    });
    await openSessions(provider, "session-a");
    provider.registerSessionLabel("session-a", "Conversation A", "conversation-a");

    await expect(provider.startTakeover("session-a", {
      actor: "account-a",
      conversationId: "conversation-b"
    })).rejects.toMatchObject({ code: "invalid_input" });
    const started = await provider.startTakeover("session-a", { actor: "account-a" });
    expect(started).toMatchObject({
      leaseId: "brlease-opaque",
      generation: 1,
      conversationId: "conversation-a"
    });
    const lease = exactLease(started);

    for (const incomplete of [
      { conversationId: "conversation-a", leaseId: lease.leaseId, generation: lease.generation },
      { actor: "account-a", leaseId: lease.leaseId, generation: lease.generation },
      { actor: "account-a", conversationId: "conversation-a", generation: lease.generation },
      { actor: "account-a", conversationId: "conversation-a", leaseId: lease.leaseId }
    ]) {
      await expect(provider.endTakeover("session-a", incomplete)).rejects.toMatchObject({ code: "takeover_not_active" });
      expect(provider.isObservationSuspended("session-a")).toBe(true);
    }

    for (const mismatch of [
      { actor: "account-b", conversationId: "conversation-a", leaseId: lease.leaseId, generation: lease.generation },
      { actor: "account-a", conversationId: "conversation-b", leaseId: lease.leaseId, generation: lease.generation },
      { actor: "account-a", conversationId: "conversation-a", leaseId: "stale-lease", generation: lease.generation },
      { actor: "account-a", conversationId: "conversation-a", leaseId: lease.leaseId, generation: 99 }
    ]) {
      await expect(provider.endTakeover("session-a", mismatch)).rejects.toMatchObject({ code: "takeover_not_active" });
      expect(provider.isObservationSuspended("session-a")).toBe(true);
    }

    await expect(provider.endTakeover("session-a", {
      actor: "account-a",
      conversationId: "conversation-a",
      leaseId: lease.leaseId,
      generation: lease.generation
    })).resolves.toMatchObject({ leaseId: lease.leaseId, generation: 1, conversationId: "conversation-a" });
  });

  it("extends an exact lease heartbeat and reclaims it provider-wide after the absolute TTL", async () => {
    let now = 0;
    const page = fakePage();
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => now,
      takeoverLeaseTtlMs: 1_000,
      takeoverLeaseHeartbeatMs: 250
    });
    await openSessions(provider, "session-a", "session-b");

    const first = await provider.startTakeover("session-a", { actor: "account-a", conversationId: "conversation-a" });
    const firstLease = exactLease(first);
    expect(firstLease.leaseId).toMatch(/^brlease_[A-Za-z0-9_-]{32}$/u);
    expect(first.expiresAt).toBe(new Date(1_000).toISOString());
    now = 800;
    const heartbeat = provider.heartbeatTakeover("session-a", {
      conversationId: "conversation-a",
      leaseId: firstLease.leaseId,
      generation: firstLease.generation
    });
    expect(heartbeat.expiresAt).toBe(new Date(1_800).toISOString());

    now = 1_001;
    expect(provider.canStreamTakeover("session-a")).toBe(true);
    await expect(provider.withSession("session-b", async () => "blocked")).rejects.toMatchObject({ code: "browser_busy" });

    now = 1_801;
    expect(provider.canStreamTakeover("session-a")).toBe(false);
    expect(provider.isObservationSuspended("session-a")).toBe(false);
    await expect(provider.withSession("session-b", async () => "reclaimed")).resolves.toBe("reclaimed");
    expect(page.unlockCalls).toBe(1);
    expect((await provider.events("session-a")).at(-1)).toMatchObject({
      kind: "takeover.ended",
      data: { leaseId: first.leaseId, generation: first.generation, partial: true, handbackError: "lease_expired" }
    });

    const second = await provider.startTakeover("session-b", { actor: "account-a", conversationId: "conversation-b" });
    const secondLease = exactLease(second);
    expect(second.generation).toBe(2);
    expect(second.leaseId).not.toBe(first.leaseId);
    await provider.endTakeover("session-b", {
      actor: "account-a",
      conversationId: "conversation-b",
      leaseId: secondLease.leaseId,
      generation: secondLease.generation
    });
  });

  it("fences input and releases the lease with an honest partial receipt when handback cleanup fails", async () => {
    const page = fakePage();
    page.unlockAgentInputImpl = () => {
      throw Object.assign(new Error("sensitive unlock detail"), { code: "unlock_io" });
    };
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 0,
      persistence: {
        persist: async () => {
          throw Object.assign(new Error("sensitive persistence detail"), { code: "sink_down" });
        }
      },
      takeoverContainer: {
        provision: () => undefined,
        release: () => {
          throw Object.assign(new Error("sensitive container detail"), { code: "container_down" });
        }
      }
    });
    await openSessions(provider, "session-a", "session-b");
    const started = await provider.startTakeover("session-a", { actor: "account-a", conversationId: "conversation-a" });
    const lease = exactLease(started);

    const receipt = await provider.endTakeover("session-a", {
      actor: "account-a",
      conversationId: "conversation-a",
      leaseId: lease.leaseId,
      generation: lease.generation
    });
    expect(receipt).toMatchObject({
      leaseId: started.leaseId,
      generation: started.generation,
      storageStateCaptured: true,
      storageStatePersisted: false,
      partial: true
    });
    expect(receipt.handbackError).toContain("storage_state_handback_failed");
    expect(receipt.handbackError).toContain("unlock_failed");
    expect(receipt.handbackError).toContain("container_release_failed");
    expect(receipt.handbackError).not.toContain("sensitive");
    expect(provider.isObservationSuspended("session-a")).toBe(false);
    await expect(provider.dispatchTakeoverInput("session-a", { type: "key", keyAction: "char", text: "x" }))
      .rejects.toMatchObject({ code: "takeover_not_active" });
    await expect(provider.withSession("session-b", async () => "available")).resolves.toBe("available");
  });

  it("still releases the lease when storage-state capture itself fails", async () => {
    const page = fakePage();
    page.storageStateImpl = async () => {
      throw Object.assign(new Error("secret storage capture detail"), { code: "storage_capture_down" });
    };
    const provider = createPlaywrightBrowserSessionProvider({
      page,
      artifactSink: createInMemoryBrowserArtifactSink(),
      clock: () => 0,
      persistence: {
        persist: async () => undefined
      }
    });
    await openSessions(provider, "session-a", "session-b");
    const started = await provider.startTakeover("session-a", { actor: "account-a", conversationId: "conversation-a" });
    const lease = exactLease(started);

    const receipt = await provider.endTakeover("session-a", {
      actor: "account-a",
      conversationId: "conversation-a",
      leaseId: lease.leaseId,
      generation: lease.generation
    });

    expect(receipt).toMatchObject({
      leaseId: started.leaseId,
      generation: started.generation,
      storageStateCaptured: false,
      storageStatePersisted: false,
      partial: true
    });
    expect(receipt.handbackError).toContain("storage_state_handback_failed");
    expect(receipt.handbackError).toContain("storage_capture_down");
    expect(receipt.handbackError).not.toContain("secret");
    expect(page.unlockCalls).toBe(1);
    expect(provider.isObservationSuspended("session-a")).toBe(false);
    await expect(provider.withSession("session-b", async () => "available")).resolves.toBe("available");
  });
});
