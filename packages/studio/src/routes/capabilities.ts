// What this server advertises in `info.capabilities` (seam): one line per capability flag.

import * as protocol from "@omega/studio-protocol";
import type { StudioServerState } from "./route.js";

export function studioCapabilities(state: StudioServerState): string[] {
  // Runs, streams, cancel, breakpoints, resume and Continue are all /studio/v1; the last two need atomic claims.
  const runs = state.executions.size > 0;
  const resume = runs && typeof state.devStore.runs.saveIf === "function";
  const flags: ReadonlyArray<readonly [string, boolean]> = [
    ["deploy", state.identity.mode === "dev" && state.deploy.available],
    ["entries", true],
    ["graph", true],
    ["handoffs", true],
    ["xray", true],
    ["schemas", true],
    ["runs", runs],
    ["events", runs],
    ["resume", resume],
    ["continue", resume],
    ["breakpoints", runs],
    ["threads", true],
    ["cancel", runs],
    ["steer", runs],
    ["stream-resume", true],
    ["idempotency", true],
    ["token-auth", true],
    ["openapi", !state.disabled.has("meta")],
    ["docs", !state.disabled.has("meta")],
    ["ui", !state.disabled.has("ui")],
    ["drift", true],
    ["chat", [...state.executions.keys()].some((id) => state.entries.get(id)?.kind === "agent")],
    ["presets", true],
    ["datasets", true],
    ["experiments", runs],
    ["dev-stream", true],
    // What the project's code prints (worker/output-log.ts): omega dev with its worker, content capture on.
    ["dev-output", state.identity.mode === "dev" && state.calls.contentLane === "local" && state.dev?.output !== undefined],
    ["worker", state.dev !== undefined],
    // The board of a remote swarm (society/swarm-board-route.ts): only with a hub to ask.
    ["swarm-board", state.swarmHub !== undefined],
    ["stream-modes", runs],
    ["run-policies", runs],
    ["interrupts", runs],
    // The interrupt rows as approval records (approvals/routes.ts): list, read, decide and stream.
    ["approvals", runs],
    ["receipts", true],
    ["live-breakpoints", runs],
    ["fork", runs],
    // Calls priced from the price table, each run's totals, and model keys (detection by name, session keys).
    ["prices", true],
    ["run-totals", true],
    [protocol.STUDIO_RUN_ANALYTICS_CAPABILITY, true],
    // A conversation's totals: its runs' totals added up.
    ["thread-totals", true],
    // A turn's trace tree (the Timing view), and Try this call: one model call sent again where the entry's code lives,
    // from the prompt the local content lane kept.
    ["trace", true],
    ["call-try", runs && state.calls.contentLane === "local"],
    // Historical views use the capture mode even when no entry loaded and the server cannot start a run.
    ["content-lane-off", state.calls.contentLane === "off"],
    ["model-keys", runs],
    // Which providers have a credential and an entry's model need, by name and status only (never a value): a read.
    // Giving and forgetting a session key (`model-keys`) is offered under omega serve to the deployment's operator only
    // (the front server's auth table, agent-server serve/auth/actions.ts).
    ["model-key-status", runs],
    // The samples Studio ships, and creating one in an empty project (start-sample/).
    ["samples", true],
    // A node's own code, read and written from the page: omega dev with its worker host, never omega serve (source-edit/).
    ["source-edit", state.dev !== undefined && state.identity.mode === "dev"],
    // omega serve reads OMEGA_SERVE_PLATFORM_TOKEN_DIGEST, whether or not it is set (agent-server's RUNTIME_CAPABILITIES, an image's label).
    ["platform-token-digest", state.identity.mode === "serve"]
  ];
  return flags.filter(([name, on]) => on).map(([name]) => name);
}
