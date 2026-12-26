// omega serve's cron and keyed store routes for `omega dev`: one concern. The same mounts omega serve installs above
// Studio's routes (serveCrons in crons.ts, serveMemoryStore in memory-store.ts), answered inside omega dev's Studio
// server after its own gate (loopback Host and Origin, the project key), so nothing here checks a serve bearer token.
// omega dev has no serve auth handlers: every request the gate admits is allowed, as every other dev route is.
// Each cron firing starts its run through Studio's own run start on Studio's port with the dev key, as serve does.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { StudioDevStore, StudioProject } from "@omega/studio";
import { serveCrons } from "./crons.js";
import { createLocalDeploymentsMount, type LocalDeploymentsMountOptions } from "./local-deployments.js";
import { serveMemoryStore } from "./memory-store.js";
import type { ServeMount, ServeMountContext } from "./mounts/types.js";
import { serveTokenDigest } from "./token.js";

export interface ServeDevRoutesOptions {
  readonly devStore: StudioDevStore;
  /** The project omega dev serves now (reloads swap it). */
  readonly project: () => StudioProject;
  /** Project root directory for reading/controlling `.omega/deploy/local/*` deployments in Studio. */
  readonly projectRoot?: string;
  /** Optional override for local deployment runtime reads and stop/resume controls (used in tests). */
  readonly localDeployments?: Partial<Pick<LocalDeploymentsMountOptions, "runtimeStop" | "runtimeRuns" | "runtimeContainer" | "runtimeReadTimeoutMs" | "control">>;
  /** omega dev's Studio server and its key: where each firing's run starts. */
  readonly studio: { readonly host: string; readonly port: number; readonly token: string };
  readonly env?: NodeJS.ProcessEnv;
  /** The cron loop's clock and how often it reads the crons (tests set them), as omega serve takes them. */
  readonly crons?: { readonly clock?: () => number; readonly tickMs?: number };
  /** Told about a firing the loop could not start, and, as an error named `CronSkipped`, about times it skipped because they were late. */
  readonly onError?: (error: unknown) => void;
}

export interface ServeDevRoutes {
  /** Answers a cron or keyed store request (true), or leaves it to Studio's routes (false). */
  handle(req: IncomingMessage, res: ServerResponse, pathname: string, redact?: (value: unknown) => unknown): Promise<boolean>;
  /** Fires nothing more; resolves when the run starts already begun have settled. */
  stop(): Promise<void>;
}

const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;
function sendJson(res: ServerResponse, redact: (value: unknown) => unknown, status: number, value: unknown, headOnly = false,
  headers: Record<string, string> = {}, mediaType = "application/json; charset=utf-8"): void {
  const body = JSON.stringify(redact(value));
  res.writeHead(status, { ...HEADERS, ...headers, "content-type": mediaType, "content-length": String(Buffer.byteLength(body)) });
  res.end(headOnly ? undefined : body);
}

/** Starts the cron loop and returns the handler omega dev runs before Studio's routes. */
export function serveDevRoutes(options: ServeDevRoutesOptions): ServeDevRoutes {
  const env = options.env ?? process.env;
  const clock = options.crons !== undefined && Object.hasOwn(options.crons, "clock") ? options.crons.clock : undefined;
  const tickMs = options.crons !== undefined && Object.hasOwn(options.crons, "tickMs") ? options.crons.tickMs : undefined;
  const crons = serveCrons({
    devStore: options.devStore, project: options.project, tokenDigest: serveTokenDigest(options.studio.token),
    // omega dev sends no run events, so a cron naming a webhook is refused with serve's own sentence.
    runEvents: false, upstream: options.studio, checkRun: env.OMEGA_RUN_SOURCE === "check",
    ...(options.onError === undefined ? {} : { onError: options.onError, onSkipped: (message: string) => options.onError!(Object.assign(new Error(message), { name: "CronSkipped" })) }),
    ...(clock === undefined ? {} : { clock }), ...(tickMs === undefined ? {} : { tickMs })
  });
  // No OMEGA_STORE_EMBEDDER here: it would load project code into the process that holds the dev key, which omega dev
  // keeps in its worker only. The keyed store searches lexically, as omega serve does without an embedder.
  const projectRoot = Object.hasOwn(options, "projectRoot") ? options.projectRoot : undefined;
  const localOverrides = Object.hasOwn(options, "localDeployments") ? options.localDeployments : undefined;
  const localDeploymentsMount: readonly ServeMount[] = projectRoot === undefined ? [] : [
    createLocalDeploymentsMount({
      projectRoot,
      project: () => options.project().name,
      onReadError: (name, error) => {
        options.onError?.(error instanceof Error ? error : new Error(`Local deployment ${name} read failed`));
      },
      runtimeStop: localOverrides?.runtimeStop ?? (async (name, record) => {
        if (!Object.hasOwn(record, "managed")) return undefined;
        const [{ liveRuntimeStop }, { spawnDocker }] = await Promise.all([
          import("../deploy/local-docker-ops.js"),
          import("../deploy/docker-runner.js")
        ]);
        return await liveRuntimeStop(spawnDocker(), projectRoot, name, record);
      }),
      runtimeRuns: localOverrides?.runtimeRuns ?? (async (name, record) => {
        if (!Object.hasOwn(record, "managed")) return undefined;
        const [{ liveRunCount }, { spawnDocker }] = await Promise.all([
          import("../deploy/local-runtime-runs.js"),
          import("../deploy/docker-runner.js")
        ]);
        return await liveRunCount(spawnDocker(), projectRoot, name, record);
      }),
      runtimeContainer: localOverrides?.runtimeContainer ?? (async (_name, record) => {
        const [{ readLiveContainer }, { spawnDocker }] = await Promise.all([
          import("./local-deployments-container.js"),
          import("../deploy/docker-runner.js")
        ]);
        return await readLiveContainer(spawnDocker(), record);
      }),
      ...(localOverrides?.runtimeReadTimeoutMs !== undefined ? { runtimeReadTimeoutMs: localOverrides.runtimeReadTimeoutMs } : {}),
      control: localOverrides?.control ?? {
        stop: async (name, input) => {
          const { stopLocalDocker } = await import("../deploy/local-docker.js");
          await stopLocalDocker({
            projectRoot,
            name,
            request: {
              by: "studio",
              cancelInFlight: input.cancelInFlight ?? false,
              ...(input.reason !== undefined ? { reason: input.reason } : {})
            }
          });
        },
        resume: async (name) => {
          const { resumeLocalDocker } = await import("../deploy/local-docker.js");
          await resumeLocalDocker({
            projectRoot,
            name,
            request: { by: "studio" }
          });
        }
      }
    })
  ];
  const mounts: readonly ServeMount[] = [serveMemoryStore(options.devStore), crons.mount, ...localDeploymentsMount];
  crons.start();
  return {
    // Studio passes its redactor: a stored value or cron input echoing a session key or env value is masked, as every dev body is.
    handle: async (req, res, pathname, redact = (value) => value) => {
      const request = { method: req.method ?? "GET", pathname, studioPage: false };
      const mount = mounts.find((candidate) => candidate.matches(request));
      if (mount === undefined) return false;
      let search = "";
      const rawUrl = Object.hasOwn(req, "url") ? req.url : undefined;
      if (typeof rawUrl === "string") {
        const q = rawUrl.indexOf("?");
        if (q >= 0) search = rawUrl.slice(q);
      }
      const context: ServeMountContext = {
        ...request, search, req, res, cors: {}, tokenAccepted: true, principal: { kind: "token" },
        upstream: options.studio, draining: () => false,
        // Neither mount reads health; omega dev answers its own.
        health: () => { throw new Error("omega dev has no serve health"); },
        authorize: async () => undefined, authorizeAction: async () => undefined,
        sendJson: (status, value, headOnly, headers, mediaType) => sendJson(res, redact, status, value, headOnly, headers, mediaType),
        sendError: (status, code, message, headers) => sendJson(res, redact, status, { error: { code, message } }, false, headers)
      };
      await mount.handle(context);
      return true;
    },
    stop: () => crons.stop()
  };
}
