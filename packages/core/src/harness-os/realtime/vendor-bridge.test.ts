import { describe, expect, it } from "vitest";

import { runRealtimeRoomConformance } from "./conformance.js";
import { OMEGA_REALTIME_ROOM_PROVIDER_PROTOCOL } from "./constants.js";
import { isRealtimeRoomError } from "./errors.js";
import { InMemoryRealtimeRoomProvider } from "./in-memory-provider.js";
import type { RealtimeRoomEventKind } from "./types.js";
import {
  DETERMINISTIC_VENDOR_BRIDGE_EVENT_KINDS,
  DeterministicVendorRoomBridge,
  applyVendorRoomSignal,
  createDeterministicVendorRoomBridge,
  runVendorBridgeConformance
} from "./vendor-bridge.js";
import type { RealtimeVendorRoomBridge } from "./vendor-bridge.js";

function counterIdFactory(): (prefix: string) => string {
  const counters = new Map<string, number>();
  return (prefix: string) => {
    const next = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, next);
    return `${prefix}-${next}`;
  };
}

function fixedClock(): () => number {
  let tick = 0;
  return () => Date.UTC(2026, 0, 1) + ++tick * 1000;
}

function referenceProvider(): InMemoryRealtimeRoomProvider {
  return new InMemoryRealtimeRoomProvider({ clock: fixedClock(), idFactory: counterIdFactory() });
}

describe("7C vendor bridge - reference conformance", () => {
  it("the shipped conformance path passes and yields the 19-event log", async () => {
    const provider = referenceProvider();
    const report = await runRealtimeRoomConformance(provider);

    expect(report.ok).toBe(true);
    expect(report.failedStep).toBeUndefined();

    const kinds = (await provider.events()).map((event) => event.kind);
    expect(kinds).toHaveLength(19);
    expect(kinds).toEqual(DETERMINISTIC_VENDOR_BRIDGE_EVENT_KINDS);
  });
});

describe("7C vendor bridge - deterministic scripted fake", () => {
  it("reproduces the exact conformance event log through applyVendorRoomSignal", async () => {
    const { bridge, provider, sessionId, expectedEventKinds } = createDeterministicVendorRoomBridge();
    const report = await runVendorBridgeConformance(bridge, provider);

    expect(report.ok).toBe(true);
    expect(report.failure).toBeUndefined();
    expect(report.sessionId).toBe(sessionId);
    expect(report.signalsApplied).toBe(18); // 18 signals; the redispatch signal emits 2 events -> 19
    expect(report.eventKinds).toHaveLength(19);
    expect(report.eventKinds).toEqual(expectedEventKinds);

    // Same kind sequence the shipped conformance path produces.
    const reference = referenceProvider();
    await runRealtimeRoomConformance(reference);
    expect(report.eventKinds).toEqual((await reference.events()).map((event) => event.kind));
  });

  it("drives a fully conformant session (passed close receipt + cross-checked counts)", async () => {
    const { bridge, provider, sessionId } = createDeterministicVendorRoomBridge();
    await runVendorBridgeConformance(bridge, provider);

    const session = await provider.getSession(sessionId);
    expect(session.status).toBe("closed");
    expect(session.closeReceipt?.status).toBe("passed");
    expect(session.summary).toMatchObject({
      participants: 2,
      activeParticipants: 1,
      tracks: 1,
      turns: 1,
      interruptions: 1,
      dataMessages: 1,
      jobs: 2
    });
    // The interruption receipt bound to the driven agent turn.
    expect(session.interruptions).toHaveLength(1);
    expect(session.interruptions[0]?.turnId).toBe("rtturn-1");
  });

  it("is deterministic: two driven sessions are byte-identical", async () => {
    const a = createDeterministicVendorRoomBridge();
    const b = createDeterministicVendorRoomBridge();
    await runVendorBridgeConformance(a.bridge, a.provider);
    await runVendorBridgeConformance(b.bridge, b.provider);
    expect(JSON.stringify(await b.provider.events(b.sessionId))).toBe(
      JSON.stringify(await a.provider.events(a.sessionId))
    );
  });
});

describe("7C vendor bridge - applyVendorRoomSignal", () => {
  it("returns the single emitted event for each mapped signal", async () => {
    const provider = referenceProvider();
    const created = await applyVendorRoomSignal(provider, "", { kind: "room.open", input: { sessionId: "s1", roomId: "r1" } });
    expect(created.kind).toBe("room.created");
    expect(created.sessionId).toBe("s1");

    const joined = await applyVendorRoomSignal(provider, "s1", {
      kind: "participant.join",
      input: { identity: "caller", participantId: "p1" }
    });
    expect(joined.kind).toBe("participant.joined");

    const data = await applyVendorRoomSignal(provider, "s1", {
      kind: "data",
      input: { fromParticipantId: "p1", topic: "chat", byteLength: 3 }
    });
    expect(data.kind).toBe("data.sent");
    expect(data.data.byteLength).toBe(3);
  });

  it("fails closed: a signal the provider rejects propagates the typed error", async () => {
    const provider = referenceProvider();
    await applyVendorRoomSignal(provider, "", { kind: "room.open", input: { sessionId: "s2" } });
    let thrown: unknown;
    try {
      await applyVendorRoomSignal(provider, "s2", { kind: "participant.leave", participantId: "ghost" });
    } catch (error) {
      thrown = error;
    }
    expect(isRealtimeRoomError(thrown)).toBe(true);
  });
});

describe("7C vendor bridge - runVendorBridgeConformance fail-closed", () => {
  it("reports a protocol mismatch instead of driving the provider", async () => {
    const provider = referenceProvider();
    const mismatched = {
      protocol: "not-a-realtime-room/v0",
      next: async () => undefined
    } as unknown as RealtimeVendorRoomBridge;

    const report = await runVendorBridgeConformance(mismatched, provider);
    expect(report.ok).toBe(false);
    expect(report.failure).toContain("protocol");
    expect(report.signalsApplied).toBe(0);
  });

  it("reports a failure when a scripted signal throws mid-stream", async () => {
    const provider = referenceProvider();
    const badScript = new DeterministicVendorRoomBridge([
      { kind: "room.open", input: { sessionId: "s3" } },
      // turn.end targets a turn that was never started -> turn_not_found.
      { kind: "turn.end", turnId: "missing-turn" }
    ]);
    const report = await runVendorBridgeConformance(badScript, provider);
    expect(report.ok).toBe(false);
    expect(report.failure).toBeDefined();
    expect(report.signalsApplied).toBe(1); // room.open applied; turn.end threw
  });

  it("honors the maxSignals safety cap", async () => {
    const { bridge, provider } = createDeterministicVendorRoomBridge();
    const report = await runVendorBridgeConformance(bridge, provider, { maxSignals: 3 });
    expect(report.ok).toBe(false);
    expect(report.failure).toContain("maxSignals");
  });

  it("shares the shipped provider protocol constant", () => {
    const { bridge } = createDeterministicVendorRoomBridge();
    expect(bridge.protocol).toBe(OMEGA_REALTIME_ROOM_PROVIDER_PROTOCOL);
    const kinds: readonly RealtimeRoomEventKind[] = DETERMINISTIC_VENDOR_BRIDGE_EVENT_KINDS;
    expect(kinds[0]).toBe("room.created");
  });
});
