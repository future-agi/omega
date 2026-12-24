// One server stream per run on a page, however many parts follow the run: a browser's six connections stay free for the
// requests a person makes (a Stop once waited until the run had ended by itself).
import { describe, expect, it } from "vitest";
import type {
  StudioEventStream,
  StudioSseFrame,
  StudioStreamHandlers,
} from "@omega/studio-protocol/client";
import { sharedRunStreams } from "./shared-run-stream.js";
import { StudioConnection } from "./connection.js";

interface Opened {
  readonly runId: string;
  readonly handlers: StudioStreamHandlers;
  closed: boolean;
  end(): void;
  fail(error: unknown): void;
}

function server() {
  const opened: Opened[] = [];
  const open = (runId: string, handlers: StudioStreamHandlers): StudioEventStream => {
    let end: () => void = () => undefined,
      fail: (error: unknown) => void = () => undefined;
    const done = new Promise<void>((resolve, reject) => {
      end = resolve;
      fail = reject;
    });
    const one: Opened = { runId, handlers, closed: false, end, fail };
    opened.push(one);
    return {
      done,
      lastEventId: () => undefined,
      close: () => {
        one.closed = true;
        end();
      },
    };
  };
  return { opened, open };
}
const event = (id: number): StudioSseFrame => ({
  id: String(id),
  event: "workflow.step.started",
  data: `{"n":${String(id)}}`,
});
const bare = (name: string): StudioSseFrame => ({ id: undefined, event: name, data: "{}" });
const names = (frames: readonly StudioSseFrame[]) => frames.map((frame) => frame.id ?? frame.event);
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

describe("one server stream per run on a page", () => {
  it("serves every reader of a run from one stream, and another run from its own", async () => {
    const { opened, open } = server();
    const stream = sharedRunStreams(open);
    const seen: StudioSseFrame[][] = [[], [], []];
    for (const list of seen)
      stream("run-a", { lastEventId: "0", onFrame: (frame) => list.push(frame) });
    stream("run-b", { lastEventId: "0", onFrame: () => undefined });
    await settle();
    expect(opened.map((one) => one.runId)).toEqual(["run-a", "run-b"]);
    for (const frame of [event(1), bare("studio.replayed"), event(2)])
      opened[0]!.handlers.onFrame(frame);
    for (const list of seen) expect(names(list)).toEqual(["1", "studio.replayed", "2"]);
  });

  it("sends a late reader what came after its id, then the barrier once, then the live events", async () => {
    const { opened, open } = server();
    const stream = sharedRunStreams(open);
    stream("run-a", { onFrame: () => undefined });
    for (const frame of [event(1), event(2), bare("studio.replayed"), event(3)])
      opened[0]!.handlers.onFrame(frame);
    const whole: StudioSseFrame[] = [],
      after: StudioSseFrame[] = [];
    const late = stream("run-a", { lastEventId: "0", onFrame: (frame) => whole.push(frame) });
    stream("run-a", { lastEventId: "2", onFrame: (frame) => after.push(frame) });
    expect(whole).toEqual([]);
    // Arrives before the late readers were caught up: neither lost nor sent twice.
    opened[0]!.handlers.onFrame(event(4));
    await settle();
    opened[0]!.handlers.onFrame(event(5));
    expect(names(whole)).toEqual(["1", "2", "3", "4", "studio.replayed", "5"]);
    expect(names(after)).toEqual(["3", "4", "studio.replayed", "5"]);
    expect(late.lastEventId()).toBe("5");
    expect(opened).toHaveLength(1);
  });

  it("sends a reader no event up to the id it asked for, while the shared stream has not reached that id", async () => {
    const { opened, open } = server();
    const stream = sharedRunStreams(open);
    stream("run-a", { onFrame: () => undefined });
    for (const frame of [event(1), bare("studio.replayed"), event(2)])
      opened[0]!.handlers.onFrame(frame);
    // A step's live text: it has the text up to event 4 already and adds each later piece to it.
    const after: StudioSseFrame[] = [];
    const text = stream("run-a", { lastEventId: "4", onFrame: (frame) => after.push(frame) });
    await settle();
    opened[0]!.handlers.onFrame(event(3));
    expect(text.lastEventId()).toBe("4");
    for (const id of [4, 5, 6]) opened[0]!.handlers.onFrame(event(id));
    expect(names(after)).toEqual(["studio.replayed", "5", "6"]);
    expect(opened).toHaveLength(1);
  });

  it("gives readers ahead of a stream that still loads the run one second stream, until the first has caught up", async () => {
    const { opened, open } = server();
    const stream = sharedRunStreams(open);
    const seen: StudioSseFrame[][] = [[], [], []];
    const follow = (from: string, list: StudioSseFrame[]) =>
      stream("run-a", { lastEventId: from, onFrame: (frame) => list.push(frame) });
    follow("0", seen[0]!);
    for (const id of [1, 2]) opened[0]!.handlers.onFrame(event(id));
    follow("4", seen[1]!);
    follow("5", seen[2]!);
    await settle();
    expect(opened.map((one) => one.handlers.lastEventId)).toEqual(["0", "4"]);
    // The step's text moves on at once, before the run's own stream has got there.
    for (const frame of [event(5), bare("studio.replayed"), event(6)])
      opened[1]!.handlers.onFrame(frame);
    expect(seen.map(names)).toEqual([
      ["1", "2"],
      ["5", "studio.replayed", "6"],
      ["studio.replayed", "6"],
    ]);
    for (const id of [3, 4, 5]) opened[0]!.handlers.onFrame(event(id));
    expect(opened.map((one) => one.closed)).toEqual([false, false]);
    for (const frame of [event(6), event(7), bare("studio.replayed"), event(8)])
      opened[0]!.handlers.onFrame(frame);
    // What the closed stream still had on its way goes to nobody.
    opened[1]!.handlers.onFrame(event(7));
    expect(seen.map(names)).toEqual([
      ["1", "2", "3", "4", "5", "6", "7", "studio.replayed", "8"],
      ["5", "studio.replayed", "6", "7", "8"],
      ["studio.replayed", "6", "7", "8"],
    ]);
    expect(opened.map((one) => one.closed)).toEqual([false, true]);
    // The readers it took follow the first stream to its end.
    await settle();
    const late = follow("8", []);
    let ended = false;
    void late.done.then(() => (ended = true));
    await settle();
    expect([opened.length, ended]).toEqual([2, false]);
    opened[0]!.handlers.onFrame(bare("studio.end"));
    opened[0]!.end();
    await late.done;
    expect(seen.map((list) => names(list).at(-1))).toEqual([
      "studio.end",
      "studio.end",
      "studio.end",
    ]);
  });

  it("a closed stream that still delivers an event takes no reader from the open one", async () => {
    const { opened, open } = server();
    const stream = sharedRunStreams(open);
    const seen: StudioSseFrame[][] = [[], []];
    const follow = (from: string, list: StudioSseFrame[]) =>
      stream("run-a", { lastEventId: from, onFrame: (frame) => list.push(frame) });
    follow("0", seen[0]!);
    opened[0]!.handlers.onFrame(event(1));
    follow("4", seen[1]!);
    await settle();
    for (const id of [2, 3, 4]) opened[0]!.handlers.onFrame(event(id));
    expect(opened.map((one) => one.closed)).toEqual([false, true]);
    // The next event of the run was already on its way on the closed stream, before the open one sent it.
    opened[1]!.handlers.onFrame(event(5));
    expect(opened.map((one) => one.closed)).toEqual([false, true]);
    for (const id of [5, 6]) opened[0]!.handlers.onFrame(event(id));
    expect(seen.map(names)).toEqual([
      ["1", "2", "3", "4", "5", "6"],
      ["5", "6"],
    ]);
  });

  it("ends the second stream's readers with the run's end while the first still loads", async () => {
    const { opened, open } = server();
    const stream = sharedRunStreams(open);
    const first: StudioSseFrame[] = [],
      text: StudioSseFrame[] = [];
    stream("run-a", { onFrame: (frame) => first.push(frame) });
    opened[0]!.handlers.onFrame(event(1));
    const ahead = stream("run-a", { lastEventId: "2", onFrame: (frame) => text.push(frame) });
    for (const frame of [event(3), bare("studio.replayed"), bare("studio.end")])
      opened[1]!.handlers.onFrame(frame);
    // The first stream gets there before the second one's connection has closed: the end is said once.
    for (const id of [2, 3]) opened[0]!.handlers.onFrame(event(id));
    opened[1]!.end();
    await ahead.done;
    expect(names(text)).toEqual(["3", "studio.replayed", "studio.end"]);
    expect([names(first), opened[0]!.closed]).toEqual([["1", "2", "3"], false]);
  });

  it("a failed or a closed second stream leaves the first alone, and the first past its bound still takes over", async () => {
    const { opened, open } = server();
    const stream = sharedRunStreams(open, 10);
    const first: StudioSseFrame[] = [],
      text: StudioSseFrame[] = [];
    stream("run-a", { onFrame: (frame) => first.push(frame) });
    const failing = stream("run-a", { lastEventId: "9", onFrame: () => undefined });
    opened[1]!.fail(new Error("gave up"));
    await expect(failing.done).rejects.toThrow("gave up");
    const gone = stream("run-a", { lastEventId: "9", onFrame: () => undefined });
    gone.close();
    await gone.done;
    expect(opened.map((one) => one.closed)).toEqual([false, false, true]);
    const ahead = stream("run-a", { lastEventId: "3", onFrame: (frame) => text.push(frame) });
    await settle();
    for (const id of [1, 2, 3, 4]) opened[0]!.handlers.onFrame(event(id));
    expect([names(first), names(text)]).toEqual([["1", "2", "3", "4"], ["4"]]);
    expect(opened.map((one) => one.closed)).toEqual([false, false, true, true]);
    ahead.close();
    await ahead.done;
    expect(opened[0]!.closed).toBe(false);
  });

  it("closes the server's stream with its last reader only", async () => {
    const { opened, open } = server();
    const stream = sharedRunStreams(open);
    const controller = new AbortController();
    const kept: StudioSseFrame[] = [],
      gone: StudioSseFrame[] = [];
    const first = stream("run-a", {
      signal: controller.signal,
      onFrame: (frame) => gone.push(frame),
    });
    const second = stream("run-a", { onFrame: (frame) => kept.push(frame) });
    await settle();
    controller.abort();
    await first.done;
    opened[0]!.handlers.onFrame(event(1));
    expect([names(gone), names(kept), opened[0]!.closed]).toEqual([[], ["1"], false]);
    second.close();
    await second.done;
    expect(opened[0]!.closed).toBe(true);
    stream("run-a", { onFrame: () => undefined });
    expect(opened).toHaveLength(2);
  });

  it("tells every reader of a reconnect and of the stream's failure", async () => {
    const { opened, open } = server();
    const stream = sharedRunStreams(open);
    const told: string[] = [];
    const streams = ["one", "two"].map((name) =>
      stream("run-a", {
        onFrame: () => undefined,
        onReconnect: (attempt) => told.push(`${name} ${String(attempt)}`),
      }),
    );
    await settle();
    opened[0]!.handlers.onReconnect?.(1, new TypeError("cut"));
    expect(told).toEqual(["one 1", "two 1"]);
    const ends = Promise.allSettled(streams.map((one) => one.done));
    opened[0]!.fail(new Error("gave up"));
    expect((await ends).map((end) => end.status)).toEqual(["rejected", "rejected"]);
  });

  it("opens a new stream for a continued run, and gives a reader caught by the end the whole run", async () => {
    const { opened, open } = server();
    const stream = sharedRunStreams(open);
    const late: StudioSseFrame[] = [];
    stream("run-a", { onFrame: () => undefined });
    for (const frame of [event(1), bare("studio.replayed")]) opened[0]!.handlers.onFrame(frame);
    const caught = stream("run-a", { onFrame: (frame) => late.push(frame) });
    opened[0]!.handlers.onFrame(bare("studio.end"));
    opened[0]!.end();
    await caught.done;
    expect(names(late)).toEqual(["1", "studio.replayed", "studio.end"]);
    stream("run-a", { onFrame: () => undefined });
    expect(opened).toHaveLength(2);
  });

  it("keeps a bounded number of events: a reader past the bound opens a stream, the first goes on", async () => {
    const { opened, open } = server();
    const stream = sharedRunStreams(open, 10);
    const first: StudioSseFrame[] = [];
    stream("run-a", { onFrame: (frame) => first.push(frame) });
    for (const id of [1, 2, 3]) opened[0]!.handlers.onFrame(event(id));
    stream("run-a", { onFrame: () => undefined });
    await settle();
    expect(opened).toHaveLength(2);
    opened[0]!.handlers.onFrame(event(4));
    expect(names(first)).toEqual(["1", "2", "3", "4"]);
  });

  it("leaves a reader that asks for later events alone when nothing is shared", () => {
    const { opened, open } = server();
    sharedRunStreams(open)("run-a", { lastEventId: "7", onFrame: () => undefined });
    expect(opened[0]!.handlers.lastEventId).toBe("7");
  });

  it("a reader that throws does not keep an event from the others", async () => {
    const { opened, open } = server();
    const stream = sharedRunStreams(open);
    const seen: StudioSseFrame[] = [];
    stream("run-a", {
      onFrame: () => {
        throw new Error("bad frame");
      },
    });
    stream("run-a", { onFrame: (frame) => seen.push(frame) });
    await settle();
    expect(() => opened[0]!.handlers.onFrame(event(1))).toThrow("bad frame");
    expect(names(seen)).toEqual(["1"]);
  });
});

it("the page's connection asks the server for one stream of a run that five parts follow", async () => {
  const asked: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = ((input: string, init?: RequestInit) => {
    asked.push(String(input));
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new Error("closed"));
      });
    });
  }) as typeof fetch;
  try {
    const { api } = new StudioConnection("http://127.0.0.1:1", "key");
    const streams = [1, 2, 3, 4, 5].map(() =>
      api.streamRun("run-a", { lastEventId: "0", onFrame: () => undefined }),
    );
    await settle();
    expect(asked).toEqual(["http://127.0.0.1:1/studio/v1/runs/run-a/stream"]);
    for (const one of streams) one.close();
    await Promise.all(streams.map((one) => one.done));
  } finally {
    globalThis.fetch = real;
  }
});
