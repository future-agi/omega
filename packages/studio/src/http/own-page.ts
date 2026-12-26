// Routes that act on this machine, or show what it prints, answer only Studio's own page here: one concern. Beyond the
// token and the Host and Origin checks every request passes, the request must come over loopback, and from this server's
// own origin (or name none): a page that frames Studio and was handed its key is refused.

import { StudioProtocolError } from "@omega/studio-protocol";
import type { StudioRouteContext } from "../routes/route.js";

const LOOPBACK = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/;

/** `what` begins the sentence the refusal says, such as "Code is edited". */
export function assertStudioOwnPage(context: StudioRouteContext, what: string): void {
  const { req } = context;
  const remote = req.socket?.remoteAddress ?? "";
  if (!LOOPBACK.test(remote))
    throw new StudioProtocolError("host_forbidden", `${what} only from this machine.`, 403);
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
  const own =
    Object.hasOwn(req.headers, "host") && typeof req.headers.host === "string"
      ? `http://${req.headers.host}`
      : undefined;
  if (origin !== undefined && origin !== own) {
    throw new StudioProtocolError(
      "origin_forbidden",
      `${what} only from Studio's own page, never from a page that frames it.`,
      403,
    );
  }
}

/** What a tunnel or a proxy says about where a request began (`omega dev --tunnel` asks over loopback, with this server's own host name). */
const BEGAN_AT = ["x-forwarded-for", "x-real-ip", "cf-connecting-ip"];

/** Throws when a tunnel or a proxy passed the request on for another machine. A page there names no origin when it only reads. */
export function assertStudioNotForwarded({ req }: StudioRouteContext, what: string): void {
  const elsewhere =
    Object.hasOwn(req.headers, "forwarded") ||
    BEGAN_AT.some(
      (name) =>
        Object.hasOwn(req.headers, name) &&
        String(req.headers[name])
          .split(",")
          .some((address) => !LOOPBACK.test(address.trim())),
    );
  if (elsewhere)
    throw new StudioProtocolError(
      "host_forbidden",
      `${what} only in a browser on this machine, not through a tunnel or a proxy. The terminal of omega dev shows it too.`,
      403,
    );
}
