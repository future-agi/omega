// Following a hub's board stream: resume, resync, a hub that is away and one that refuses. The streams are scripted;
// packages/cli/src/swarm-watch-command.test.ts follows a real hub.
import { describe, expect, it } from "vitest";
import { SocietyBoardModel, societyBoardPlacement } from "./society-board.js";
import type { SocietyBoardEvent } from "./society.js";
import {
  followSwarmBoard,
  SwarmBoardRefusedError,
  type SwarmBoardConnection,
} from "./swarm-board-follow.js";

const event = (sequence: number, memberId: string, metadata: object = {}): SocietyBoardEvent => ({
  protocol: "omega-society-tree-event/v0",
  runId: "swarm:a",
  sequence,
  timestamp: new Date(1_000 + sequence).toISOString(),
  kind: "agent.task.progress",
  nodeId: "node",
  metadata: { memberId, taskId: memberId, ...metadata },
});
const eventFrame = (item: SocietyBoardEvent): string =>
  `id: ${item.runId}:${item.sequence}\nevent: ${item.kind}\ndata: ${JSON.stringify(item)}\n\n`;
const snapshotFrame = (model: SocietyBoardModel, id: string): string =>
  `id: ${id}\nevent: snapshot\ndata: ${JSON.stringify({ snapshot: model.snapshot() })}\n\n`;

/** A response that sends `chunks`, then ends, or stays open. */
function stream(chunks: readonly string[], open = false): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        if (!open) controller.close();
      },
    }),
  );
}

/** Follows scripted answers, the last one kept open, and stops once `until` holds. */
async function follow(
  answers: readonly (() => Response)[],
  until: (model: SocietyBoardModel) => boolean,
  idleMs?: number,
) {
  const model = new SocietyBoardModel();
  const stop = new AbortController();
  const asked: (string | undefined)[] = [];
  const connections: SwarmBoardConnection[] = [];
  await followSwarmBoard({
    model,
    signal: stop.signal,
    retryMs: 1,
    ...(idleMs === undefined ? {} : { idleMs }),
    onConnection: (connection) => connections.push(connection),
    onChange: () => {
      if (until(model)) stop.abort();
    },
    connect: async (lastEventId, signal) => {
      const answer = answers[Math.min(asked.length, answers.length - 1)]!();
      asked.push(lastEventId);
      signal.throwIfAborted();
      const body = answer.body?.pipeThrough(new TransformStream(), { signal }) ?? null;
      return new Response(body, { status: answer.status });
    },
  });
  return { model, asked, connections };
}

describe("following the board of a swarm hub", () => {
  it("goes on from the last event after a dropped connection, and through a hub that is away", async () => {
    const first = event(1, "a"),
      second = event(2, "b");
    const { model, asked, connections } = await follow(
      [
        () => stream([eventFrame(first)]),
        () => new Response("starting", { status: 503 }),
        () => stream([eventFrame(second)], true),
      ],
      (board) => board.members.size === 2,
    );
    expect(asked).toEqual([undefined, "swarm:a:1", "swarm:a:1"]);
    expect([...model.members.keys()]).toEqual(["a", "b"]);
    expect(connections).toEqual(["connecting", "live", "reconnecting", "live"]);
  });

  it("takes the hub's snapshot after a resync, whatever it had before", async () => {
    const hub = new SocietyBoardModel();
    for (const item of [
      event(1, "a"),
      event(2, "b"),
      event(3, "c", { pool: "vms", placement: "remote" }),
    ])
      hub.apply(item);
    const { model } = await follow(
      [
        () =>
          stream(
            [
              eventFrame(event(1, "stale")),
              "event: resync\ndata: {}\n\n",
              snapshotFrame(hub, "swarm:a:3"),
            ],
            true,
          ),
      ],
      (board) => board.members.has("c"),
    );
    expect(model.snapshot()).toEqual(hub.snapshot());
    expect(societyBoardPlacement(model.members.get("c")!)).toBe("vms · remote");
  });

  it("reads frames split anywhere, with either line end and comments between them", async () => {
    const text = `: heartbeat\r\n\r\n${eventFrame(event(1, "a")).replaceAll("\n", "\r\n")}${eventFrame(event(2, "é"))}`;
    const bytes = [...new TextEncoder().encode(text)];
    const { model } = await follow(
      [
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
              },
            }),
          ),
      ],
      (board) => board.members.size === 2,
    );
    expect([...model.members.keys()]).toEqual(["a", "é"]);
  });

  it("connects again when the stream goes silent", async () => {
    const { asked } = await follow(
      [() => stream([], true), () => stream([eventFrame(event(1, "a"))], true)],
      (board) => board.members.size === 1,
      20,
    );
    expect(asked).toHaveLength(2);
  });

  it("takes control characters out of what members wrote", async () => {
    const { model } = await follow(
      [() => stream([eventFrame(event(1, "a", { text: "\u001b[2Jdone\u0007" }))], true)],
      (board) => board.members.size === 1,
    );
    expect(model.members.get("a")!.lines.at(-1)?.text).toBe("[2Jdone");
  });

  it.each([401, 404])("stops at once when the hub answers %i", async (status) => {
    await expect(
      follow([() => new Response("no", { status })], () => false),
    ).rejects.toBeInstanceOf(SwarmBoardRefusedError);
  });
});

describe("where a member runs", () => {
  it("follows the member from a pool's worker to one without a pool, and reads a snapshot without pools", () => {
    const model = new SocietyBoardModel();
    model.apply(event(1, "a", { placement: "docker", pool: "vms" }));
    expect(societyBoardPlacement(model.members.get("a")!)).toBe("vms · docker");
    model.apply(event(2, "a", { text: "working" }));
    expect(model.members.get("a")!.pool).toBe("vms");
    model.apply(event(3, "a", { placement: "remote", pool: null }));
    expect(societyBoardPlacement(model.members.get("a")!)).toBe("remote");

    const old = JSON.parse(JSON.stringify(model.snapshot())) as ReturnType<typeof model.snapshot>;
    for (const member of old.members) delete (member as { pool?: unknown }).pool;
    expect(SocietyBoardModel.restore(old).members.get("a")!.pool).toBeNull();
    expect(societyBoardPlacement({ placement: null, pool: null })).toBe("local");
  });
});
