// Follows the board stream of a swarm hub (`GET /swarm/v1/swarms/{id}/events`): one reader for the terminal board and
// the Studio board. It keeps a SocietyBoardModel equal to the hub's own board: a snapshot replaces it, an event applies
// to it, and after a dropped connection it goes on from the last event it has. Browser-safe: fetch and streams only.

import type { SocietyBoardModel, SocietyBoardSnapshot } from "./society-board.js";
import type { SocietyBoardEvent } from "./society.js";

/** The hub sends a comment every 15 s, so a stream silent for longer than this is taken as dropped. */
export const SWARM_BOARD_IDLE_MS = 45_000;
/** The first wait before a new connection; it doubles up to {@link SWARM_BOARD_MAX_RETRY_MS}. */
export const SWARM_BOARD_RETRY_MS = 500;
/** The longest wait before a new connection. */
export const SWARM_BOARD_MAX_RETRY_MS = 10_000;

/** Whether the board on screen is the hub's present one: `connecting` at first, then `live`, or `reconnecting`. */
export type SwarmBoardConnection = "connecting" | "live" | "reconnecting";

/** The hub answered and will not send this board: the credential, the swarm or the request is wrong. */
export class SwarmBoardRefusedError extends Error {
  /** The HTTP status of the answer. */
  readonly status: number;

  constructor(status: number) {
    super(
      status === 401 || status === 403
        ? `The swarm hub refused the credential (HTTP ${status}).`
        : `The swarm hub has no such board (HTTP ${status}).`,
    );
    this.name = "SwarmBoardRefusedError";
    this.status = status;
  }
}

/** How to follow a hub's board. */
export interface SwarmBoardFollowOptions {
  /** Opens the stream. `lastEventId` goes into the `last-event-id` header. */
  readonly connect: (lastEventId: string | undefined, signal: AbortSignal) => Promise<Response>;
  /** The board that is kept equal to the hub's. */
  readonly model: SocietyBoardModel;
  /** The board changed. */
  readonly onChange: () => void;
  readonly onConnection?: (connection: SwarmBoardConnection) => void;
  /** Ends following. */
  readonly signal: AbortSignal;
  readonly retryMs?: number;
  readonly idleMs?: number;
}

/**
 * Follows the board until `signal` aborts. A hub that is away, restarts or answers 5xx or 429 is asked again; any other
 * refusal rejects with {@link SwarmBoardRefusedError}.
 */
export async function followSwarmBoard(options: SwarmBoardFollowOptions): Promise<void> {
  const { signal, model } = options;
  const firstRetry = options.retryMs ?? SWARM_BOARD_RETRY_MS;
  let lastEventId: string | undefined;
  let retry = firstRetry;
  let connection: SwarmBoardConnection | undefined;
  const say = (next: SwarmBoardConnection): void => {
    if (connection === next || signal.aborted) return;
    connection = next;
    options.onConnection?.(next);
  };
  say("connecting");
  while (!signal.aborted) {
    const attempt = new AbortController();
    const stop = (): void => attempt.abort();
    signal.addEventListener("abort", stop, { once: true });
    try {
      await readStream(options, attempt, lastEventId, (frame) => {
        applySwarmBoardFrame(model, frame.event, frame.data);
        if (frame.id !== undefined) lastEventId = frame.id;
        retry = firstRetry;
        say("live");
        options.onChange();
      });
    } catch (error) {
      if (error instanceof SwarmBoardRefusedError) throw error;
      // The hub is away or the connection dropped: it is asked again below, from the last event.
    } finally {
      signal.removeEventListener("abort", stop);
      attempt.abort();
    }
    if (signal.aborted) return;
    if (connection === "live") say("reconnecting");
    await pause(retry, signal);
    retry = Math.min(retry * 2, SWARM_BOARD_MAX_RETRY_MS);
  }
}

/** Folds one frame of the stream into a board: a `snapshot` replaces it, `resync` only announces one, an event applies. */
export function applySwarmBoardFrame(model: SocietyBoardModel, event: string, data: unknown): void {
  if (event === "resync") return;
  if (event === "snapshot")
    model.restore((data as { readonly snapshot: SocietyBoardSnapshot }).snapshot);
  else model.apply(data as SocietyBoardEvent);
}

/** One frame of the board stream. */
export interface SwarmBoardStreamFrame {
  readonly id: string | undefined;
  readonly event: string;
  readonly data: unknown;
}

async function readStream(
  options: SwarmBoardFollowOptions,
  attempt: AbortController,
  lastEventId: string | undefined,
  onFrame: (frame: SwarmBoardStreamFrame) => void,
): Promise<void> {
  const idleMs = options.idleMs ?? SWARM_BOARD_IDLE_MS;
  let idle = setTimeout(() => attempt.abort(), idleMs);
  try {
    const response = await options.connect(lastEventId, attempt.signal);
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status >= 500 || response.status === 429 || response.status === 408) return;
      throw new SwarmBoardRefusedError(response.status);
    }
    if (response.body === null) return;
    await readSwarmBoardFrames(response.body, onFrame, () => {
      clearTimeout(idle);
      idle = setTimeout(() => attempt.abort(), idleMs);
    });
  } finally {
    clearTimeout(idle);
  }
}

/** Reads a board stream to its end, frame by frame. `onBytes` hears of every read, a heartbeat's too. */
export async function readSwarmBoardFrames(
  body: ReadableStream<Uint8Array>,
  onFrame: (frame: SwarmBoardStreamFrame) => void,
  onBytes?: () => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    onBytes?.();
    // A read can end between the CR and the LF of one line end, so the joined text is searched.
    buffer = (buffer + decoder.decode(value, { stream: true })).replaceAll("\r\n", "\n");
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";
    for (const text of frames) {
      const frame = parseFrame(text);
      if (frame !== undefined) onFrame(frame);
    }
  }
}

function parseFrame(text: string): SwarmBoardStreamFrame | undefined {
  let id: string | undefined;
  let event = "message";
  const data: string[] = [];
  for (const line of text.split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue; // a comment, such as the heartbeat
    const field = line.slice(0, colon);
    const value = line.slice(colon + 1).replace(/^ /u, "");
    if (field === "id") id = value;
    else if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  return data.length === 0
    ? undefined
    : { id, event, data: JSON.parse(data.join("\n"), plain) as unknown };
}

/** Members on other computers wrote these texts, and a terminal shows them: control characters are taken out. */
function plain(_key: string, value: unknown): unknown {
  return typeof value === "string" ? value.replace(/[^\P{Cc}\n\t]/gu, "") : value;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
