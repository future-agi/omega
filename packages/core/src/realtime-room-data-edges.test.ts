import { describe, expect, it } from "vitest";
import {
  OmegaRuntime, ProviderRegistry, createRealtimeRoomDataChannelAdapter, decodeRealtimeDataChannelOutgoingMessage, encodeRealtimeDataChannelCommand,
  type ModelProvider, type ModelRequest, type ModelResponse, type RealtimeRoomDataChannelAdapter, type RealtimeRoomLike
} from "./index.js";

class CountingModel implements ModelProvider {
  readonly id = "counting";
  readonly supports = ["text"] as const;
  readonly seen: string[] = [];
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.seen.push(JSON.stringify(request.messages.at(-1)?.content));
    return { content: "ok" };
  }
}
type Listener = (...args: unknown[]) => unknown;
/** A room that records who is listening and what was published. */
class Room {
  readonly published: Uint8Array[] = [];
  readonly listeners: Listener[] = []; // an array, like a real EventEmitter: attaching twice is visible
  readonly topics: Array<string | undefined> = [];
  readonly localParticipant = { publishData: async (data: Uint8Array, options?: { topic?: string }) => { this.published.push(data); this.topics.push(options?.topic); } };
  on(_e: string, l: Listener) { this.listeners.push(l); return this; }
  off(_e: string, l: Listener) { const i = this.listeners.indexOf(l); if (i >= 0) this.listeners.splice(i, 1); return this; }
  async emit(data: Uint8Array | string, identity: string | null = "caller", topic: string | undefined = "t") {
    await Promise.all([...this.listeners].map((l) => l(data, identity === null ? undefined : { identity }, "reliable", topic)));
  }
  messages() { return this.published.map((p) => decodeRealtimeDataChannelOutgoingMessage(p)); }
}
const setup = (extra: Partial<Parameters<typeof createRealtimeRoomDataChannelAdapter>[0]> = {}) => {
  const room = new Room();
  const model = new CountingModel();
  // The session is the caller's unless a test names another policy.
  const policy = extra.allowedParticipantIdentities ?? extra.authorizeParticipant ?? extra.allowAnyParticipant;
  const adapter: RealtimeRoomDataChannelAdapter = createRealtimeRoomDataChannelAdapter({
    room: room as unknown as RealtimeRoomLike, topic: "t",
    agent: { id: "a", name: "A", instructions: "i", model: "counting" },
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }),
    ...(policy === undefined ? { allowedParticipantIdentities: ["caller"] } : {}), ...extra
  }).start();
  return { room, model, adapter };
};
const cmd = (id: string, kind: "realtime.session.start" | "realtime.input.append" | "realtime.turn.commit", input?: string) =>
  encodeRealtimeDataChannelCommand({ id, kind, ...(input !== undefined ? { input } : {}) } as never);

describe("room data-channel adapter edges", () => {
  it("answers malformed payloads with a command error instead of throwing, and runs no turn", async () => {
    const { room, model } = setup();
    for (const bad of [new Uint8Array([0xff, 0xfe, 0x00]), "{not json", JSON.stringify({ command: { kind: "realtime.format.disk" } }), JSON.stringify([1, 2]), ""]) {
      await expect(room.emit(bad)).resolves.toBeUndefined();
    }
    expect(model.seen).toEqual([]);
    expect(room.messages().length).toBeGreaterThan(0);
    expect(room.messages().every((m) => m.kind !== "realtime.turn.result")).toBe(true);
  });

  it("start() twice attaches one listener, so one commit makes one turn; stop() detaches and stays stopped", async () => {
    const { room, model, adapter } = setup();
    adapter.start();
    expect(room.listeners.length).toBe(1);
    await room.emit(cmd("s", "realtime.session.start"));
    await room.emit(cmd("a", "realtime.input.append", "hello"));
    await room.emit(cmd("c", "realtime.turn.commit"));
    expect(model.seen).toHaveLength(1);
    adapter.stop();
    adapter.stop();
    expect(room.listeners.length).toBe(0);
    const before = room.published.length;
    await room.emit(cmd("late", "realtime.turn.commit"));
    expect(room.published.length).toBe(before);
  });

  it("ignores other topics, and a sender outside the allowlist, including one with no identity", async () => {
    const { room, model } = setup({ allowedParticipantIdentities: ["caller"] });
    await room.emit(cmd("s", "realtime.session.start"), "caller", "other-topic");
    expect(room.published.length, "other topic").toBe(0);
    await room.emit(cmd("s", "realtime.session.start"), "mallory");
    expect(room.published.length, "mallory").toBe(0);
    await room.emit(cmd("s", "realtime.session.start"), null);
    expect(room.published.length, "no identity").toBe(0);
    await room.emit(cmd("s", "realtime.session.start"), "caller");
    expect(room.published.length).toBeGreaterThan(0);
    expect(model.seen).toEqual([]);
  });

  it("an authorizer that rejects, resolves non-true or throws drops the data without rejecting the room listener", async () => {
    for (const authorizeParticipant of [async () => false, async () => "yes" as unknown as boolean, async () => { throw new Error("lookup down"); }]) {
      const { room } = setup({ authorizeParticipant });
      await expect(room.emit(cmd("s", "realtime.session.start"))).resolves.toBeUndefined();
      expect(room.published).toEqual([]);
    }
  });

  it("two sessions in the same room object do not see each other's answers when each is bound to its own topic", async () => {
    const room = new Room();
    const m1 = new CountingModel();
    const mk = (topic: string, model: CountingModel) => createRealtimeRoomDataChannelAdapter({
      room: room as unknown as RealtimeRoomLike, topic, agent: { id: topic, name: topic, instructions: "i", model: "counting" },
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }), allowedParticipantIdentities: ["caller"]
    }).start();
    const m2 = new CountingModel();
    mk("t1", m1); mk("t2", m2);
    await room.emit(cmd("s", "realtime.session.start"), "caller", "t1");
    await room.emit(cmd("a", "realtime.input.append", "only-for-t1"), "caller", "t1");
    await room.emit(cmd("c", "realtime.turn.commit"), "caller", "t1");
    expect(m1.seen).toHaveLength(1);
    expect(m2.seen).toEqual([]);
    expect(room.topics.length).toBeGreaterThan(0);
    expect(room.topics.every((t) => t === "t1")).toBe(true);
  });

  it("a commit with no appended input does not call the model with an empty turn", async () => {
    const { room, model } = setup();
    await room.emit(cmd("s", "realtime.session.start"));
    await room.emit(cmd("c", "realtime.turn.commit"));
    expect(model.seen).toEqual([]);
  });
});
