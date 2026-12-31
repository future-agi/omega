// The board stream of the swarm hub this Studio is connected to (`OMEGA_SWARM_HUB_URL` under omega dev). The page never
// gets the hub's address or token: this route asks the hub with them and passes its frames on, with the hub's own ids,
// so a page that lost its connection goes on where it was.

import { localOnlyFetch } from "@omega/core";
import {
  readSwarmBoardFrames,
  StudioProtocolError,
  SWARM_BOARD_IDLE_MS,
  type JsonValue,
} from "@omega/studio-protocol";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { StudioSseWriter } from "../stream/sse-writer.js";
import { checkSocietyApprover } from "./control.js";

/** The swarm whose board Studio shows, on which hub, and the swarm's own token. */
export interface StudioSwarmHub {
  /** The hub's origin, without a trailing slash. */
  readonly serverUrl: string;
  readonly swarmId: string;
  readonly token: string;
  readonly fetch?: typeof fetch;
  /** How long the hub may send nothing before its stream counts as dropped. Default {@link SWARM_BOARD_IDLE_MS}. */
  readonly idleMs?: number;
}

/** How long the hub may take to answer before the page is told that it is away. */
const HUB_ANSWER_MS = 10_000;

async function streamBoard(context: StudioRouteContext): Promise<void> {
  checkSocietyApprover(context, studioReceiptActor(context), "streamSwarmBoard");
  const hub = context.state.swarmHub;
  if (hub === undefined)
    throw new StudioProtocolError("not_found", "This Studio is not connected to a swarm hub.", 404);
  const ended = new AbortController();
  context.res.once("close", () => ended.abort());
  const answer = await askHub(hub, context.req.headers["last-event-id"], ended);
  const writer = new StudioSseWriter(context.res, context.state.heartbeatMs, context.state.streams);
  writer.onEnd(() => ended.abort());
  if (!writer.start()) return;
  // The page hears this server's own heartbeat, so a hub that went silent has to be noticed here.
  let silent = setTimeout(() => ended.abort(), hub.idleMs ?? SWARM_BOARD_IDLE_MS);
  try {
    await readSwarmBoardFrames(
      answer,
      ({ id, event, data }) =>
        // A snapshot stands for everything before it, so its size is not lag of the reader.
        writer.events([{ id, kind: event, data: data as JsonValue }], {
          opening: event === "snapshot",
        }),
      () => {
        clearTimeout(silent);
        silent = setTimeout(() => ended.abort(), hub.idleMs ?? SWARM_BOARD_IDLE_MS);
      },
    );
  } catch {
    // The hub went away or the page did: the stream ends, and the page asks again from its last event.
  } finally {
    clearTimeout(silent);
    writer.end();
  }
}

async function askHub(
  hub: StudioSwarmHub,
  lastEventId: string | string[] | undefined,
  ended: AbortController,
): Promise<ReadableStream<Uint8Array>> {
  const late = setTimeout(() => ended.abort(), HUB_ANSWER_MS);
  let response: Response;
  try {
    response = await localOnlyFetch(hub.fetch ?? fetch, "A remote Omega server")(
      `${hub.serverUrl}/swarm/v1/swarms/${encodeURIComponent(hub.swarmId)}/events?view=summary`,
      {
        headers: {
          accept: "text/event-stream",
          authorization: `Bearer ${hub.token}`,
          ...(typeof lastEventId === "string" && lastEventId !== ""
            ? { "last-event-id": lastEventId }
            : {}),
        },
        signal: ended.signal,
      },
    );
  } catch {
    throw new StudioProtocolError("run_failed", "The swarm hub did not answer.", 502);
  } finally {
    clearTimeout(late);
  }
  if (response.ok && response.body !== null) return response.body;
  await response.body?.cancel().catch(() => undefined);
  if (response.status >= 500 || response.status === 429)
    throw new StudioProtocolError(
      "run_failed",
      `The swarm hub answered HTTP ${response.status}.`,
      502,
    );
  throw new StudioProtocolError(
    "invalid_request",
    `The swarm hub refused its board (HTTP ${response.status}): check the swarm and its token.`,
    409,
  );
}

export const swarmBoardRoutes: readonly StudioRoute[] = [
  {
    method: "GET",
    path: "/studio/v1/society/swarm/events",
    group: "api",
    operationId: "streamSwarmBoard",
    handle: streamBoard,
  },
];
