import type { Server, ServerResponse } from "node:http";

/** What a request that was still running when the server stopped is answered with (HTTP 503). */
export const WEB_STOPPING = "omega web is stopping, so this request was cancelled";

/** How long the requests being answered may still run when `omega web` is stopped. With the time to send the last answers, it fits the 10 s `docker stop` waits. */
export const WEB_STOP_TURN_MS = 5_000;
/** How long the last answers may take to reach their callers before the connections are dropped. */
const WEB_STOP_SEND_MS = 2_000;

/** The agent work a web server is doing, so that a caller who leaves, or a server that stops, also stops the model call. */
export interface WebTurns {
  /** Whether the stopping server cancelled the request behind `signal`. A request that fails by itself while the server stops was not cancelled. */
  cancelled(signal: AbortSignal): boolean;
  /** How many requests are running agent work now. */
  running(): number;
  /** A signal for one request's agent work. It fires when the caller hangs up before the reply is written, and when the server stops. */
  signalFor(res: ServerResponse): AbortSignal;
  /** Agent work that no request waits for, such as an answer of the chat page. It is counted, waited for and cancelled like a request's, and is over at `end`. */
  detached(): { readonly signal: AbortSignal; readonly end: () => void };
  /** Take no new request, give the running ones `graceMs` to finish (less when `now` fires), cancel the rest, and resolve with how many were cancelled once every connection is closed. `last` is called after that, for the connections that wait for more. */
  stop(server: Server, graceMs?: number, now?: AbortSignal, last?: () => void): Promise<number>;
}

export function createWebTurns(sendMs: number = WEB_STOP_SEND_MS): WebTurns {
  /** The running work, each with whether its answer is written already. */
  const open = new Map<AbortController, () => boolean>();
  let stopping = false;
  let onIdle: () => void = () => undefined;
  return {
    cancelled: (signal) => stopping && signal.aborted,
    running: () => open.size,
    signalFor(res) {
      const controller = new AbortController();
      if (stopping) controller.abort();
      open.set(controller, () => res.writableEnded);
      const { socket } = res;
      res.on("close", () => {
        open.delete(controller);
        if (!res.writableFinished) controller.abort();
        if (stopping) socket?.destroySoon(); // a kept-alive connection would hold the server open
        if (open.size === 0) onIdle();
      });
      return controller.signal;
    },
    detached() {
      const controller = new AbortController();
      if (stopping) controller.abort();
      open.set(controller, () => false);
      return {
        signal: controller.signal,
        end() {
          open.delete(controller);
          if (open.size === 0) onIdle();
        },
      };
    },
    async stop(server, graceMs = 0, now, last) {
      stopping = true;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      if (graceMs > 0 && open.size > 0 && now?.aborted !== true) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, graceMs);
          onIdle = () => {
            clearTimeout(timer);
            resolve();
          };
          now?.addEventListener("abort", onIdle, { once: true });
        });
      }
      const cut = [...open].filter(([, isWritten]) => !isWritten());
      for (const [controller] of cut) controller.abort();
      last?.();
      // A client that never reads its answer must not keep the process alive.
      const drop = setTimeout(() => server.closeAllConnections(), sendMs);
      await closed;
      clearTimeout(drop);
      return cut.length;
    },
  };
}

/** Answer 503 to a request the stopping server cancelled. */
export function refuseWhileStopping(res: ServerResponse): void {
  res.writeHead(503, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify({ error: WEB_STOPPING }));
}
