// What a front-server mount is: one concern. A mount answers a set of requests on the agent server's public
// listener. Its access says what a request must pass first: `public` is answered before any origin or token
// check and must hold no project data (`/health`); `open` passes the origin check but needs no token (the
// OpenAPI document, /docs, and with `--studio` the page and its assets); `token` needs the bearer token and the
// auth action table's yes. The front server owns the checks, the drain refusal and errors; a mount only answers.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { StudioRunCandidateFilter, StudioRunCandidatePage } from "@omega/studio";
import type { createMcpContinuationStore } from "./mcp-continuation.js";
import type { ServeAction, ServePrincipal, ServeResource, ServeStoreTarget } from "../auth/actions.js";
import type { ServeHealthBody } from "../health.js";
import type { A2aExtension } from "./a2a-card.js";
import type { ServeUpstream } from "../proxy.js";
import type { RuntimeMetricsSnapshot } from "../runtime-metrics.js";

export type ServeMountAccess = "public" | "open" | "token";

/** A request as a mount sees it before answering. */
export interface ServeMountRequest {
  readonly method: string;
  readonly pathname: string;
  /** The request's query string with its `?` (empty without one). */
  readonly search?: string;
  /** `--studio`: the Studio page and its assets are served. */
  readonly studioPage: boolean;
}

/** What a mount answers with: the request, its response, and what the front server knows. */
export interface ServeMountContext extends ServeMountRequest {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  /** A batch resolve's body, read and authorized per interrupt before admission; forwarded unchanged. */
  readonly body?: Buffer;
  /** A serialized, fully buffered create must finish upstream even if its caller disconnects. */
  readonly finishOnDisconnect?: boolean;
  /** A run creating its thread: a client that leaves ends the upstream request only once this settles (the thread exists). */
  readonly finishUntil?: Promise<void>;
  /** CORS headers for an allowed cross-origin caller (empty otherwise); a mount puts them on every answer. */
  readonly cors: Readonly<Record<string, string>>;
  /** Whether the request passed authentication (the deployment token by default). */
  readonly tokenAccepted: boolean;
  /** The authenticated request-local identity, absent for unauthenticated public/open requests. */
  readonly principal?: ServePrincipal | undefined;
  readonly mcpContinuation?: ReturnType<typeof createMcpContinuationStore> | undefined;
  /** Server-owned metadata an allow stamped on this thread create or copy; forwarded only by the Studio mount. */
  readonly threadStamp?: Readonly<Record<string, string>> | undefined;
  /** The runs this thread command was authorized on; forwarded only by the Studio mount, which takes the command on one of them. */
  readonly commandRuns?: readonly string[] | undefined;
  /** This request's decision allowed a thread run to create its missing thread (threads:create). */
  readonly threadCreate?: boolean;
  /** The entry this request's decision allowed a preset move to ("" for none); set only when a policy decides moves. */
  readonly presetMove?: string | undefined;
  /** This request's read and update decisions on the preset a default-preset request names; set only when a policy decides them. */
  readonly presetTarget?: boolean | undefined;
  /** The decision on the assistant each run this request starts uses (preset-decision.ts), forwarded by the Studio mount. Absent: the request starts none. */
  readonly presetDecision?: string | undefined;
  /** The decision a Studio run start this mount sends itself carries (`x-omega-preset-decision`), for this caller; undefined for a request that starts none. */
  readonly presetDecisionFor?: ((method: string, pathname: string, body: string | Uint8Array | undefined) => Promise<string | undefined>) | undefined;
  /** The thread-read decision for a run start that names a checkpoint: `allowed`, or the refusal's status. Absent: none was made. */
  readonly checkpointRead?: "allowed" | 403 | 404 | undefined;
  /**
   * Whether this request's caller may read one preset (`servePresetReadable`, the one preset read decision). Present only when the
   * server has authorization handlers; a request without an identity is refused. The Studio mount and the LangGraph mount answer
   * ids and names only for a preset it refuses.
   */
  readonly presetReadable?: ((presetId: string) => Promise<boolean>) | undefined;
  /** Exact metadata values an allow scoped this thread list to; forwarded only by the Studio mount. */
  readonly threadScope?: Readonly<Record<string, string>> | undefined;
  /** The scope a thread run's allow gave the tracing project it names; forwarded only by the Studio and LangGraph mounts. */
  readonly projectScope?: Readonly<Record<string, string>> | undefined;
  /** Whether the deployment has auth handlers (they, not the run's actor, decide who may share a run). */
  readonly authHandlers?: boolean;
  readonly upstream: ServeUpstream & { readonly token: string };
  /** Sees the Studio answer's status and headers before they are sent; set only for an admitted dispatch start. */
  readonly onUpstreamResponse?: ((status: number, headers: import("node:http").IncomingHttpHeaders) => void) | undefined;
  /** Trusted, startup-validated HTTPS origin for advertised URLs; absent retains relative URLs. */
  readonly publicOrigin?: string | undefined;
  /** A2A extensions this agent supports (card capabilities.extensions); requests are negotiated against them. */
  readonly a2aExtensions?: readonly A2aExtension[] | undefined;
  /** Set only when the server has a loopback origin but this request's Host is another address, so cards stay relative; writes the once-per-server proxy hint. */
  readonly relativeCardHint?: (() => void) | undefined;
  /** Authorize a private Studio operation; unknown paths fail closed. No refusal details leave the front. */
  authorize(method: string, pathname: string): Promise<403 | 404 | undefined>;
  /** Authorize a mount's action with this request's identity, method and pathname. */
  /**
   * The bound handlers' decision for one operation, without any list scope: whether it refused (403 or 404; a handler that throws counts
   * as refused) and whether an allow carries an own `filter` that is not undefined. Only a plain unfiltered allow is neither.
   * Nothing is read for `pathname`; it names the operation only. `stampSatisfies` is false when the refusal is a LangGraph filter on an
   * entry that the caller's own stamp (its createThread decision's metadata) does not satisfy.
   */
  decisionFilter?(request: { readonly operationId: string; readonly resource: ServeResource; readonly action: ServeAction; readonly method: string; readonly pathname: string }):
    Promise<{ readonly refused?: 403 | 404 | undefined; readonly filtered: boolean; readonly stampSatisfies?: boolean | undefined }>;
  authorizeAction(request: { readonly operationId: string; readonly resource: ServeResource; readonly action: ServeAction; readonly storeTarget?: ServeStoreTarget }): Promise<403 | 404 | undefined>;
  readonly draining: () => boolean;
  /** The health body; `activity: true` (a request with a valid serve token) adds `activity.inFlight`. */
  readonly health: (request?: { readonly activity?: boolean }) => { readonly status: number; readonly body: ServeHealthBody };
  readonly runtimeMetrics?: (() => RuntimeMetricsSnapshot) | undefined;
  /** Authorize like `authorize`, also returning the list scope a policy filter carries (absent: unscoped). */
  authorizeScoped?(method: string, pathname: string): Promise<{ readonly refused?: 403 | 404 | undefined; readonly scope?: Readonly<Record<string, string>> | null | undefined }>;
  /** A2A ListTasks under a list scope: whether the run's thread carries the scope's server-stamped values (agent-server.ts). */
  readonly a2aTaskInScope?: ((runId: string, scope: Readonly<Record<string, string>>) => boolean | Promise<boolean>) | undefined;
  /** A2A ListTasks: the internal entry-scoped run query and the key that signs its page tokens (agent-server.ts). */
  readonly a2aTaskQuery?: ((query: StudioRunCandidateFilter) => Promise<StudioRunCandidatePage>) | undefined;
  readonly a2aTaskCursorKey?: Uint8Array | undefined;
  /** The mounts this server answers with, in order: a translating mount hands a request to the mount that serves it. */
  readonly mounts?: readonly ServeMount[] | undefined;
  sendJson(status: number, value: unknown, headOnly?: boolean, headers?: Record<string, string>, mediaType?: string): void;
  sendError(status: number, code: string, message: string, headers?: Record<string, string>): void;
}

export interface ServeMount {
  /** A short name for logs and tests. */
  readonly name: string;
  /** Whether this mount answers the request. The first mount of the index that matches answers it. */
  matches(request: ServeMountRequest): boolean;
  access(request: ServeMountRequest): ServeMountAccess;
  handle(context: ServeMountContext): void | Promise<void>;
  /** Project middleware around an admitted Studio API request; next dispatches without buffering its body. */
  wrapBuiltin?(context: ServeMountContext, next: () => void | Promise<void>): Promise<void>;
}
