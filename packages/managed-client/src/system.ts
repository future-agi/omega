// @omega/managed-client - browser-safe service discovery and health probes.

import type {
  OmegaApiPromise,
  OmegaClientRouteSpec,
  OmegaRequestOptions,
  OmegaTransport
} from "./client.js";

/** Additive metadata Omega may attach to JSON object responses. */
export interface OmegaSystemResponseMetadata {
  readonly request_id?: string;
  readonly receipt?: {
    readonly auditEntryId: string;
    readonly hash?: string;
    readonly previousHash?: string | null;
    readonly recordedAt?: string;
  };
}

/** Successful response from the main server process health endpoint. */
export interface OmegaServerHealth extends OmegaSystemResponseMetadata {
  readonly ok: true;
  readonly service: "omega-server";
}

/** Successful liveness response. A down process is surfaced as an HTTP 503 error. */
export interface OmegaDaemonLiveness extends OmegaSystemResponseMetadata {
  readonly status: "ok";
  readonly service: "omega-os-daemon";
  readonly at: string;
}

/** Successful readiness response. A non-ready daemon is surfaced as an HTTP 503 error. */
export interface OmegaDaemonReadiness extends OmegaSystemResponseMetadata {
  readonly status: "ready";
  readonly ready: true;
  readonly detail?: Readonly<Record<string, string | number | boolean>>;
}

export interface OmegaOpenApiInfo {
  readonly title: string;
  readonly version: string;
  readonly description?: string;
  readonly [field: string]: unknown;
}

/** The stable, generally useful fields of an OpenAPI operation. */
export interface OmegaOpenApiOperation {
  readonly operationId?: string;
  readonly summary?: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly security?: readonly Readonly<Record<string, readonly string[]>>[];
  readonly parameters?: readonly unknown[];
  readonly requestBody?: unknown;
  readonly responses?: Readonly<Record<string, unknown>>;
  readonly [field: string]: unknown;
}

/** One OpenAPI path item. Schema and extension fields remain available as unknown values. */
export interface OmegaOpenApiPathItem {
  readonly get?: OmegaOpenApiOperation;
  readonly post?: OmegaOpenApiOperation;
  readonly put?: OmegaOpenApiOperation;
  readonly patch?: OmegaOpenApiOperation;
  readonly delete?: OmegaOpenApiOperation;
  readonly parameters?: readonly unknown[];
  readonly [field: string]: unknown;
}

/** Structural view of the live OpenAPI document without claiming full static schema knowledge. */
export interface OmegaOpenApiDocument extends OmegaSystemResponseMetadata {
  readonly openapi: "3.1.0";
  readonly info: OmegaOpenApiInfo;
  readonly paths: Readonly<Record<string, OmegaOpenApiPathItem>>;
  readonly components: Readonly<Record<string, unknown>>;
  readonly [field: string]: unknown;
}

export const SYSTEM_CLIENT_SURFACE = {
  system: {
    getHealth: { method: "GET", path: "/health" },
    getLiveness: { method: "GET", path: "/healthz" },
    getReadiness: { method: "GET", path: "/readyz" },
    getOpenApiDocument: { method: "GET", path: "/openapi.json" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

/** Public server discovery, liveness, and readiness operations. */
export class OmegaSystemResource {
  constructor(private readonly t: OmegaTransport) {}

  getHealth<T = OmegaServerHealth>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#get<T>("/health", options);
  }

  getLiveness<T = OmegaDaemonLiveness>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#get<T>("/healthz", options);
  }

  getReadiness<T = OmegaDaemonReadiness>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#get<T>("/readyz", options);
  }

  getOpenApiDocument<T = OmegaOpenApiDocument>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.#get<T>("/openapi.json", options);
  }

  #get<T>(path: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path,
      auth: false,
      ...requestOverrides(options)
    });
  }
}

function requestOverrides(options?: OmegaRequestOptions): Record<string, unknown> {
  if (options === undefined) return {};
  return {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {})
  };
}
