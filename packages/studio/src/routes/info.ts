// `GET /studio/v1/info`: protocol, server, project, capabilities, store and tracing state; under `omega serve`,
// the server name `omega serve`, the deployment and revision it answers for, and the caller the front verified for this request.

import { existsSync } from "node:fs";
import path from "node:path";
import { resolveFutureAgiTracingConfig } from "@omega/core";
import {
  STUDIO_DOCS_PATH, STUDIO_FOREIGN_PROJECT_FILES, STUDIO_OPENAPI_PATH, STUDIO_PROTOCOL_ID, STUDIO_SERVER_NAMES, STUDIO_SUPPORTED_PROTOCOL_VERSIONS, type StudioCaller, type StudioInfo
} from "@omega/studio-protocol";
import { studioCaller } from "../receipts/caller.js";
import { studioCapabilities } from "./capabilities.js";
import type { StudioRoute, StudioServerState } from "./route.js";

/** The `packages/studio` package version (a test keeps it equal to package.json). */
export const STUDIO_SERVER_VERSION = "1.0.0";

export function studioInfo(state: StudioServerState, caller?: StudioCaller | null): StudioInfo {
  const memory = state.devStore.location === ":memory:";
  const meta = !state.disabled.has("meta");
  return {
    protocol: STUDIO_PROTOCOL_ID,
    supported: [...STUDIO_SUPPORTED_PROTOCOL_VERSIONS],
    server: { name: STUDIO_SERVER_NAMES[state.identity.mode], version: state.serverVersion },
    project: {
      name: state.project.name,
      source: state.project.source,
      entries: state.project.entries.length,
      loadErrors: state.project.entries.filter((entry) => entry.loadError !== undefined).length,
      // Named only (Home says Studio does not open it yet); never read, never written.
      ...(state.project.skippedConfigs === undefined || state.project.entries.length > 0 ? {} : { skipped: state.project.skippedConfigs }),
      found: STUDIO_FOREIGN_PROJECT_FILES.filter((file) => existsSync(path.join(state.project.root, file)))
    },
    capabilities: studioCapabilities(state),
    store: { kind: memory ? "memory" : "sqlite", location: memory ? null : state.devStore.location, deletesRuns: state.devStore.ownsCoreRecords },
    // Read now, after the manifest env was applied (by the worker, when one runs the code): on means traces go to Future AGI.
    tracing: { futureAgi: state.dev?.tracing() ?? (resolveFutureAgiTracingConfig(process.env) === undefined ? "off" : "on") },
    docs: { openapi: meta ? STUDIO_OPENAPI_PATH : null, html: meta ? STUDIO_DOCS_PATH : null },
    limits: { maxBodyBytes: state.maxBodyBytes, outputTruncationBytes: state.outputTruncationBytes },
    worker: state.dev?.info() ?? null,
    // `omega serve` names the deployment and revision it answers for (null when it was started by hand).
    ...(state.identity.mode === "serve" ? { deployment: state.identity.deployment ?? null } : {}),
    // `omega serve` names who the front verified for this request (null: nobody); `omega dev` has no sign-in, so no field.
    ...(state.identity.mode === "serve" ? { caller: caller ?? null } : {})
  };
}

export const infoRoutes: readonly StudioRoute[] = [
  { method: "GET", path: "/studio/v1/info", group: "api", operationId: "getInfo", handle: (context) => context.reply.json(200, studioInfo(context.state, context.state.identity.mode === "serve" ? studioCaller(context) : undefined)) }
];
