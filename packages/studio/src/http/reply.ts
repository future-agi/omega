// Every response this server writes goes through one reply per request, so each body passes the redactor
// before its length is taken, and a stream's frames pass it as they are written.

import type { ServerResponse } from "node:http";
import { protocolErrorBody, StudioProtocolError, studioRunStartFailure } from "@omega/studio-protocol";
import { redactStudioValue, type StudioRedactor } from "./redaction.js";
import { heldStoreRefusal, isStoreHeld } from "../store/held-store.js";

/** Optional representation writer for a rendered, masked HTML success response. */
type HtmlTransfer = (res: ServerResponse, body: Buffer, headers: Record<string, string>) => Promise<void>;

/** A cap on the bytes a `bytes` answer sends, taken after masking, and the error answered in their place when they are over it. */
export interface StudioBytesLimit {
  readonly maxBytes: number;
  readonly refusal: () => StudioProtocolError;
}

export interface StudioReply {
  readonly res: ServerResponse;
  json(status: number, value: unknown, headers?: Record<string, string>): void;
  /**
   * Sends the status line and these headers now, for an answer whose body has to wait (a start that waits for its run
   * and sent `Prefer: respond-early` names the run as soon as it exists): the `json` that follows writes the body alone,
   * with no length (the body is sent chunked) and with the status and headers already sent, and `error` writes a
   * StudioRunStartFailure. `started` is what the answer says of itself so far; this reply ignores it. A head that cannot
   * be sent (already sent, or the client has gone) is skipped.
   */
  head(status: number, headers: Record<string, string>, started?: unknown): void;
  html(status: number, payload: string, headers?: Record<string, string>, transfer?: HtmlTransfer): void;
  /**
   * A body of bytes (a run's output file). Like every other body it waits for the mask reload and passes the redactor when it is
   * sent: bytes that read as UTF-8 are masked as text; other bytes are masked byte for byte (latin1) with the ordinary values only,
   * so every byte outside a masked value goes out as it was. Header values pass the ordinary redactor; the length is taken after.
   * With `limit`, the cap applies to the masked bytes (masking can grow a body): over it, nothing of the body or its headers is
   * sent, and the answer is the limit's refusal, as `error` would send it.
   */
  bytes(status: number, body: Uint8Array, headers: Record<string, string>, limit?: StudioBytesLimit): void;
  error(error: unknown): void;
  /** The response for a handler that streams (SSE): every `write` passes the redactor. */
  stream(): ServerResponse;
  /** The redactor every body passes, for a handler that also writes what it sends to a file (a dataset row). */
  readonly redact: StudioRedactor;
}

/**
 * With `fresh` (a run store URL whose servers share a mask set), every body and stream frame waits first for a mask reload that
 * started after it was written, in order: a value another server announced before storing what this answer carries is masked.
 * A reload that fails sends nothing: an answer not yet started is a 503, a stream already open is ended.
 */
export function createStudioReply(res: ServerResponse, redact: StudioRedactor, fresh?: () => Promise<void>): StudioReply {
  let streaming: ServerResponse | undefined;
  let headed = false;
  // Only with `fresh`: an answer is queued (its head may not be out yet) and its writes run in order after a reload each.
  let committed = false;
  let chain: Promise<void> = Promise.resolve();
  let dead = false;
  const reload = fresh;
  const later = (write: (current: StudioRedactor) => void): void => {
    if (reload === undefined) { write(reply.redact); return; }
    // The reload is asked for now (one in flight serves every write asked before it started); the write waits for it in order.
    const ready = dead ? Promise.resolve(reply.redact) : currentReplyRedactor(reply);
    ready.catch(() => undefined);
    chain = chain.then(() => ready).then((current) => { if (!dead) write(current); }, () => {
      if (dead) return;
      dead = true;
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) {
        const body = JSON.stringify(protocolErrorBody(new StudioProtocolError("storage_unavailable",
          "Studio could not load this deployment's secret masks, so it sent nothing.", 503)));
        res.writeHead(503, { "content-type": "application/json; charset=utf-8", "content-length": String(Buffer.byteLength(body)) });
        res.end(body);
      } else res.destroy();
    });
  };
  const frame = (text: string): string => text.split("\n").map((line) => {
    if (line.startsWith("data:")) {
      try { return `data: ${JSON.stringify(redactStudioValue(JSON.parse(line.slice(5).trimStart()), redact))}`; }
      catch { return redact(line); }
    }
    // SSE cursor identifiers and event discriminants are protocol, not maskable content.
    if (line.startsWith("id:") || line.startsWith("event:")) return line;
    return redact(line);
  }).join("\n");
  const sendNow = (status: number, type: string, body: string, headers: Record<string, string>, transfer?: HtmlTransfer) => {
    // The head went out already: the status, type and headers are the ones it carried.
    if (headed) { res.end(body); return; }
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    if (transfer !== undefined && status === 200) {
      void transfer(res, Buffer.from(body), { ...headers, "content-type": type }).catch(() => res.destroy());
      return;
    }
    res.writeHead(status, { ...headers, "content-type": type, "content-length": String(Buffer.byteLength(body)) });
    res.end(body);
  };
  // The body is redacted when it is sent (after the reload), with the masks the reload brought.
  const send = (status: number, type: string, body: (current: StudioRedactor) => string, headers: Record<string, string>, transfer?: HtmlTransfer) => {
    committed = true;
    later((current) => sendNow(status, type, body(current), headers, transfer));
  };
  const maskBytes = (body: Uint8Array, mask: StudioRedactor = redact): Buffer => {
    const given = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    const text = given.toString("utf8");
    if (Buffer.byteLength(text) === given.byteLength && Buffer.from(text, "utf8").equals(given)) {
      const masked = mask(text);
      return masked === text ? Buffer.from(given) : Buffer.from(masked, "utf8");
    }
    const latin1 = given.toString("latin1"), masked = (mask.ordinary ?? mask)(latin1);
    return masked === latin1 ? Buffer.from(given) : Buffer.from(masked, "latin1");
  };
  const reply: StudioReply = {
    res,
    redact,
    json: (status, value, headers = {}) => {
      // 204 has no body, and so no type or length (in order after any answer already queued).
      if (status === 204) {
        committed = true;
        later(() => { if (!res.headersSent && !res.writableEnded && !res.destroyed) { res.writeHead(204, headers); res.end(); } });
        return;
      }
      // Normalized as JSON now (including toJSON; the caller may change the value after this call), then string data is masked
      // when it is sent, never JSON punctuation or boolean literals.
      const normal: unknown = JSON.parse(JSON.stringify(value)) as unknown;
      send(status, "application/json; charset=utf-8", (current) => JSON.stringify(redactStudioValue(normal, current)), headers);
    },
    // The served HTML is the built app shell: short inline forms must not rewrite its markup (e.g. id="root").
    html: (status, payload, headers = {}, transfer) => send(status, "text/html; charset=utf-8", (current) => (current.ordinary ?? current)(payload), headers, transfer),
    bytes: (status, body, headers, limit) => {
      committed = true;
      // Copied now (the caller may reuse its buffer); masked when it is sent, with the masks the reload brought.
      const copy = Uint8Array.from(body);
      later((current) => {
        if (res.headersSent || res.writableEnded || res.destroyed) return;
        const masked = maskBytes(copy, current);
        // The cap is on what is sent: the size is taken after masking, with the masks this answer is sent with.
        if (limit !== undefined && masked.byteLength > limit.maxBytes) {
          const refusal = limit.refusal();
          sendNow(refusal.status, "application/json; charset=utf-8", JSON.stringify(redactStudioValue(JSON.parse(JSON.stringify(protocolErrorBody(refusal))) as unknown, current)), {});
          return;
        }
        const outgoing = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, (current.ordinary ?? current)(value)]));
        res.writeHead(status, { ...outgoing, "content-length": String(masked.byteLength) });
        res.end(masked);
      });
    },
    head: (status, headers) => {
      if (headed || res.destroyed || res.headersSent || res.writableEnded) return;
      headed = true;
      res.writeHead(status, { ...headers, "content-type": "application/json; charset=utf-8" });
      res.flushHeaders();
    },
    error: (error) => {
      if (res.destroyed || res.writableEnded || (res.headersSent && !headed) || (committed && !headed)) return;
      const protocolError = error instanceof StudioProtocolError
        ? error
        : isStoreHeld(error) ? heldStoreRefusal() : new StudioProtocolError("run_failed", error instanceof Error ? error.message : String(error), 500);
      // After an early head the status is sent: the body is the run start failure in place of the run, with the status
      // this answer has without the early head and its error document (StudioRunStartFailure).
      if (headed) reply.json(protocolError.status, studioRunStartFailure(protocolError));
      else reply.json(protocolError.status, protocolErrorBody(protocolError));
    },
    stream: () => {
      if (streaming !== undefined) return streaming;
      // Gated, the head may still be queued: an error after this must not start a second answer. Ungated, headersSent says it.
      if (fresh !== undefined) committed = true;
      const write = res.write.bind(res) as (chunk: unknown, ...rest: unknown[]) => boolean;
      const masked = (chunk: unknown): unknown =>
        typeof chunk === "string" ? frame(chunk) : Buffer.isBuffer(chunk) ? Buffer.from(frame(chunk.toString("utf8"))) : chunk;
      if (fresh === undefined) {
        res.write = ((chunk: unknown, ...rest: unknown[]) => write(masked(chunk), ...rest)) as ServerResponse["write"];
      } else {
        // Each frame is masked after the reload it waited for, in order; the end follows the frames written before it.
        const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
        res.write = ((chunk: unknown, ...rest: unknown[]) => {
          later(() => { if (!res.writableEnded && !res.destroyed) write(masked(chunk), ...rest); });
          return true;
        }) as ServerResponse["write"];
        res.end = ((...args: unknown[]) => {
          const [chunk, ...rest] = args;
          later(() => {
            if (res.writableEnded || res.destroyed) return;
            if (chunk === undefined || typeof chunk === "function") end(...args);
            else end(masked(chunk), ...rest);
          });
          return res;
        }) as ServerResponse["end"];
      }
      streaming = res;
      return res;
    }
  };
  if (reload !== undefined) replyReloads.set(reply, reload); return reply;
}

const replyReloads = new WeakMap<StudioReply, () => Promise<void>>();

/** Runs this reply's secret-mask reload, when configured, and returns the redactor it applies. */
export async function currentReplyRedactor(reply: StudioReply): Promise<StudioRedactor> {
  const reload = replyReloads.get(reply);
  if (reload !== undefined) {
    try { await reload(); }
    catch { throw new StudioProtocolError("storage_unavailable", "Studio could not load this deployment's secret masks, so it sent nothing.", 503); }
  }
  return reply.redact;
}
