// `GET /studio/v1/info`: protocol, server, project, capabilities, store and tracing state; under `omega serve`,
// the server name `omega serve`, the deployment and revision it answers for, and the caller the front verified for this request.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveFutureAgiTracingConfig } from "@omega/core";
import {
  STUDIO_DOCS_PATH, STUDIO_FOREIGN_PROJECT_FILES, STUDIO_OPENAPI_PATH, STUDIO_PROTOCOL_ID, STUDIO_SERVER_NAMES, STUDIO_SUPPORTED_PROTOCOL_VERSIONS, type StudioCaller, type StudioInfo
} from "@omega/studio-protocol";
import { studioCaller } from "../receipts/caller.js";
import { studioCapabilities } from "./capabilities.js";
import type { StudioRoute, StudioServerState } from "./route.js";
import { DEFAULT_STUDIO_RETENTION } from "../store/retention.js";

/**
 * The version of the package this code ships in: the `version` of the nearest package.json at or above this module,
 * else "0.0.0-dev". In the workspace that is packages/studio/package.json (kept equal to the CLI's); in the published
 * CLI bundle it is the bundle's release-stamped package.json, so `omega serve` reports the same version as `omega --version`.
 */
export function studioPackageVersion(moduleUrl: string = import.meta.url): string {
  let dir = path.dirname(fileURLToPath(moduleUrl));
  for (;;) {
    const candidate = path.join(dir, "package.json");
    if (existsSync(candidate)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(candidate, "utf8"));
        const version = typeof parsed === "object" && parsed !== null && Object.hasOwn(parsed, "version") ? (parsed as { readonly version: unknown }).version : undefined;
        return typeof version === "string" && version.length > 0 ? version : "0.0.0-dev";
      } catch {
        return "0.0.0-dev";
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return "0.0.0-dev";
    }
    dir = parent;
  }
}

/** The version `omega dev`/`omega serve` report (`/studio/v1/info`), read from the package, never a literal. */
export const STUDIO_SERVER_VERSION: string = studioPackageVersion();

/** What the timed clean-up does with this server's store; null when it removes nothing (told to, or a store it cannot delete from). */
function retentionInfo({ retained, devStore }: StudioServerState): Pick<StudioInfo["store"], "retention"> {
  if (retained === undefined) return {};
  const cleans = !retained.keepsAll && (devStore.runStoreExternal ? devStore.records.retention !== undefined : devStore.ownsCoreRecords);
  if (!cleans) return { retention: null };
  const { maxAgeMs, maxBytes } = DEFAULT_STUDIO_RETENTION, { removed } = retained;
  return { retention: { maxAgeDays: Math.round(maxAgeMs / 86_400_000), maxBytes, ...(removed === undefined ? {} : { removed: { at: removed.at, runs: removed.runs } }) } };
}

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
      ...pythonOf(state), found: STUDIO_FOREIGN_PROJECT_FILES.filter((file) => existsSync(path.join(state.project.root, file)))
    },
    capabilities: studioCapabilities(state),
    store: { kind: memory ? "memory" : "sqlite", location: memory ? null : state.devStore.location, deletesRuns: state.devStore.ownsCoreRecords, ...retentionInfo(state) },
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
  { method: "GET", path: "/studio/v1/info", group: "api", operationId: "getInfo", handle: (context) => context.reply.json(200, servingVisitor() ? visitorInfo(studioInfo(context.state, context.state.identity.mode === "serve" ? studioCaller(context) : undefined)) : studioInfo(context.state, context.state.identity.mode === "serve" ? studioCaller(context) : undefined)) }
];

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { servingVisitor, visitorInfo } from "../auth/visitors.js";
import { pythonSeen } from "../project/python-seen.js";

/**
 * Only where the page has no agent to show, on the developer's own machine. Discovery looks in Python files only without a manifest and
 * without a langgraph.json (project/manifest.ts, foreign-sources.ts). A langgraph.json that was not loaded gives its own reason
 * (`skipped`); beside a manifest only a framework without an adapter is worth a word, since the manifest is the way to run it.
 */
function pythonOf(state: StudioServerState): Pick<StudioInfo["project"], "python"> {
  const { root, entries, source } = state.project;
  if (state.identity.mode === "serve" || entries.length > 0 || existsSync(path.join(root, "langgraph.json"))) return {};
  const python = pythonSeen(root);
  return python === undefined || (source === "manifest" && python.frameworks.length === 0) ? {} : { python };
}
