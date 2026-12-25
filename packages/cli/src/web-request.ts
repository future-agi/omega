import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { cutForDisplay } from "./display-cut.js";
import { maskCaughtErrorText } from "./environment-variable-name.js";

/** An address that cannot be read gets 400. */
export function refuseAddress(req: IncomingMessage, res: ServerResponse): void {
  req.resume();
  res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(
    JSON.stringify({ error: "bad request", reason: "the address of the request cannot be read" }),
  );
}

/** The body as a JSON object, and an empty body as `{}`. Throws on anything else. */
export function bodyObject(body: string): Record<string, unknown> {
  const value: unknown = JSON.parse(body || "{}");
  if (value === null || typeof value !== "object")
    throw new TypeError("the body is not a JSON object");
  return value as Record<string, unknown>;
}

/** Says in the terminal of `omega web` that something failed, so that the net below hides no fault. */
export function tellFault(error: unknown): void {
  const text = maskCaughtErrorText(error, error instanceof Error ? error.message : String(error));
  process.stderr.write(
    `omega web: a request failed: ${cutForDisplay(text.replace(/\p{Cc}+/gu, " "), 300)}\n`,
  );
}

/** An answer that fails ends its own request (500 while nothing is sent, a closed connection after that); the server goes on. */
export function endsAlone(res: ServerResponse, answer: Promise<void>): void {
  answer.catch((error: unknown) => {
    const hasLeft = res.destroyed; // a client that left is no fault
    if (hasLeft || res.headersSent) {
      res.destroy();
    } else {
      res.writeHead(500, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "the request failed on this server" }));
    }
    if (!hasLeft) tellFault(error);
  });
}

/** A listener whose errors stay with the request that caused them. */
export function eachAlone(listener: RequestListener): RequestListener {
  return (req, res) => endsAlone(res, (async () => listener(req, res))());
}
