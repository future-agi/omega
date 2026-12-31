// The opt-in role checks of a Studio server. Without `StudioServerOptions.swarmAccess` nothing here runs, so `omega dev` and a
// server without roles answer as they always did. With it, every request that needed the token is decided by
// `authorizeSwarmRouteRequest` before any other route code, an idempotent replay included. The embedder says who the caller
// is, from what this server's front verified; a caller it does not name is refused.
//
// The request's body is not read here, so a route that can also answer an approval asks for the approver's role.

import type { IncomingMessage } from "node:http";
import type { OmegaAccessPolicy } from "@omega/core";
import type { StudioReply } from "../http/reply.js";
import { studioServerAuthUser, type ServeAuthUser } from "../receipts/auth-user.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import type { StudioServerState } from "./route.js";
import {
  authorizeSwarmRouteRequest,
  type SwarmPrincipal,
  type SwarmResourceOwner,
} from "./swarm-rbac.js";

/** Who sent a request, as this server knows it: the receipt actor (`local`, `token`, `user:<id>` ...), and serve's signed-in user. */
export interface StudioSwarmCaller {
  readonly actor: string;
  readonly user?: ServeAuthUser;
}

/** Turns role checks on for a Studio server (`StudioServerOptions.swarmAccess`): who a caller is, and whose server this is. */
export interface StudioSwarmAccess {
  /** The caller with their roles; undefined refuses the request with 401. */
  readonly principalOf: (
    caller: StudioSwarmCaller,
  ) => SwarmPrincipal | undefined | Promise<SwarmPrincipal | undefined>;
  /** The tenant and organization this server belongs to. */
  readonly owner: SwarmResourceOwner;
  /** Replaces SWARM_ACCESS_POLICY. */
  readonly policy?: OmegaAccessPolicy;
}

/** Decides one request whose token was accepted. True when it was refused and the answer is sent. */
export async function refuseStudioSwarmAccess(
  state: StudioServerState,
  req: IncomingMessage,
  url: URL,
  reply: StudioReply,
): Promise<boolean> {
  const access = Object.hasOwn(state, "swarmAccess") ? state.swarmAccess : undefined;
  if (access === undefined) return false;
  const user = studioServerAuthUser({ req, state, tokenAccepted: true });
  const principal = await access.principalOf({
    actor: studioReceiptActor({ req, state }),
    ...(user === undefined ? {} : { user }),
  });
  const result = authorizeSwarmRouteRequest(
    {
      method: req.method ?? "",
      pathname: url.pathname,
      search: url.search,
      principal,
      owner: access.owner,
    },
    Object.hasOwn(access, "policy") && access.policy !== undefined ? { policy: access.policy } : {},
  );
  if (result.allowed) return false;
  req.resume();
  reply.json(result.status, result.body, { ...result.headers });
  return true;
}
