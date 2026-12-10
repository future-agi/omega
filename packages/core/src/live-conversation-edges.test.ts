import { describe, expect, it } from "vitest";
import { createLiveConversation, type AgentTurnHandler, type LiveConversation, type LiveConversationEvent } from "./live-conversation.js";
import { createLoopbackRealtimeTransportPair } from "./realtime-transport.js";
import type { InteractionParticipant } from "./interaction-room.js";
import type { RealtimeTurnSignal } from "./realtime-turn-signals.js";

const perms = { canSpeak: true, canHear: true, canAddress: true };
const person = (id: string, kind: "human" | "agent" = "human"): InteractionParticipant => ({ id, kind, displayName: id, permissions: perms });
let tick = 1000;
let seq = 0;
const build = (agentTurn: AgentTurnHandler, extra: { humanEndpoint?: Parameters<typeof createLiveConversation>[0]["humanEndpoint"] } = {}) => {
  const [transport] = createLoopbackRealtimeTransportPair();
  return createLiveConversation({ transport, agentTurn, agentId: "A", participants: [person("A", "agent"), person("H1"), person("H2")], clock: () => ++tick, ...extra });
};
const say = (c: LiveConversation, from: string, text: string) => c.ingestSignal({ fromId: from, sequence: ++seq, signal: { kind: "transcript.partial", text, timestampMs: tick } as RealtimeTurnSignal });
const commit = (c: LiveConversation, from: string) => c.ingestSignal({ fromId: from, sequence: ++seq, signal: { kind: "manual.commit", timestampMs: tick } as RealtimeTurnSignal });
const types = (c: LiveConversation) => c.events().map((e) => e.type);
const of = <T extends LiveConversationEvent["type"]>(c: LiveConversation, t: T) => c.events().filter((e): e is Extract<LiveConversationEvent, { type: T }> => e.type === t);

describe("LiveConversation edges", () => {
  it("an agent handler that throws rolls the speculation back, surfaces endpoint_error and routes nothing", async () => {
    const c = build(() => { throw new Error("model exploded"); });
    await c.connect();
    await say(c, "H1", "hi");
    expect(of(c, "endpoint_error")).toHaveLength(1);
    expect(of(c, "speculation_rolled_back").map((e) => e.reason)).toEqual(["agent_turn_threw"]);
    await commit(c, "H1");
    await c.flush();
    expect(of(c, "endpoint_error")[0]).toMatchObject({ participantId: "A", error: "model exploded" });
    expect(types(c)).not.toContain("turn_committed");
  });

  it("close() while a non-speculative agent turn is in flight resolves without throwing and commits nothing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let calls = 0;
    const c = build(async (input) => { calls += 1; if (!input.speculative) await gate; return { text: "late" }; });
    await c.connect();
    await c.ingestSignal({ fromId: "H1", sequence: ++seq, signal: { kind: "transcript.final", text: "hello", timestampMs: tick } as RealtimeTurnSignal });
    const pending = commit(c, "H1");
    await new Promise((r) => setTimeout(r, 5));
    c.close();
    release();
    await expect(pending).resolves.toBeDefined();
    expect(calls).toBeGreaterThan(0);
    expect(types(c)).not.toContain("turn_committed");
  });

  it("a barge-in tells the transport to interrupt once, the late answer is never routed, and the original speaker can still speak after", async () => {
    let finish!: () => void;
    const slow = new Promise<void>((r) => { finish = r; });
    const routed: string[] = [];
    const [transport] = createLoopbackRealtimeTransportPair();
    let interrupts = 0;
    const real = transport.interrupt.bind(transport);
    transport.interrupt = (...args: Parameters<typeof real>) => { interrupts += 1; return real(...args); };
    let calls = 0;
    const c = createLiveConversation({
      transport, agentId: "A", participants: [person("A", "agent"), person("H1"), person("H2")], clock: () => ++tick,
      agentTurn: async () => { calls += 1; if (calls === 1) { await slow; return { text: "stale answer" }; } return { text: "fresh answer" }; },
      humanEndpoint: (id, frame) => { routed.push(JSON.stringify(frame)); void id; }
    });
    await c.connect();
    const first = say(c, "H1", "tell me about");
    await Promise.resolve();
    await c.ingestSignal({ fromId: "H2", sequence: ++seq, signal: { kind: "interruption", probability: 0.99, timestampMs: tick } as RealtimeTurnSignal });
    finish();
    await first;
    await c.flush();
    expect(interrupts).toBe(1);
    expect(types(c)).not.toContain("turn_committed");
    expect(routed.some((r) => r.includes("stale answer"))).toBe(false);
    await say(c, "H1", "again");
    await commit(c, "H1");
    await c.flush();
    expect(of(c, "turn_committed")).toHaveLength(1);
    expect(routed.some((r) => r.includes("fresh answer"))).toBe(true);
  });

  it("a human endpoint that throws is reported per participant and does not stop delivery to the other", async () => {
    const heard: string[] = [];
    const c = build(() => ({ text: "answer" }), { humanEndpoint: (id) => { if (id === "H1") throw new Error("H1 socket closed"); heard.push(id); } });
    await c.connect();
    await say(c, "H2", "question");
    await commit(c, "H2");
    await c.flush();
    expect(of(c, "endpoint_error").some((e) => e.participantId === "H1" && e.error === "H1 socket closed")).toBe(true);
    expect(heard).toContain("H2");
  });

  it("a signal from someone who is not in the room is not accepted and starts no speculation", async () => {
    const c = build(() => ({ text: "x" }));
    await c.connect();
    const result = await say(c, "ghost", "boo");
    expect(result.accepted).toBe(false);
    expect(result.droppedReason).toBe("not_in_room");
    expect(types(c)).not.toContain("speculation_begun");
    expect(of(c, "permission_blocked")[0]).toMatchObject({ speakerId: "ghost" });
  });

  it("a replayed sequence number is dropped and a lower one after a higher one is too", async () => {
    const c = build(() => ({ text: "x" }));
    await c.connect();
    const send = (n: number) => c.ingestSignal({ fromId: "H1", sequence: n, signal: { kind: "transcript.partial", text: `t${n}`, timestampMs: tick } as RealtimeTurnSignal });
    expect((await send(10)).accepted).toBe(true);
    expect((await send(10)).accepted).toBe(false);
    expect((await send(9)).accepted).toBe(false);
    expect((await send(11)).accepted).toBe(true);
    expect(of(c, "late_frame_dropped")).toHaveLength(2);
  });

  it("close() is safe twice and after close no turn is committed", async () => {
    const c = build(() => ({ text: "x" }));
    await c.connect();
    c.close();
    expect(() => c.close()).not.toThrow();
    expect((await say(c, "H1", "late")).droppedReason).toBe("conversation_closed");
    await commit(c, "H1");
    await c.flush();
    expect(types(c)).not.toContain("turn_committed");
  });

  it("turn indexes increase by one per committed turn", async () => {
    const c = build(({ input }) => ({ text: `re:${input}` }));
    await c.connect();
    for (const word of ["one", "two", "three"]) { await say(c, "H1", word); await commit(c, "H1"); await c.flush(); }
    expect(of(c, "turn_committed").map((e) => e.turnIndex)).toEqual([0, 1, 2]);
  });

  it("flush() waits for an async endpoint that is still delivering, not only for frames still queued", async () => {
    // A human endpoint that writes to a network: each delivery takes a while. The routed frame starts
    // draining at once, so by the time flush() is called the queue is empty but the delivery is in flight.
    const delivered: string[] = [];
    const c = build(({ input }) => ({ text: `re:${input}` }), {
      humanEndpoint: async (id, frame) => {
        await new Promise((r) => setTimeout(r, 40));
        delivered.push(`${id}:${frame.partialTranscript}`);
      }
    });
    await c.connect();
    await say(c, "H1", "where is order 88");
    await commit(c, "H1");
    await c.flush();
    expect(delivered.sort()).toEqual(["H1:re:where is order 88", "H2:re:where is order 88"]);
  });
});
