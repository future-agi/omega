// The route groups a langgraph.json `http.disable_*` toggle switches off. Omega's routes live under /studio/v1, /mcp, /a2a
// and the channel mounts, so a group is derived from the path and the mount that answers it. Health, metrics, deployment
// control, receipts and the other Studio surfaces belong to no group: the platform depends on them, so no toggle reaches them.
// These are LangGraph's groups, not Studio's internal route groups: "meta" here is LangGraph's meta surface (/studio/v1/info,
// /docs and the OpenAPI document), although Studio itself files /studio/v1/info under its always-on "api" group.
// disable_runs and disable_store apply to these HTTP routes only: the A2A and MCP mounts start and read runs through
// Studio's private port and follow disable_a2a / disable_mcp instead.

import type { StudioLangGraphHttpGroup } from "@omega/studio";

const THREAD_RUNS = /^\/studio\/v1\/threads\/[^/]+\/runs(?:\/|$)/u;
const WIRE_THREAD_RUNS = /^\/threads\/[^/]+\/runs(?:\/|$)/u;
const under = (pathname: string, prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`);

const NONE: readonly StudioLangGraphHttpGroup[] = Object.freeze([]);
const THREADS_AND_RUNS: readonly StudioLangGraphHttpGroup[] = Object.freeze(["threads", "runs"] as const);

/**
 * The groups a request belongs to (empty when no `disable_*` toggle applies to it). A path can be in two groups: a thread's run
 * paths (`/threads/{id}/runs...`) belong to both `threads` and `runs`, so either toggle closes them.
 */
export function serveGroupOf(pathname: string, mountName: string): readonly StudioLangGraphHttpGroup[] {
  if (mountName === "langgraph") return wireGroupOf(pathname);
  if (mountName === "a2a" || under(pathname, "/a2a")) return ["a2a"];
  if (mountName === "mcp" || under(pathname, "/mcp")) return ["mcp"];
  if (mountName.startsWith("channels-")) return ["webhooks"];
  if (under(pathname, "/studio/v1/store") || under(pathname, "/v1/memories")) return ["store"];
  if (pathname === "/studio/v1/info" || pathname === "/docs" || pathname.startsWith("/studio/v1/openapi")) return ["meta"];
  // The page's own paths; Studio's router also leaves its whole "ui" group off under disable_ui (agent-server.ts).
  if (pathname === "/" || pathname === "/index.html" || under(pathname, "/assets")) return ["ui"];
  if (THREAD_RUNS.test(pathname)) return THREADS_AND_RUNS;
  if (under(pathname, "/studio/v1/runs") || under(pathname, "/studio/v1/crons") || under(pathname, "/studio/v1/interrupts") || under(pathname, "/studio/v1/approvals")) return ["runs"];
  if (under(pathname, "/studio/v1/threads")) return ["threads"];
  if (under(pathname, "/studio/v1/presets") || under(pathname, "/studio/v1/entries")) return ["assistants"];
  return NONE;
}

/**
 * The groups of a path the LangGraph wire mount answers, where it is the mount that was selected (a project's own route at
 * one of these paths is its own and is not grouped). The wire paths follow their Studio twins: /threads is threads,
 * /runs (and its crons) are runs, a thread's runs are both threads and runs, /store is store, /assistants is assistants,
 * /info and /openapi.json are meta. /ok is ungrouped like health. Matching is on whole segments of the path the router
 * matches (the front passes both the same string), so /threadsX and an encoded spelling (which no wire route matches
 * either) are in no group.
 */
function wireGroupOf(pathname: string): readonly StudioLangGraphHttpGroup[] {
  if (pathname === "/info" || pathname === "/openapi.json") return ["meta"];
  if (WIRE_THREAD_RUNS.test(pathname)) return THREADS_AND_RUNS;
  if (under(pathname, "/runs")) return ["runs"];
  if (under(pathname, "/threads")) return ["threads"];
  if (under(pathname, "/assistants")) return ["assistants"];
  if (under(pathname, "/store")) return ["store"];
  return NONE;
}
