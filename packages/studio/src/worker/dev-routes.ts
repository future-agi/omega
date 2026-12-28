// `GET /studio/v1/dev/stream`: the worker's events as Server-Sent Events. Recent events after `Last-Event-ID`
// (all of them when it is absent or not a number) are replayed, then `studio.replayed`, then every new event
// as it happens; the stream stays open. A server whose code runs in-process (no worker) replays nothing and
// sends nothing more, but answers the same way.
//
// `GET /studio/v1/dev/output`: what the project's code prints (output-log.ts), the same way: the kept lines after
// `Last-Event-ID`, `studio.replayed`, then each new line. A program may print anything, so only Studio's own page on
// this machine gets it, and only from omega dev. It reads: no receipt, no write.
//
// `POST /studio/v1/dev/reload/wait`: after a save, the runs that are going may finish. It moves the restart of omega dev's worker, and
// nothing of the project or its records, so it leaves no receipt.

import type { IncomingMessage } from "node:http";
import type { JsonValue } from "@omega/core";
import { StudioProtocolError, type StudioDevEvent, type StudioStreamReplayed } from "@omega/studio-protocol";
import { assertStudioNotForwarded, assertStudioOwnPage } from "../http/own-page.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { StudioSseWriter } from "../stream/sse-writer.js";
import type { StudioDevControl } from "./dev-control.js";
import type { StudioOutputRecord } from "./output-log.js";

/** Studio's log of the program's output, or the reason why there is none. */
function programOutput({ url, state }: StudioRouteContext): NonNullable<StudioDevControl["output"]> {
  const unknown = [...url.searchParams.keys()][0];
  if (unknown !== undefined) throw new StudioProtocolError("invalid_request", `the program's output takes no query parameter, not ${unknown}`, 400, { field: unknown });
  if (state.calls.contentLane === "off") {
    throw new StudioProtocolError("content_lane_off", "omega dev keeps nothing a program prints with --content-lane=off; the terminal shows it. Restart it without the flag.", 409);
  }
  const output = state.identity.mode === "dev" ? state.dev?.output : undefined;
  if (output === undefined) throw new StudioProtocolError("worker_unavailable", "Only omega dev, with its worker, keeps what a program prints; this server does not.", 409);
  return output;
}

export const devRoutes: readonly StudioRoute[] = [
  {
    method: "POST", path: "/studio/v1/dev/reload/wait", group: "api", operationId: "letRunsFinish",
    handle: ({ reply, state }) => {
      const runs = state.identity.mode === "dev" ? state.dev?.letRunsFinish?.() : undefined;
      if (runs === undefined) throw new StudioProtocolError("invalid_request", "No run is about to be stopped for changed code.", 409);
      reply.json(200, { runs });
    }
  },
  {
    method: "GET", path: "/studio/v1/dev/output", group: "api", operationId: "streamDevOutput",
    handle: (context) => {
      const { req, reply, state } = context;
      assertStudioOwnPage(context, "A program's output is shown");
      assertStudioNotForwarded(context, "A program's output is shown");
      const output = programOutput(context);
      const writer = new StudioSseWriter(reply.stream(), state.heartbeatMs, state.streams);
      if (!writer.start()) return;
      const frames = (records: readonly StudioOutputRecord[]) => records.map(({ id, event }) => ({ id: String(id), kind: event.kind, data: { ...event } as unknown as JsonValue }));
      const { records, stop } = output.follow(lastEventIdOf(req), (fresh) => writer.events(frames(fresh)));
      writer.onEnd(stop);
      const replayed: StudioStreamReplayed = { kind: "studio.replayed", runId: null, threadId: null, lastEventId: records.at(-1) === undefined ? null : String(records.at(-1)!.id) };
      writer.events([...frames(records), { id: undefined, kind: replayed.kind, data: { ...replayed } }], { opening: true });
    }
  },
  {
    method: "GET", path: "/studio/v1/dev/stream", group: "api", operationId: "streamDev",
    handle: ({ req, reply, state }) => {
      const after = lastEventIdOf(req);
      const writer = new StudioSseWriter(reply.stream(), state.heartbeatMs, state.streams);
      if (!writer.start()) return;
      let lastEventId: string | null = null;
      // Replay and subscribe in one synchronous step: no event can fall between them.
      for (const record of state.dev?.recentEvents() ?? []) {
        if (record.id <= after) continue;
        lastEventId = String(record.id);
        writer.event(lastEventId, record.event.kind, asJson(record.event));
      }
      const stop = state.dev?.subscribe((record) => writer.event(String(record.id), record.event.kind, asJson(record.event)));
      writer.onEnd(() => stop?.());
      const replayed: StudioStreamReplayed = { kind: "studio.replayed", runId: null, threadId: null, lastEventId };
      writer.event(undefined, replayed.kind, { ...replayed });
    }
  }
];

const asJson = (event: StudioDevEvent) => event as unknown as JsonValue;

/** The id after which a stream goes on; 0 when the header is absent or not a number. */
function lastEventIdOf(req: IncomingMessage): number {
  const header = req.headers["last-event-id"];
  const text = typeof header === "string" ? header.trim() : "";
  return /^\d{1,15}$/.test(text) ? Number(text) : 0;
}
