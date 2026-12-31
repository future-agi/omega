// The gate every request passes before routing: one concern. In order: the Host must name this loopback
// server (403); an Origin must be this server or an allowlisted one (403); an allowlisted preflight is
// answered here (204); a page or document a browser loads by navigation passes; everything else needs this
// start's token (401, whose message names the key file and a command that prints a working link). Refusals come
// before the token check, so a foreign page learns nothing. The page's
// hashed script and style files under /assets/ load by navigation too; they are static and hold no project data.
// A framing origin's private-network preflight for the page itself is answered right after the Host check.

import type { IncomingMessage, ServerResponse } from "node:http";
import { isStudioPublicPath, STUDIO_AUTH_CHALLENGE, StudioProtocolError } from "@omega/studio-protocol";
import { studioRequestForbiddenReason } from "../http/local-guard.js";
import { isSharedRunRequest } from "../shares/routes.js";
import type { StudioOriginPolicy } from "./origins.js";
import { langGraphClientRefusal, otherHostWays, otherOriginWay } from "./other-clients.js";
import type { StudioTokenCheck } from "./token.js";
import { servingVisitor, VISITOR_NO_KEY } from "./visitors.js";

export interface StudioRequestGateOptions {
  readonly bindHost: string;
  readonly token: StudioTokenCheck;
  readonly origins: StudioOriginPolicy;
  /** `omega serve` runs this server behind its own front: the refusals then name nothing that omega dev offers. */
  readonly served?: boolean;
  /** Called once for each allowed origin other than this server's own the first time a request from it is authenticated. */
  readonly onAuthenticatedOrigin?: (origin: string) => void;
}

/** `continue`: route the request; `answered`: the gate wrote the response (a preflight). Refusals throw. */
export type StudioGateOutcome = "continue" | "answered";

export class StudioRequestGate {
  private readonly seenOrigins = new Set<string>();
  private readonly accepted = new WeakSet<IncomingMessage>();

  constructor(private readonly options: StudioRequestGateOptions) {}

  check(req: IncomingMessage, res: ServerResponse, pathname: string): StudioGateOutcome {
    const host = typeof req.headers.host === "string" ? req.headers.host : undefined;
    const hostRefusal = studioRequestForbiddenReason({ bindHost: this.options.bindHost, host });
    if (hostRefusal !== undefined) throw new StudioProtocolError(hostRefusal.code, this.withWay(hostRefusal.message, () => otherHostWays(req.socket?.localPort)), 403);
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const embedder = req.method === "OPTIONS" && origin !== undefined ? this.options.origins.embeds(origin) : undefined;
    if (embedder !== undefined && isPageLoadPreflight(req, pathname)) {
      req.resume();
      this.options.origins.pageLoadPreflight(res, embedder);
      return "answered";
    }
    const allowed = origin === undefined ? undefined : this.allowedOrigin(origin, host);
    if (origin !== undefined && allowed === undefined) {
      throw new StudioProtocolError("origin_forbidden",
        this.withWay(`Origin ${JSON.stringify(origin)} is not this local server or an allowed origin`, () => otherOriginWay(origin)), 403);
    }
    if (allowed !== undefined && allowed.cross) this.options.origins.decorate(res, allowed.origin);
    if (req.method === "OPTIONS") {
      if (allowed === undefined || !allowed.cross) throw new StudioProtocolError("method_not_allowed", "Only an allowed origin's preflight is answered", 405);
      req.resume();
      this.options.origins.preflight(req, res, allowed.origin);
      return "answered";
    }
    if ((req.method === "GET" || req.method === "HEAD") && isStudioPublicPath(pathname)) return "continue";
    // The one route that needs no token: a public run share link, by its exact path (shares/routes.ts).
    if (isSharedRunRequest(req.method, pathname)) return "continue";
    if (!this.options.token.accepts(typeof req.headers.authorization === "string" ? req.headers.authorization : undefined)) {
      res.setHeader("www-authenticate", STUDIO_AUTH_CHALLENGE);
      const langGraph = this.options.served === true || servingVisitor() ? undefined : langGraphClientRefusal(pathname);
      throw new StudioProtocolError("unauthorized", langGraph ?? studioKeyRefusal(host), 401);
    }
    this.accepted.add(req);
    // Studio's own page is not news; another origin using this server is worth a line in the terminal.
    if (allowed !== undefined && allowed.cross && !this.seenOrigins.has(allowed.origin)) {
      this.seenOrigins.add(allowed.origin);
      this.options.onAuthenticatedOrigin?.(allowed.origin);
    }
    return "continue";
  }

  /** True when `check` accepted this request's token (a public path, which skips the token, is not accepted). */
  tokenAccepted(req: IncomingMessage): boolean { return this.accepted.has(req); }

  /** The refusal, with what works instead; a visitor of a shared link can do none of it. */
  private withWay(refusal: string, way: () => string): string {
    return this.options.served === true || servingVisitor() ? refusal : `${refusal}. ${way()}`;
  }

  // Same origin (this server, plain http) or an allowlisted one.
  private allowedOrigin(origin: string, host: string | undefined): { readonly origin: string; readonly cross: boolean } | undefined {
    const same = studioRequestForbiddenReason({ bindHost: this.options.bindHost, host, origin }) === undefined;
    if (same) return { origin: origin.toLowerCase(), cross: false };
    const listed = this.options.origins.allows(origin);
    return listed === undefined ? undefined : { origin: listed, cross: true };
  }
}

/**
 * The 401 message for a request without this start's key: what the link needs, where the key is, and one shell command
 * that prints a working link with the key. A printed link off a terminal holds `<key>`, not the key, so pointing back
 * at it does not help. The link's address is the Host the request used (the Host check above accepted it); the message
 * names the key file and the variable, not a key value. A visitor is told none of that: only to ask who sent the link.
 */
function studioKeyRefusal(host: string | undefined): string {
  if (servingVisitor()) return VISITOR_NO_KEY;
  const origin = host !== undefined && /^[A-Za-z0-9.:[\]-]+$/.test(host) ? `http://${host}` : "http://127.0.0.1:<port>";
  return "This request carries no valid Studio key. The link needs this project's Studio key: it is in .omega/studio.key in the project, " +
    "readable only by you, or in OMEGA_STUDIO_TOKEN when omega dev was started with it. " +
    `To print a working link with the key, run this in the project: echo "${origin}/#t=$(cat .omega/studio.key)"`;
}

/** A browser asking, before it loads the page (or its API document) from another site, whether private network access is fine. */
function isPageLoadPreflight(req: IncomingMessage, pathname: string): boolean {
  const method = String(req.headers["access-control-request-method"] ?? "").toUpperCase();
  return isStudioPublicPath(pathname) && (method === "GET" || method === "HEAD") &&
    String(req.headers["access-control-request-private-network"] ?? "").toLowerCase() === "true" &&
    req.headers["access-control-request-headers"] === undefined;
}
