// The `/health` mount: answered before any origin or token check (a load balancer probes it), with no project
// data: whether this revision takes work, and the deployment and revision a deploy stamped (health.ts). Only a
// request with a valid serve token also gets `activity.inFlight`; any other request gets the anonymous body.

import type { ServeMount } from "./types.js";

export const healthMount: ServeMount = {
  name: "health",
  matches: ({ method, pathname }) => pathname === "/health" && (method === "GET" || method === "HEAD"),
  access: () => "public",
  handle: (context) => {
    context.req.resume();
    const health = context.health({ activity: context.tokenAccepted });
    context.sendJson(health.status, health.body, context.method === "HEAD");
  }
};
