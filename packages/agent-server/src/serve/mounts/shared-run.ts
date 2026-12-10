// The public run share mount: one concern. `GET /studio/v1/shared/<token>` is the only Studio route that needs no
// serve token and no auth handler, and it is exempt by its exact path alone: one segment after /studio/v1/shared/. It goes
// to Studio, which looks the token up, rate limits by the source address this mount names, and answers one 404 for every
// refusal. Nothing else about the request (headers, cookies, an Authorization a caller sent) reaches Studio.

import { STUDIO_SHARED_RUN_HEADERS } from "@omega/studio-protocol";
import { forwardRequest } from "../proxy.js";
import type { ServeMount } from "./types.js";

const SHARED_RUN_PREFIX = "/studio/v1/shared/";
// Exactly the prefix and one non-empty segment (string checks, so no RegExp method is looked up).
const isSharedRunPath = (pathname: string): boolean => pathname.startsWith(SHARED_RUN_PREFIX) && pathname.length > SHARED_RUN_PREFIX.length && !pathname.includes("/", SHARED_RUN_PREFIX.length);

export const sharedRunMount: ServeMount = {
  name: "shared-run",
  matches: ({ method, pathname }) => method === "GET" && isSharedRunPath(pathname),
  access: () => "public",
  handle: (context) => forwardRequest(context.req, context.res, {
    upstream: context.upstream, responseHeaders: { ...STUDIO_SHARED_RUN_HEADERS },
    authorization: null,
    headers: {
      // Studio takes these only from this mount: the private listener sees the front as every caller's address.
      "x-omega-source-address": context.req.socket?.remoteAddress ?? "unknown",
      cookie: null, origin: null, referer: null
    },
    onUnavailable: (_response) => context.sendError(404, "not_found", "not found", { ...STUDIO_SHARED_RUN_HEADERS })
  })
};
