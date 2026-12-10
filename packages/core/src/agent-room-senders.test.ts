import { describe, expect, it } from "vitest";
import { createAgentRoom } from "./agent-room.js";
import type { InteractionParticipant } from "./interaction-room.js";

/** Several senders talking at once in one room: every message reaches exactly its audience, nobody hears themselves. */
const member = (id: string, canHear = true): InteractionParticipant => ({
  id, kind: "agent", displayName: id, permissions: { canSpeak: true, canHear, canAddress: true }
});

describe("agent room with interleaved senders", () => {
  it("5 senders each send 4 broadcasts and 4 directed messages: the delivery log and handlers agree exactly", async () => {
    const ids = ["a", "b", "c", "d", "e"];
    const heard: Array<{ from: string; to: string; body: unknown }> = [];
    const room = createAgentRoom({ participants: ids.map((id) => member(id)), onDeliver: (_f, from, to, message) => { heard.push({ from, to, body: JSON.stringify(message) }); } });
    await Promise.all(ids.map(async (from, s) => {
      for (let k = 0; k < 4; k++) {
        await Promise.resolve();
        room.broadcast(from, `b-${from}-${k}`);
        room.sendTo(from, [ids[(s + 1) % 5]!], `d-${from}-${k}`);
      }
    }));
    const broadcasts = heard.filter((h) => String(h.body).includes("\"b-"));
    const directed = heard.filter((h) => String(h.body).includes("\"d-"));
    expect(broadcasts).toHaveLength(5 * 4 * 4);
    expect(directed).toHaveLength(5 * 4);
    for (const h of heard) expect(h.to).not.toBe(h.from);
    for (const h of directed) expect(h.to).toBe(ids[(ids.indexOf(h.from) + 1) % 5]);
    for (const h of broadcasts) expect(String(h.body)).toContain(`b-${h.from}-`);
    const log = room.deliveryLog().filter((e) => e.status === "delivered");
    expect(log).toHaveLength(heard.length);
    expect(new Set(log.map((e) => e.deliveryId)).size).toBe(log.length);
  });

  it("a member who may not hear is skipped by broadcasts and never receives a directed message", () => {
    const heard: string[] = [];
    const room = createAgentRoom({ participants: [member("a"), member("deaf", false), member("c")], onDeliver: (_f, _from, to) => { heard.push(to); } });
    room.broadcast("a", "hi");
    expect(heard).toEqual(["c"]);
    room.sendTo("a", ["deaf"], "psst");
    expect(heard).not.toContain("deaf");
    expect(room.deliveryLog().some((e) => e.toId === "deaf" && e.status === "blocked")).toBe(true);
  });
});
