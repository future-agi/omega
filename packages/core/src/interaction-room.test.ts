/**
 * Interaction Room tests  (omega-interaction-room/v0)
 *
 * Falsifiable controls:
 *  - N humans + M agents join; BROADCAST reaches all who canHear (not sender).
 *  - DIRECTED reaches ONLY its addressees.
 *  - Sender without canSpeak is BLOCKED (fail-closed).
 *  - Participant without canHear never receives.
 *  - Addressing a non-canAddress target is blocked.
 *  - Floor arbitration: two contenders → one holds, one queues; release is FIFO.
 *  - Humans and agents arbitrate equally.
 *  - Four configs (1:1, 1:N, N:1, N:M) route correctly.
 *  - Deterministic under injected clock + idGen.
 */

import { describe, it, expect } from "vitest";
import {
  createInteractionRoom,
  OMEGA_INTERACTION_ROOM_PROTOCOL,
} from "./interaction-room.js";
import type {
  InteractionParticipant,
  InteractionPermissions,
  RouteOptions,
} from "./interaction-room.js";
import type { SemanticMediaFrame } from "./semantic-media-plane.js";
import { OMEGA_SEMANTIC_MEDIA_PROTOCOL } from "./semantic-media-plane.js";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Full-permission participant */
function makeParticipant(
  id: string,
  kind: InteractionParticipant["kind"],
  overrides?: Partial<InteractionPermissions>
): InteractionParticipant {
  return {
    id,
    kind,
    displayName: id,
    permissions: {
      canSpeak: true,
      canHear: true,
      canAddress: true,
      ...overrides,
    },
  };
}

/** Minimal valid SemanticMediaFrame */
function makeFrame(frameId: string): SemanticMediaFrame {
  return {
    protocol: OMEGA_SEMANTIC_MEDIA_PROTOCOL,
    frameId,
    timestampMs: 1000,
    turnSignal: "start",
    fidelity: "semantic",
    partialTranscript: "hello",
  };
}

/** Deterministic room: fixed clock + incrementing ids */
function makeRoom(
  initialParticipants?: readonly InteractionParticipant[],
  onDeliver?: InteractionParticipant["permissions"] extends never ? never : Parameters<typeof createInteractionRoom>[0]["onDeliver"]
) {
  let seq = 0;
  return createInteractionRoom({
    sessionId: "room-test",
    clock: () => 42000,
    idGen: () => `d${++seq}`,
    participants: initialParticipants,
    onDeliver,
  });
}

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

describe("OMEGA_INTERACTION_ROOM_PROTOCOL", () => {
  it("is the expected /vN string", () => {
    expect(OMEGA_INTERACTION_ROOM_PROTOCOL).toBe("omega-interaction-room/v0");
  });
});

// ---------------------------------------------------------------------------
// join / leave / participants
// ---------------------------------------------------------------------------

describe("join / leave / participants", () => {
  it("starts empty when no seed participants are given", () => {
    const room = makeRoom();
    expect(room.participants()).toHaveLength(0);
  });

  it("accepts seed participants via options", () => {
    const p1 = makeParticipant("h1", "human");
    const room = makeRoom([p1]);
    expect(room.participants()).toHaveLength(1);
    expect(room.participants()[0]?.id).toBe("h1");
  });

  it("join adds a participant", () => {
    const room = makeRoom();
    room.join(makeParticipant("a1", "agent"));
    expect(room.participants()).toHaveLength(1);
  });

  it("join throws for duplicate id", () => {
    const room = makeRoom([makeParticipant("h1", "human")]);
    expect(() => room.join(makeParticipant("h1", "agent"))).toThrow(/"h1"/);
  });

  it("leave removes a participant (no-op for unknown id)", () => {
    const room = makeRoom([makeParticipant("h1", "human")]);
    room.leave("h1");
    expect(room.participants()).toHaveLength(0);
    expect(() => room.leave("nobody")).not.toThrow();
  });

  it("participants() preserves insertion order", () => {
    const room = makeRoom();
    room.join(makeParticipant("h1", "human"));
    room.join(makeParticipant("a1", "agent"));
    room.join(makeParticipant("h2", "human"));
    const ids = room.participants().map((p) => p.id);
    expect(ids).toEqual(["h1", "a1", "h2"]);
  });
});

// ---------------------------------------------------------------------------
// BROADCAST routing
// ---------------------------------------------------------------------------

describe("BROADCAST routing", () => {
  it("delivers to all canHear participants except the sender", () => {
    const h1 = makeParticipant("h1", "human");
    const h2 = makeParticipant("h2", "human");
    const a1 = makeParticipant("a1", "agent");
    const room = makeRoom([h1, h2, a1]);
    const frame = makeFrame("f1");

    const result = room.route(frame, "h1");

    // h2 and a1 should receive; h1 (sender) excluded.
    expect(result.deliveredCount).toBe(2);
    expect(result.blockedCount).toBe(0);
    const recipients = result.traces
      .filter((t) => t.status === "delivered")
      .map((t) => t.toId);
    expect(recipients).toContain("h2");
    expect(recipients).toContain("a1");
    expect(recipients).not.toContain("h1");
  });

  it("skips participants who cannot hear (broadcast)", () => {
    const h1 = makeParticipant("h1", "human");
    const deaf = makeParticipant("a1", "agent", { canHear: false });
    const h2 = makeParticipant("h2", "human");
    const room = makeRoom([h1, deaf, h2]);

    const result = room.route(makeFrame("f1"), "h1");

    expect(result.deliveredCount).toBe(1); // only h2
    expect(result.blockedCount).toBe(1);   // a1 blocked
    const blocked = result.traces.find((t) => t.toId === "a1");
    expect(blocked?.status).toBe("blocked");
    expect(blocked?.blockReason).toBe("recipient_cannot_hear");
  });

  it("blocked participant does not appear in canHear list", () => {
    const h1 = makeParticipant("h1", "human");
    const deaf = makeParticipant("deaf", "agent", { canHear: false });
    const room = makeRoom([h1, deaf]);
    const result = room.route(makeFrame("f1"), "h1");
    const delivered = result.traces
      .filter((t) => t.status === "delivered")
      .map((t) => t.toId);
    expect(delivered).not.toContain("deaf");
  });

  it("records traces in the delivery log", () => {
    const room = makeRoom([
      makeParticipant("h1", "human"),
      makeParticipant("a1", "agent"),
    ]);
    room.route(makeFrame("f2"), "h1");
    expect(room.deliveryLog().length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// DIRECTED routing
// ---------------------------------------------------------------------------

describe("DIRECTED routing", () => {
  it("delivers only to named addressees", () => {
    const h1 = makeParticipant("h1", "human");
    const h2 = makeParticipant("h2", "human");
    const a1 = makeParticipant("a1", "agent");
    const room = makeRoom([h1, h2, a1]);

    const opts: RouteOptions = { addresseeIds: ["a1"] };
    const result = room.route(makeFrame("f1"), "h1", opts);

    expect(result.deliveredCount).toBe(1);
    expect(result.traces[0]?.toId).toBe("a1");
    expect(result.traces[0]?.status).toBe("delivered");
    // h2 was NOT addressed → no trace for h2
    expect(result.traces.some((t) => t.toId === "h2")).toBe(false);
  });

  it("blocks delivery to a participant without canAddress", () => {
    const h1 = makeParticipant("h1", "human");
    const unaddressable = makeParticipant("a1", "agent", { canAddress: false });
    const room = makeRoom([h1, unaddressable]);

    const result = room.route(makeFrame("f1"), "h1", {
      addresseeIds: ["a1"],
    });

    expect(result.deliveredCount).toBe(0);
    expect(result.blockedCount).toBe(1);
    expect(result.traces[0]?.blockReason).toBe("recipient_cannot_be_addressed");
  });

  it("blocks directed delivery to a participant who cannot hear", () => {
    const h1 = makeParticipant("h1", "human");
    const deaf = makeParticipant("deaf", "agent", {
      canAddress: true,
      canHear: false,
    });
    const room = makeRoom([h1, deaf]);

    const result = room.route(makeFrame("f1"), "h1", {
      addresseeIds: ["deaf"],
    });

    expect(result.deliveredCount).toBe(0);
    expect(result.blockedCount).toBe(1);
    expect(result.traces[0]?.blockReason).toBe("recipient_cannot_hear");
  });

  it("blocks addressed participant not in the room", () => {
    const h1 = makeParticipant("h1", "human");
    const room = makeRoom([h1]);

    const result = room.route(makeFrame("f1"), "h1", {
      addresseeIds: ["phantom"],
    });

    expect(result.deliveredCount).toBe(0);
    expect(result.blockedCount).toBe(1);
    expect(result.traces[0]?.blockReason).toBe("recipient_not_in_room");
  });
});

// ---------------------------------------------------------------------------
// FAIL-CLOSED: sender without canSpeak is blocked
// ---------------------------------------------------------------------------

describe("fail-closed: sender without canSpeak", () => {
  it("blocks ALL deliveries when sender lacks canSpeak (broadcast)", () => {
    const mute = makeParticipant("mute", "human", { canSpeak: false });
    const a1 = makeParticipant("a1", "agent");
    const room = makeRoom([mute, a1]);

    const result = room.route(makeFrame("f1"), "mute");

    expect(result.deliveredCount).toBe(0);
    expect(result.blockedCount).toBeGreaterThan(0);
    result.traces.forEach((t) => {
      expect(t.status).toBe("blocked");
      expect(t.blockReason).toBe("sender_cannot_speak");
    });
  });

  it("blocks ALL deliveries when sender lacks canSpeak (directed)", () => {
    const mute = makeParticipant("mute", "human", { canSpeak: false });
    const a1 = makeParticipant("a1", "agent");
    const room = makeRoom([mute, a1]);

    const result = room.route(makeFrame("f1"), "mute", { addresseeIds: ["a1"] });

    expect(result.deliveredCount).toBe(0);
    result.traces.forEach((t) => {
      expect(t.blockReason).toBe("sender_cannot_speak");
    });
  });

  it("throws when sender is not in the room", () => {
    const room = makeRoom([makeParticipant("h1", "human")]);
    expect(() => room.route(makeFrame("f1"), "ghost")).toThrow(/"ghost"/);
  });
});

// ---------------------------------------------------------------------------
// Floor arbitration
// ---------------------------------------------------------------------------

describe("floor arbitration", () => {
  it("grants floor immediately when no one holds it", () => {
    const room = makeRoom([makeParticipant("h1", "human")]);
    const state = room.requestFloor("h1");
    expect(state.holderId).toBe("h1");
    expect(state.queue).toHaveLength(0);
  });

  it("queues the second requester (one holder at a time)", () => {
    const room = makeRoom([
      makeParticipant("h1", "human"),
      makeParticipant("a1", "agent"),
    ]);
    room.requestFloor("h1");
    const state = room.requestFloor("a1");

    expect(state.holderId).toBe("h1"); // h1 still holds
    expect(state.queue).toEqual(["a1"]); // a1 waiting
  });

  it("release passes floor to next waiter deterministically (FIFO)", () => {
    const room = makeRoom([
      makeParticipant("h1", "human"),
      makeParticipant("a1", "agent"),
      makeParticipant("h2", "human"),
    ]);
    room.requestFloor("h1");
    room.requestFloor("a1");
    room.requestFloor("h2");

    // Queue order: [a1, h2]
    expect(room.floorState().queue).toEqual(["a1", "h2"]);

    // h1 releases
    const s1 = room.releaseFloor("h1");
    expect(s1.holderId).toBe("a1");
    expect(s1.queue).toEqual(["h2"]);

    // a1 releases
    const s2 = room.releaseFloor("a1");
    expect(s2.holderId).toBe("h2");
    expect(s2.queue).toHaveLength(0);

    // h2 releases — floor is empty
    const s3 = room.releaseFloor("h2");
    expect(s3.holderId).toBeUndefined();
  });

  it("humans and agents contend equally (insertion order wins)", () => {
    const room = makeRoom([
      makeParticipant("a1", "agent"),
      makeParticipant("h1", "human"),
    ]);
    room.requestFloor("a1"); // agent first
    room.requestFloor("h1");

    expect(room.floorState().holderId).toBe("a1");
    expect(room.floorState().queue).toEqual(["h1"]);

    room.releaseFloor("a1");
    expect(room.floorState().holderId).toBe("h1");
  });

  it("no-op when requester already holds the floor", () => {
    const room = makeRoom([makeParticipant("h1", "human")]);
    room.requestFloor("h1");
    room.requestFloor("h1"); // second call — no-op
    expect(room.floorState().queue).toHaveLength(0);
    expect(room.floorState().holderId).toBe("h1");
  });

  it("no-op when requester is already in the queue", () => {
    const room = makeRoom([
      makeParticipant("h1", "human"),
      makeParticipant("a1", "agent"),
    ]);
    room.requestFloor("h1");
    room.requestFloor("a1");
    room.requestFloor("a1"); // duplicate — no-op
    expect(room.floorState().queue).toEqual(["a1"]);
  });

  it("releasing from queue (not holding) removes from queue", () => {
    const room = makeRoom([
      makeParticipant("h1", "human"),
      makeParticipant("a1", "agent"),
    ]);
    room.requestFloor("h1");
    room.requestFloor("a1");
    room.releaseFloor("a1"); // a1 was only queued
    expect(room.floorState().queue).toHaveLength(0);
    expect(room.floorState().holderId).toBe("h1");
  });

  it("leaving releases floor and promotes next waiter", () => {
    const room = makeRoom([
      makeParticipant("h1", "human"),
      makeParticipant("a1", "agent"),
    ]);
    room.requestFloor("h1");
    room.requestFloor("a1");
    room.leave("h1");
    expect(room.floorState().holderId).toBe("a1");
    expect(room.floorState().queue).toHaveLength(0);
  });

  it("throws requestFloor for participant not in room", () => {
    const room = makeRoom();
    expect(() => room.requestFloor("ghost")).toThrow(/"ghost"/);
  });

  it("throws releaseFloor for participant not in room", () => {
    const room = makeRoom();
    expect(() => room.releaseFloor("ghost")).toThrow(/"ghost"/);
  });
});

// ---------------------------------------------------------------------------
// Config matrix: 1:1, 1:N, N:1, N:M
// ---------------------------------------------------------------------------

describe("config matrix", () => {
  it("1 human ↔ 1 agent: bidirectional delivery", () => {
    const h = makeParticipant("h1", "human");
    const a = makeParticipant("a1", "agent");
    const room = makeRoom([h, a]);

    // human → agent
    const r1 = room.route(makeFrame("f-h"), "h1");
    expect(r1.deliveredCount).toBe(1);
    expect(r1.traces[0]?.toId).toBe("a1");

    // agent → human
    const r2 = room.route(makeFrame("f-a"), "a1");
    expect(r2.deliveredCount).toBe(1);
    expect(r2.traces[0]?.toId).toBe("h1");
  });

  it("1 human ↔ N agents: broadcast reaches all N agents", () => {
    const h = makeParticipant("h", "human");
    const agents = ["a1", "a2", "a3"].map((id) => makeParticipant(id, "agent"));
    const room = makeRoom([h, ...agents]);

    const result = room.route(makeFrame("f1"), "h");
    expect(result.deliveredCount).toBe(3);
    const ids = result.traces
      .filter((t) => t.status === "delivered")
      .map((t) => t.toId)
      .sort();
    expect(ids).toEqual(["a1", "a2", "a3"]);
  });

  it("N humans ↔ 1 agent: all N humans receive agent broadcast", () => {
    const humans = ["h1", "h2", "h3"].map((id) =>
      makeParticipant(id, "human")
    );
    const a = makeParticipant("a", "agent");
    const room = makeRoom([...humans, a]);

    const result = room.route(makeFrame("f1"), "a");
    expect(result.deliveredCount).toBe(3);
    const ids = result.traces
      .filter((t) => t.status === "delivered")
      .map((t) => t.toId)
      .sort();
    expect(ids).toEqual(["h1", "h2", "h3"]);
  });

  it("N humans ↔ M agents: each sender reaches all OTHER participants", () => {
    const humans = ["h1", "h2"].map((id) => makeParticipant(id, "human"));
    const agents = ["a1", "a2", "a3"].map((id) => makeParticipant(id, "agent"));
    const room = makeRoom([...humans, ...agents]);

    // h1 broadcasts → h2, a1, a2, a3 (4 recipients)
    const r1 = room.route(makeFrame("fh1"), "h1");
    expect(r1.deliveredCount).toBe(4);

    // a1 broadcasts → h1, h2, a2, a3 (4 recipients)
    const r2 = room.route(makeFrame("fa1"), "a1");
    expect(r2.deliveredCount).toBe(4);
  });

  it("N:M directed: human addresses specific agent subset only", () => {
    const humans = ["h1", "h2"].map((id) => makeParticipant(id, "human"));
    const agents = ["a1", "a2", "a3"].map((id) => makeParticipant(id, "agent"));
    const room = makeRoom([...humans, ...agents]);

    // h1 addresses only a2 and a3
    const result = room.route(makeFrame("fd"), "h1", {
      addresseeIds: ["a2", "a3"],
    });
    expect(result.deliveredCount).toBe(2);
    const ids = result.traces
      .filter((t) => t.status === "delivered")
      .map((t) => t.toId)
      .sort();
    expect(ids).toEqual(["a2", "a3"]);
    // h2 and a1 untouched
    expect(result.traces.some((t) => t.toId === "h2")).toBe(false);
    expect(result.traces.some((t) => t.toId === "a1")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// onDeliver callback
// ---------------------------------------------------------------------------

describe("onDeliver callback", () => {
  it("is called for every successful delivery", () => {
    const calls: string[] = [];
    const room = makeRoom(
      [makeParticipant("h1", "human"), makeParticipant("a1", "agent")],
      (_frame, _from, to) => {
        calls.push(to.id);
      }
    );
    room.route(makeFrame("f1"), "h1");
    expect(calls).toContain("a1");
  });

  it("is NOT called for blocked deliveries", () => {
    const calls: string[] = [];
    const mute = makeParticipant("mute", "human", { canSpeak: false });
    const a1 = makeParticipant("a1", "agent");
    const room = makeRoom([mute, a1], (_frame, _from, to) => {
      calls.push(to.id);
    });
    room.route(makeFrame("f1"), "mute");
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------

describe("determinism", () => {
  it("delivery ids are deterministic under injected idGen", () => {
    const room = makeRoom([
      makeParticipant("h1", "human"),
      makeParticipant("a1", "agent"),
    ]);
    room.route(makeFrame("f1"), "h1");
    const log = room.deliveryLog();
    expect(log[0]?.deliveryId).toBe("d1");
  });

  it("timestamps are pinned to injected clock", () => {
    const room = makeRoom([
      makeParticipant("h1", "human"),
      makeParticipant("a1", "agent"),
    ]);
    room.route(makeFrame("f1"), "h1");
    const log = room.deliveryLog();
    expect(log[0]?.timestampMs).toBe(42000);
  });

  it("sessionId is stable when injected", () => {
    const room = makeRoom();
    expect(room.sessionId).toBe("room-test");
  });

  it("protocol stamp is correct", () => {
    const room = makeRoom();
    expect(room.protocol).toBe("omega-interaction-room/v0");
  });
});

// ---------------------------------------------------------------------------
// Compose-only: no reimplementation of SemanticMediaFrame
// ---------------------------------------------------------------------------

describe("compose-only: SemanticMediaFrame passes through unchanged", () => {
  it("route result frame is identical to input frame (by reference)", () => {
    const room = makeRoom([
      makeParticipant("h1", "human"),
      makeParticipant("a1", "agent"),
    ]);
    const frame = makeFrame("ref-check");
    const result = room.route(frame, "h1");
    expect(result.frame).toBe(frame); // same object reference
  });
});
