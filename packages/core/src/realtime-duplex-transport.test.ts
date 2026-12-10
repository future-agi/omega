import { describe, expect, it, vi } from "vitest";
import {
  createRealtimeDuplexRoom,
  createRealtimeLoopbackChannelPair,
  createWebSocketDuplexChannel,
  type WebSocketLike
} from "./realtime-duplex-transport.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const bytes = (...n: number[]) => new Uint8Array(n);

/**
 * Concrete realtime media-transport drivers. These prove the gap the audit flagged is closed: there is
 * now a REAL bidirectional media path (no media server, no native deps) that satisfies the exact
 * `RealtimeRoomLike` contract the realtime data-channel adapter consumes (publishData out, "dataReceived"
 * in) — so the realtime control plane can actually move frames over a wire.
 */
describe("realtime duplex transport drivers", () => {
  it("moves media frames BIDIRECTIONALLY over an in-process loopback (real wire, no server)", async () => {
    const [wireA, wireB] = createRealtimeLoopbackChannelPair();
    const roomA = createRealtimeDuplexRoom(wireA, { localIdentity: "agent-a", remoteIdentity: "agent-b" });
    const roomB = createRealtimeDuplexRoom(wireB, { localIdentity: "agent-b", remoteIdentity: "agent-a" });

    const atB: Array<{ data: Uint8Array; participant: unknown; topic: unknown }> = [];
    const atA: Array<{ data: Uint8Array }> = [];
    roomB.on("dataReceived", (data, participant, _kind, topic) =>
      atB.push({ data: data as Uint8Array, participant, topic })
    );
    roomA.on("dataReceived", (data) => atA.push({ data: data as Uint8Array }));

    // A publishes → arrives at B (with the peer identity); B publishes → arrives at A.
    await roomA.localParticipant.publishData(bytes(1, 2, 3));
    await roomB.localParticipant.publishData(bytes(9, 8));
    await tick();

    expect(atB).toHaveLength(1);
    expect([...atB[0]!.data]).toEqual([1, 2, 3]);
    expect(atB[0]!.participant).toMatchObject({ identity: "agent-a" }); // inbound carries the peer id
    expect(atA).toHaveLength(1);
    expect([...atA[0]!.data]).toEqual([9, 8]);
  });

  it("copies the frame so a sender reusing its buffer cannot corrupt an in-flight frame", async () => {
    const [wireA, wireB] = createRealtimeLoopbackChannelPair();
    const roomA = createRealtimeDuplexRoom(wireA);
    const roomB = createRealtimeDuplexRoom(wireB);
    const received: Uint8Array[] = [];
    roomB.on("dataReceived", (data) => received.push(data as Uint8Array));

    const buf = bytes(1, 1, 1);
    await roomA.localParticipant.publishData(buf);
    buf[0] = 99; // sender mutates its buffer after publishing
    await tick();

    expect([...received[0]!]).toEqual([1, 1, 1]); // the delivered frame is unaffected
  });

  it("honors the RealtimeRoomLike contract: off() detaches, close() stops + rejects further publish", async () => {
    const [wireA, wireB] = createRealtimeLoopbackChannelPair();
    const roomA = createRealtimeDuplexRoom(wireA);
    const roomB = createRealtimeDuplexRoom(wireB);
    const received: Uint8Array[] = [];
    const listener = (data: unknown) => received.push(data as Uint8Array);

    roomB.on("dataReceived", listener);
    await roomA.localParticipant.publishData(bytes(1));
    await tick();
    expect(received).toHaveLength(1);

    roomB.off("dataReceived", listener);
    await roomA.localParticipant.publishData(bytes(2));
    await tick();
    expect(received).toHaveLength(1); // detached — no further delivery

    roomA.close();
    expect(() => roomA.localParticipant.publishData(bytes(3))).toThrow("closed");
  });

  it("wraps a browser-style WebSocket (addEventListener) into a working transport", () => {
    const sent: unknown[] = [];
    let onMessage: ((event: { data: unknown }) => void) | undefined;
    const ws: WebSocketLike = {
      send: (data) => sent.push(data),
      addEventListener: (_type, listener) => {
        onMessage = listener;
      },
      close: () => undefined
    };
    const channel = createWebSocketDuplexChannel(ws);
    const received: Uint8Array[] = [];
    channel.onMessage((data) => received.push(data));

    channel.send(bytes(5, 6));
    expect(sent).toEqual([bytes(5, 6)]); // outbound went to the socket

    // inbound: socket delivers Uint8Array, ArrayBuffer, and string — all normalized to bytes.
    onMessage?.({ data: bytes(7) });
    onMessage?.({ data: new Uint8Array([8, 9]).buffer });
    onMessage?.({ data: "ab" });
    expect([...received[0]!]).toEqual([7]);
    expect([...received[1]!]).toEqual([8, 9]);
    expect([...received[2]!]).toEqual([97, 98]); // "ab" → UTF-8 bytes
  });

  it("wraps a ws-style emitter (.on('message')) too", () => {
    let onMessage: ((data: unknown) => void) | undefined;
    const ws: WebSocketLike = {
      send: () => undefined,
      on: (_event, listener) => {
        onMessage = listener;
      }
    };
    const received: Uint8Array[] = [];
    createWebSocketDuplexChannel(ws).onMessage((data) => received.push(data));
    onMessage?.(bytes(1, 2, 3));
    expect([...received[0]!]).toEqual([1, 2, 3]);
  });
});

/**
 * A browser or Node global `WebSocket` hands binary messages over as a `Blob` unless `binaryType` is
 * `"arraybuffer"` (`"blob"` is the default), and so can an `RTCDataChannel`. Such a message used to be
 * dropped without an error; it must arrive as its bytes, in the order the socket delivered it.
 */
describe("createWebSocketDuplexChannel: Blob messages", () => {
  const browserSocket = () => {
    let dispatch: ((event: { data: unknown }) => void) | undefined;
    const ws: WebSocketLike = {
      send: () => undefined,
      addEventListener: (_type, listener) => {
        dispatch = listener;
      }
    };
    const channel = createWebSocketDuplexChannel(ws);
    const received: number[][] = [];
    channel.onMessage((data) => received.push([...data]));
    return { message: (data: unknown) => dispatch?.({ data }), received };
  };

  it("reads a Blob message as its bytes instead of dropping it", async () => {
    const socket = browserSocket();
    socket.message(new Blob([bytes(1, 2, 3)]));
    await vi.waitFor(() => expect(socket.received).toEqual([[1, 2, 3]]));
  });

  it("keeps arrival order: messages behind a Blob that is still being read wait for it", async () => {
    const socket = browserSocket();
    socket.message(new Blob([bytes(1)]));
    socket.message(bytes(2)); // already bytes, but behind the Blob
    socket.message(new Blob([bytes(3), bytes(4)]));
    socket.message(new Uint8Array([5]).buffer);
    socket.message("f");
    expect(socket.received).toEqual([]); // nothing jumps the queue while the first Blob is read
    await vi.waitFor(() => expect(socket.received).toEqual([[1], [2], [3, 4], [5], [102]]));

    socket.message(bytes(7)); // queue empty again: bytes are delivered at once, as before
    expect(socket.received.at(-1)).toEqual([7]);
  });

  it("reads a Blob from a ws-style emitter (.on('message')) too", async () => {
    let onMessage: ((data: unknown) => void) | undefined;
    const ws: WebSocketLike = {
      send: () => undefined,
      on: (_event, listener) => {
        onMessage = listener;
      }
    };
    const received: number[][] = [];
    createWebSocketDuplexChannel(ws).onMessage((data) => received.push([...data]));
    onMessage?.(new Blob([bytes(9, 8)]));
    await vi.waitFor(() => expect(received).toEqual([[9, 8]]));
  });

  it("reads any typed array or DataView over its own byte range", () => {
    const socket = browserSocket();
    const backing = new Uint8Array([0, 1, 2, 3, 4, 5]).buffer;
    socket.message(new DataView(backing, 2, 3));
    socket.message(new Uint16Array(backing, 4, 1));
    expect(socket.received).toEqual([[2, 3, 4], [4, 5]]);
  });

  it("a listener that throws on a frame read from a Blob is reported, and the frames behind it still arrive", async () => {
    // Run every microtask as usual, but keep what one throws instead of letting it reach the runner.
    const queueMicrotaskAsUsual = globalThis.queueMicrotask.bind(globalThis);
    const reported: unknown[] = [];
    const spy = vi.spyOn(globalThis, "queueMicrotask").mockImplementation((callback) => {
      queueMicrotaskAsUsual(() => {
        try {
          callback();
        } catch (error) {
          reported.push(error);
        }
      });
    });
    try {
      let dispatch: ((event: { data: unknown }) => void) | undefined;
      const channel = createWebSocketDuplexChannel({
        send: () => undefined,
        addEventListener: (_type, listener) => {
          dispatch = listener;
        }
      });
      const received: number[][] = [];
      channel.onMessage((data) => {
        if (data[0] === 1) throw new Error("listener failed on frame 1");
        received.push([...data]);
      });
      dispatch?.({ data: new Blob([bytes(1)]) });
      dispatch?.({ data: bytes(2) });
      dispatch?.({ data: new Blob([bytes(3)]) });
      await vi.waitFor(() => expect(received).toEqual([[2], [3]]));
      await vi.waitFor(() => expect(reported).toHaveLength(1));
      expect((reported[0] as Error).message).toBe("listener failed on frame 1");
    } finally {
      spy.mockRestore();
    }
  });
});
