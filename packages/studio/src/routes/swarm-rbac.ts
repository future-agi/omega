// Role-based access decisions for the routes that change run, approval, steer, cancel, stop, cron or fork state, on
// Studio and on omega serve. This module decides only: a server calls `authorizeSwarmRouteRequest` after it has
// authenticated the caller, and answers with the denial it returns. Bearer admission, serve's auth handlers, channel
// signatures and the named-approver lists stay as further gates; an allow here never replaces one of them.
// Serve's own routes are written out here because Studio does not depend on agent-server.

import {
  authorizeOmegaOperation,
  type OmegaAccessPolicy,
  type OmegaOperationAuthorization,
  type OmegaOperationRequest,
} from "@omega/core";
import {
  compileStudioRoutes,
  matchStudioRoute,
  type StudioRoute,
  type StudioRouteMethod,
} from "./route.js";

/** What kind of caller sent a request. Only `user` is a person. */
export type SwarmPrincipalKind = "user" | "token" | "service" | "channel" | "dispatch" | "worker";

/** The caller of a request, with the tenant and the roles that the server knows it by. */
export interface SwarmPrincipal {
  readonly id: string;
  /** Only `user` is a person. A shared serve token does not say who holds it, so it is not one. */
  readonly kind: SwarmPrincipalKind;
  readonly tenantId: string;
  readonly orgId?: string;
  readonly roles: readonly string[];
  /** When present, narrows the roles: each needed `resource:action` (or `*`) must be listed. */
  readonly scopes?: readonly string[];
}

/** Who owns the target, as the server knows it. Never take it from the request. */
export interface SwarmResourceOwner {
  readonly tenantId: string;
  readonly orgId?: string;
}

/** The request to decide on. Its `owner` comes from the server, never from the request itself. */
export interface SwarmRouteRequest {
  readonly method: string;
  /** The path as the server decides on it: normalized, percent-encoded segments, an optional query. */
  readonly pathname: string;
  readonly search?: string;
  readonly principal?: SwarmPrincipal | undefined;
  readonly owner?: SwarmResourceOwner | undefined;
  /**
   * For a route that may also answer an approval or a question: `false` only when the server has read the body and
   * knows it carries no such decision. Left out, the request is treated as carrying one.
   */
  readonly carriesDecision?: boolean;
  /** For an A2A or MCP JSON-RPC route: the method in the body. Left out, or unknown: the most is asked. */
  readonly rpcMethod?: string;
}

export interface SwarmRequirement {
  readonly resource: string;
  readonly action: string;
}

export type SwarmRouteSurface =
  | "studio"
  | "serve-cron"
  | "serve-control"
  | "serve-swarm"
  | "serve-mailbox"
  | "serve-other"
  | "langgraph"
  | "a2a"
  | "mcp"
  | "channel";

/** What one route asks of its caller. */
export interface SwarmRouteRule {
  readonly method: StudioRouteMethod;
  readonly path: string;
  readonly surface: SwarmRouteSurface;
  /** The Studio protocol operation, when the route has one. */
  readonly operationId?: string;
  /** Every one of these must be granted. */
  readonly requires: readonly SwarmRequirement[];
  /** The path parameter that holds the id of the first requirement's resource. */
  readonly idParam?: string;
  /** `always`: only a person may call it. `when-deciding`: only a person may send a decision through it. */
  readonly human?: "always" | "when-deciding";
  readonly rpc?: "a2a" | "mcp";
  /** The route deletes threads too when its query asks for it. */
  readonly deletesThreads?: true;
  /** The roles of SWARM_ACCESS_POLICY that hold all of `requires` (a deciding request also needs an approver). */
  readonly roles: readonly string[];
  /** The `requires` as scope strings. */
  readonly scopes: readonly string[];
}

export interface SwarmExemptRoute {
  readonly method: StudioRouteMethod;
  readonly path: string;
  readonly surface: SwarmRouteSurface;
  readonly reason: string;
}

const grant = (resource: string, ...actions: string[]) => ({
  resource: `swarm.${resource}`,
  actions,
});

const RUNNER_GRANTS = [
  grant("run", "create", "update"),
  grant("thread", "write", "run"),
  grant("project", "write"),
  grant("cron", "create", "update"),
  grant("experiment", "create"),
  grant("approval", "request"),
];
const OPERATOR_GRANTS = [
  grant("run", "create", "update", "resume", "cancel", "steer", "control", "delete"),
  grant("thread", "write", "run", "delete"),
  grant("project", "write"),
  grant("cron", "create", "update", "delete"),
  grant("experiment", "create", "cancel", "delete"),
  grant("approval", "request"),
  grant("swarm", "create", "control"),
];

/** The roles a deployment gets unless it passes its own policy. `swarm:observer` reads and streams and changes nothing. */
export const SWARM_ACCESS_POLICY: OmegaAccessPolicy = {
  defaultDecision: "deny",
  roles: [
    { role: "swarm:observer", grants: [] },
    { role: "swarm:runner", grants: RUNNER_GRANTS },
    { role: "swarm:operator", grants: OPERATOR_GRANTS },
    { role: "swarm:approver", grants: [grant("approval", "decide")] },
    {
      role: "swarm:admin",
      grants: [...OPERATOR_GRANTS, grant("deployment", "stop", "resume", "manage")],
    },
    { role: "swarm:worker", grants: [grant("work", "write")] },
  ],
};

const need = (scope: string): SwarmRequirement => {
  const [resource = "", action = ""] = scope.split(":");
  return { resource: `swarm.${resource}`, action };
};

function rolesHolding(requires: readonly SwarmRequirement[]): readonly string[] {
  return SWARM_ACCESS_POLICY.roles
    .filter(({ role }) =>
      requires.every(
        (request) =>
          authorizeOmegaOperation({ id: "inventory", roles: [role] }, request, SWARM_ACCESS_POLICY)
            .decision === "allow",
      ),
    )
    .map(({ role }) => role);
}

type RuleOptions = Pick<
  SwarmRouteRule,
  "operationId" | "idParam" | "human" | "rpc" | "deletesThreads"
>;

function rule(
  surface: SwarmRouteSurface,
  method: StudioRouteMethod,
  path: string,
  needs: string,
  options: RuleOptions = {},
): SwarmRouteRule {
  const requires = needs.split(" ").map(need);
  return {
    surface,
    method,
    path,
    requires,
    ...options,
    roles: rolesHolding(requires),
    scopes: requires.map(({ resource, action }) => `${resource}:${action}`),
  };
}

const studio = (
  method: StudioRouteMethod,
  path: string,
  operationId: string,
  needs: string,
  options: RuleOptions = {},
) => rule("studio", method, `/studio/v1${path}`, needs, { operationId, ...options });

const RUN = { idParam: "runId" } as const;
const THREAD = { idParam: "threadId" } as const;
const PERSON = { human: "always" } as const;
const MAY_DECIDE = { human: "when-deciding" } as const;

const STUDIO_RULES: readonly SwarmRouteRule[] = [
  studio("POST", "/runs", "createRun", "run:create"),
  studio("POST", "/runs/stream", "createRunStream", "run:create"),
  studio("POST", "/runs/batch", "createRunBatch", "run:create"),
  studio("POST", "/threads/{threadId}/runs", "createThreadRun", "thread:run", {
    ...THREAD,
    ...MAY_DECIDE,
  }),
  studio("POST", "/threads/{threadId}/runs/stream", "createThreadRunStream", "thread:run", {
    ...THREAD,
    ...MAY_DECIDE,
  }),
  studio("POST", "/threads/{threadId}/chat/messages", "sendChatMessage", "thread:run", THREAD),
  studio(
    "POST",
    "/threads/{threadId}/chat/turns/{turnId}/edit",
    "editChatMessage",
    "thread:run",
    THREAD,
  ),
  studio(
    "POST",
    "/threads/{threadId}/chat/replies/{runId}/retry",
    "retryChatReply",
    "thread:run",
    THREAD,
  ),
  studio("POST", "/runs/{runId}/rerun", "rerunRun", "run:create", RUN),
  studio("POST", "/runs/{runId}/fork", "forkRun", "run:create", RUN),
  studio(
    "POST",
    "/runs/{runId}/calls/{callId}/try",
    "tryRunCall",
    "run:create deployment:manage",
    RUN,
  ),
  studio("PUT", "/script-runs/{runId}", "recordScriptRun", "run:create", RUN),
  studio("POST", "/script-runs/{runId}/events", "appendScriptRunEvent", "run:create", RUN),

  studio("POST", "/runs/cancel", "cancelRuns", "run:cancel run:delete"),
  studio("POST", "/runs/{runId}/cancel", "cancelRun", "run:cancel", RUN),
  studio("POST", "/runs/{runId}/pause", "pauseRun", "run:cancel", RUN),
  studio("POST", "/runs/{runId}/continue", "continueRun", "run:resume", { ...RUN, ...MAY_DECIDE }),
  studio("POST", "/runs/{runId}/resume", "resumeRun", "run:resume", { ...RUN, ...MAY_DECIDE }),
  studio("POST", "/runs/{runId}/steer", "steerRun", "run:steer", RUN),
  studio("POST", "/runs/{runId}/society/control", "controlSociety", "run:control", RUN),
  studio(
    "POST",
    "/runs/{runId}/society/members/{taskId}/control",
    "controlSocietyMember",
    "run:control",
    RUN,
  ),
  studio("DELETE", "/runs/{runId}", "deleteRun", "run:delete", RUN),

  studio("POST", "/runs/{runId}/evaluations", "evaluateRun", "run:update", RUN),
  studio("POST", "/runs/{runId}/feedback", "addRunFeedback", "run:update", RUN),
  studio("DELETE", "/runs/{runId}/feedback/{feedbackId}", "deleteRunFeedback", "run:update", RUN),
  studio("PUT", "/runs/{runId}/breakpoints", "putRunBreakpoints", "run:update", RUN),
  studio("POST", "/runs/{runId}/share", "shareRun", "run:update", RUN),
  studio("DELETE", "/runs/{runId}/share", "unshareRun", "run:update", RUN),
  studio("POST", "/runs/{runId}/memory", "createRunMemory", "run:update", RUN),
  studio("PATCH", "/runs/{runId}/memory/{recordId}", "updateRunMemory", "run:update", RUN),
  studio("DELETE", "/runs/{runId}/memory/{recordId}", "deleteRunMemory", "run:update", RUN),
  studio("PUT", "/runs/{runId}/memory/store/item", "putRunStoreItem", "run:update", RUN),
  studio("DELETE", "/runs/{runId}/memory/store/item", "deleteRunStoreItem", "run:update", RUN),

  studio("POST", "/threads", "createThread", "thread:write"),
  studio("PATCH", "/threads/{threadId}", "updateThread", "thread:write", THREAD),
  studio("DELETE", "/threads/{threadId}", "deleteThread", "thread:delete", THREAD),
  studio("POST", "/threads/prune", "pruneThreads", "thread:delete"),
  studio("POST", "/threads/{threadId}/copy", "copyThread", "thread:write", THREAD),
  studio("POST", "/threads/import", "importThread", "thread:write run:create"),
  studio(
    "POST",
    "/threads/{threadId}/state",
    "updateThreadState",
    "thread:write run:create",
    THREAD,
  ),
  studio("POST", "/threads/{threadId}/seed", "seedThread", "thread:write run:create", THREAD),

  studio("POST", "/experiments", "startExperiment", "experiment:create"),
  studio("POST", "/experiments/import", "importExperiment", "experiment:create"),
  studio("POST", "/experiments/{experimentId}/cancel", "cancelExperiment", "experiment:cancel", {
    idParam: "experimentId",
  }),
  studio("DELETE", "/experiments/{experimentId}", "deleteExperiment", "experiment:delete", {
    idParam: "experimentId",
  }),

  studio("POST", "/interrupts/{interruptId}/resolve", "resolveInterrupt", "approval:decide", {
    idParam: "interruptId",
    ...PERSON,
  }),
  studio("POST", "/interrupts/resolve", "resolveInterrupts", "approval:decide", PERSON),
  studio("POST", "/approvals/{interruptId}/decide", "decideApproval", "approval:decide", {
    idParam: "interruptId",
    ...PERSON,
  }),
  studio("POST", "/script-approvals", "registerScriptApproval", "approval:request"),
  studio("POST", "/script-approvals/{approvalId}/wait", "awaitScriptApproval", "approval:request", {
    idParam: "approvalId",
  }),
  studio(
    "POST",
    "/script-approvals/{approvalId}/withdraw",
    "withdrawScriptApproval",
    "approval:request",
    { idParam: "approvalId" },
  ),
  studio(
    "POST",
    "/script-approvals/{approvalId}/decide",
    "decideScriptApproval",
    "approval:decide",
    { idParam: "approvalId", ...PERSON },
  ),

  studio("POST", "/deploy", "startDeploy", "deployment:manage"),
  studio("POST", "/dev/reload/wait", "letRunsFinish", "deployment:manage"),
  studio("POST", "/deployment/stop", "stopDeployment", "deployment:stop", PERSON),
  studio("POST", "/deployment/resume", "resumeDeployment", "deployment:resume", PERSON),
  studio("DELETE", "/deployments/{deploymentId}/data", "eraseDeploymentData", "deployment:manage", {
    idParam: "deploymentId",
    ...PERSON,
  }),
];

const cron = (
  method: StudioRouteMethod,
  path: string,
  operationId: string,
  needs: string,
  options: RuleOptions = {},
) => rule("serve-cron", method, `/studio/v1${path}`, needs, { operationId, ...options });
const CRON = { idParam: "cronId" } as const;

const CRON_RULES: readonly SwarmRouteRule[] = [
  cron("POST", "/crons", "createCron", "cron:create run:create"),
  cron("POST", "/threads/{threadId}/crons", "createThreadCron", "thread:run cron:create", THREAD),
  cron("PATCH", "/crons/{cronId}", "updateCron", "cron:update", CRON),
  cron("DELETE", "/crons/{cronId}", "deleteCron", "cron:delete", CRON),
  cron("POST", "/crons/{cronId}/run", "runCron", "cron:update run:create", CRON),
];

const control = (path: string, needs: string, options: RuleOptions = PERSON) =>
  rule("serve-control", "POST", path, needs, options);

const CONTROL_RULES: readonly SwarmRouteRule[] = [
  control("/deployment/stop", "deployment:stop"),
  control("/deployment/resume", "deployment:resume"),
  control("/studio/v1/deployments/{name}/stop", "deployment:stop", { idParam: "name", ...PERSON }),
  control("/studio/v1/deployments/{name}/resume", "deployment:resume", {
    idParam: "name",
    ...PERSON,
  }),
  control("/revision/stop", "deployment:stop"),
  control("/revision/resume", "deployment:resume"),
  ...[
    "/revision/ready",
    "/revision/activate",
    "/revision/compensate",
    "/revision/overlap/eligibility",
    "/revision/overlap/tickets",
    "/revision/overlap/tickets/cancel",
    "/revision/overlap/barrier/close",
    "/revision/overlap/barrier/release",
    "/revision/overlap/commit",
    "/revision/overlap/admission",
    "/revision/overlap/drained",
  ].map((path) => control(path, "deployment:manage", {})),
];

const swarm = (path: string, needs: string, options: RuleOptions = {}) =>
  rule("serve-swarm", "POST", `/swarm/v1${path}`, needs, options);
const SWARM = { idParam: "swarmId" } as const;

const SWARM_RULES: readonly SwarmRouteRule[] = [
  swarm("/swarms", "swarm:create"),
  swarm("/swarms/{swarmId}/enqueue", "swarm:control", SWARM),
  ...["hold", "release", "stop"].map((action) =>
    swarm(`/swarms/{swarmId}/${action}`, "swarm:control", SWARM),
  ),
  ...["members", "squads"].flatMap((group) =>
    ["pause", "resume", "stop", "steer", "retry", "reassign"].map((action) =>
      swarm(`/swarms/{swarmId}/${group}/{targetId}/${action}`, "swarm:control", SWARM),
    ),
  ),
  // The planner answers its members' questions; a worker asks them, and calls models, with its own credential.
  swarm("/swarms/{swarmId}/relays", "swarm:control", SWARM),
  ...[
    "lease",
    "answers",
    "renew",
    "complete",
    "fail",
    "heartbeat",
    "progress",
    "artifacts",
    "relay",
    "model",
  ].map((action) => swarm(`/${action}`, "work:write")),
  // Worker identity: the operator issues and revokes; a worker enrolls with its join token and renews with its key.
  ...["join-tokens", "revoke"].map((action) =>
    swarm(`/swarms/{swarmId}/workers/${action}`, "swarm:control", SWARM),
  ),
  ...["enroll", "renew"].map((action) =>
    swarm(`/swarms/{swarmId}/workers/${action}`, "work:write", SWARM),
  ),
];

const MAILBOX_RULES: readonly SwarmRouteRule[] = [
  "/agent-mailboxes",
  "/agent-mailboxes/{sessionId}/deliveries",
  "/agent-mailboxes/{sessionId}/claim",
  "/agent-mailbox-deliveries/{deliveryId}/ack",
].map((path) => rule("serve-mailbox", "POST", path, "work:write"));

const graph = (method: StudioRouteMethod, path: string, needs: string, options: RuleOptions = {}) =>
  rule("langgraph", method, path, needs, options);
const LG_THREAD = { idParam: "thread_id" } as const;
const LG_RUN = { idParam: "run_id" } as const;

const LANGGRAPH_RULES: readonly SwarmRouteRule[] = [
  graph("POST", "/threads", "thread:write"),
  graph("PATCH", "/threads/{thread_id}", "thread:write", LG_THREAD),
  graph("DELETE", "/threads/{thread_id}", "thread:delete", LG_THREAD),
  graph("POST", "/threads/prune", "thread:delete"),
  graph("POST", "/threads/{thread_id}/state", "thread:write run:create", LG_THREAD),
  graph("POST", "/threads/{thread_id}/copy", "thread:write", LG_THREAD),
  ...["runs", "runs/wait", "runs/stream", "commands"].map((tail) =>
    graph("POST", `/threads/{thread_id}/${tail}`, "thread:run", { ...LG_THREAD, ...MAY_DECIDE }),
  ),
  ...["/runs", "/runs/wait", "/runs/stream", "/runs/batch"].map((path) =>
    graph("POST", path, "run:create"),
  ),
  graph("DELETE", "/threads/{thread_id}/runs/{run_id}", "run:delete", LG_RUN),
  graph("POST", "/threads/{thread_id}/runs/{run_id}/cancel", "run:cancel", LG_RUN),
  graph("POST", "/runs/cancel", "run:cancel run:delete"),
  graph("POST", "/runs/crons", "cron:create run:create"),
  graph("POST", "/threads/{thread_id}/runs/crons", "thread:run cron:create", LG_THREAD),
  graph("PATCH", "/runs/crons/{cron_id}", "cron:update", { idParam: "cron_id" }),
  graph("DELETE", "/runs/crons/{cron_id}", "cron:delete", { idParam: "cron_id" }),
];

const A2A: RuleOptions = { rpc: "a2a", human: "when-deciding" };
const MCP: RuleOptions = { rpc: "mcp", human: "when-deciding" };

const PROTOCOL_RULES: readonly SwarmRouteRule[] = [
  rule("a2a", "POST", "/a2a/{entry}", "run:create run:cancel", A2A),
  // A2A's REST paths each do one thing, so no method the caller names changes what they ask.
  ...["send", "stream"].map((verb) =>
    rule("a2a", "POST", `/a2a/{entry}/v1/message:${verb}`, "run:create", MAY_DECIDE),
  ),
  rule("a2a", "POST", "/a2a/{entry}/v1/tasks/{taskId}:cancel", "run:cancel"),
  ...["/mcp", "/mcp/{entry}"].map((path) =>
    rule("mcp", "POST", path, "run:create run:cancel", MCP),
  ),
  ...[
    "/channels/slack/{entryId}",
    "/channels/slack/{entryId}/interactions",
    "/channels/teams/{entryId}",
    "/channels/telegram/{entryId}",
    "/channels/gmail/{entryId}",
    "/channels/whatsapp/{entryId}",
  ].map((path) => rule("channel", "POST", path, "run:create", MAY_DECIDE)),
];

/** Project data and settings: no run state, but a read-only caller must not change them either. */
const PROJECT_RULES: readonly SwarmRouteRule[] = [
  studio("POST", "/projects", "createProject", "project:write"),
  studio("PATCH", "/projects/{projectId}", "updateProject", "project:write"),
  studio("DELETE", "/projects/{projectId}", "deleteProject", "project:write"),
  studio("POST", "/projects/{projectId}/restore", "restoreProject", "project:write"),
  studio("POST", "/annotation-queues", "createAnnotationQueue", "project:write"),
  studio("DELETE", "/annotation-queues/{queueId}", "deleteAnnotationQueue", "project:write"),
  studio("POST", "/annotation-queues/{queueId}/items", "addAnnotationQueueItems", "project:write"),
  studio("POST", "/annotation-queues/{queueId}/next", "claimAnnotationQueueItem", "project:write"),
  studio(
    "POST",
    "/annotation-queues/{queueId}/items/{itemId}/review",
    "reviewAnnotationQueueItem",
    "project:write",
  ),
  studio(
    "DELETE",
    "/annotation-queues/{queueId}/items/{itemId}",
    "removeAnnotationQueueItem",
    "project:write",
  ),
  studio("DELETE", "/datasets/{datasetName}", "deleteDataset", "project:write"),
  studio("POST", "/datasets/{datasetName}/rows", "addDatasetRow", "project:write"),
  studio("POST", "/datasets/{datasetName}/rows:bulk", "addDatasetRows", "project:write"),
  studio("PATCH", "/datasets/{datasetName}/rows/{rowId}", "updateDatasetRow", "project:write"),
  studio("DELETE", "/datasets/{datasetName}/rows/{rowId}", "deleteDatasetRow", "project:write"),
  studio("POST", "/prompts/{promptId}/versions", "createPromptVersion", "project:write"),
  studio("PUT", "/prompts/{promptId}/tags/{tag}", "setPromptTag", "project:write"),
  studio("DELETE", "/prompts/{promptId}/tags/{tag}", "deletePromptTag", "project:write"),
  studio("POST", "/evaluators", "createEvaluator", "project:write"),
  studio("DELETE", "/evaluators/{evaluatorName}", "deleteEvaluator", "project:write"),
  studio("POST", "/entries/{entryId}/presets", "createPreset", "project:write"),
  studio("POST", "/entries/{entryId}/presets/default", "setDefaultPreset", "project:write"),
  studio("PATCH", "/presets/{presetId}", "updatePreset", "project:write"),
  studio("POST", "/presets/{presetId}/versions", "createPresetVersion", "project:write"),
  studio("POST", "/presets/{presetId}/activate", "activatePresetVersion", "project:write"),
  studio("PUT", "/prices/{model}", "setPrice", "deployment:manage"),
  studio("DELETE", "/prices/{model}", "removePrice", "deployment:manage"),
  studio("POST", "/model-keys", "setModelKey", "deployment:manage"),
  studio("DELETE", "/model-keys/{provider}", "forgetModelKey", "deployment:manage"),
  studio("POST", "/samples", "createSample", "deployment:manage"),
  studio("PUT", "/entries/{entryId}/nodes/{nodeId}/source", "saveNodeSource", "deployment:manage"),
  studio(
    "POST",
    "/entries/{entryId}/nodes/{nodeId}/source/undo",
    "undoNodeSource",
    "deployment:manage",
  ),
  studio("POST", "/entries/{entryId}/team", "addTeamMember", "deployment:manage"),
  studio("POST", "/memory/erase", "eraseProjectMemory", "deployment:manage"),
  studio("DELETE", "/presets/{presetId}", "deletePreset", "project:write", {
    deletesThreads: true,
  }),
  graph("POST", "/assistants", "project:write"),
  graph("PATCH", "/assistants/{assistant_id}", "project:write"),
  graph("POST", "/assistants/{assistant_id}/latest", "project:write"),
  graph("PUT", "/store/items", "project:write"),
  graph("DELETE", "/store/items", "project:write"),
  graph("DELETE", "/assistants/{assistant_id}", "project:write", { deletesThreads: true }),
  rule("serve-other", "PUT", "/studio/v1/store/items", "project:write"),
  rule("serve-other", "DELETE", "/studio/v1/store/items", "project:write"),
  rule("serve-other", "POST", "/v1/memories", "project:write"),
  rule("serve-other", "PUT", "/v1/memories/{memoryId}", "project:write"),
  rule("serve-other", "DELETE", "/v1/memories", "project:write"),
  rule("serve-other", "DELETE", "/v1/memories/{memoryId}", "project:write"),
  rule("serve-other", "POST", "/api/telemetry/toggle", "deployment:manage"),
  rule("a2a", "POST", "/a2a/{entry}/v1/tasks/{taskId}/pushNotificationConfigs", "run:update", {
    idParam: "taskId",
  }),
  rule(
    "a2a",
    "DELETE",
    "/a2a/{entry}/v1/tasks/{taskId}/pushNotificationConfigs/{configId}",
    "run:update",
    { idParam: "taskId" },
  ),
];

/** Every mutating route this policy puts a role on. A mutating route in neither this list nor SWARM_RBAC_EXEMPT_ROUTES is denied. */
export const SWARM_ROUTE_RULES: readonly SwarmRouteRule[] = [
  ...STUDIO_RULES,
  ...CRON_RULES,
  ...CONTROL_RULES,
  ...SWARM_RULES,
  ...MAILBOX_RULES,
  ...LANGGRAPH_RULES,
  ...PROTOCOL_RULES,
  ...PROJECT_RULES,
];

function exempt(
  surface: SwarmExemptRoute["surface"],
  reason: string,
  routes: readonly string[],
): readonly SwarmExemptRoute[] {
  return routes.map((route) => {
    const [method = "", path = ""] = route.split(" ");
    return { method: method as StudioRouteMethod, path, surface, reason };
  });
}

const READ_BY_POST = "A read sent as POST; it changes nothing.";

/** Routes this policy asks no role for, each with why. The caller must still be signed in and in the owner's tenant. */
export const SWARM_RBAC_EXEMPT_ROUTES: readonly SwarmExemptRoute[] = [
  ...exempt("studio", READ_BY_POST, [
    "POST /studio/v1/threads/count",
    "POST /studio/v1/threads/{threadId}/history",
    "POST /studio/v1/presets/search",
    "POST /studio/v1/presets/count",
    "POST /studio/v1/receipts/verify",
  ]),
  ...exempt("langgraph", READ_BY_POST, [
    "POST /assistants/search",
    "POST /assistants/count",
    "POST /assistants/{assistant_id}/versions",
    "POST /threads/search",
    "POST /threads/count",
    "POST /threads/{thread_id}/state/checkpoint",
    "POST /threads/{thread_id}/history",
    "POST /threads/{thread_id}/stream/events",
    "POST /runs/crons/search",
    "POST /runs/crons/count",
    "POST /store/items/search",
    "POST /store/namespaces",
  ]),
  ...exempt("a2a", "Streams a task's events; it changes nothing.", [
    "POST /a2a/{entry}/v1/tasks/{taskId}:subscribe",
  ]),
  ...exempt("serve-cron", READ_BY_POST, [
    "POST /studio/v1/crons/search",
    "POST /studio/v1/crons/count",
  ]),
  ...exempt("serve-other", READ_BY_POST, [
    "POST /studio/v1/store/items/search",
    "POST /studio/v1/store/namespaces",
    "POST /v1/memories/search",
  ]),
  ...exempt(
    "serve-other",
    "A page's usage event; it changes no run, approval, schedule or project data.",
    ["POST /api/telemetry/events"],
  ),
];

type SwarmRouteEntry = { readonly rule: SwarmRouteRule } | { readonly exempt: SwarmExemptRoute };

const ENTRIES = new Map<StudioRoute, SwarmRouteEntry>();
function register(method: StudioRouteMethod, path: string, entry: SwarmRouteEntry): void {
  ENTRIES.set({ method, path, group: "api", handle: () => undefined }, entry);
}
// Literal paths before templates: `/v1/memories/search` must not read as a memory id.
for (const item of SWARM_RBAC_EXEMPT_ROUTES) register(item.method, item.path, { exempt: item });
for (const item of SWARM_ROUTE_RULES) register(item.method, item.path, { rule: item });
const literalFirst = [...ENTRIES.keys()].sort(
  (a, b) => a.path.split("{").length - b.path.split("{").length,
);
const COMPILED = compileStudioRoutes(literalFirst);

/** Why a request was refused. */
export type SwarmDenialCode =
  | "unauthenticated"
  | "tenant_mismatch"
  | "route_not_listed"
  | "human_required"
  | "principal_kind_not_allowed"
  | "missing_grant"
  | "missing_scope"
  | "invalid_request";

/** The decision on a request: why it is allowed, or the answer to refuse it with. */
export type SwarmAuthorizationResult =
  | {
      readonly allowed: true;
      readonly status: 200;
      /** `granted`: a role allows it. `read` and `exempt`: no role is asked of this route. */
      readonly code: "granted" | "read" | "exempt";
      readonly rule?: SwarmRouteRule;
      /** One audit record per requirement that was asked. */
      readonly authorizations: readonly OmegaOperationAuthorization[];
    }
  | {
      readonly allowed: false;
      readonly status: 401 | 403;
      readonly code: SwarmDenialCode;
      readonly headers: Readonly<Record<string, string>>;
      /** The answer to send: it names no principal, tenant or role the caller holds. */
      readonly body: {
        readonly error: { readonly code: SwarmDenialCode; readonly message: string };
      };
      readonly rule?: SwarmRouteRule;
      readonly authorizations: readonly OmegaOperationAuthorization[];
    };

/** Settings of {@link authorizeSwarmRouteRequest}. */
export interface AuthorizeSwarmRouteOptions {
  /** Replaces SWARM_ACCESS_POLICY. Its `defaultDecision` is ignored: what no grant covers is denied. */
  readonly policy?: OmegaAccessPolicy;
  readonly at?: string;
}

const MESSAGES: Readonly<Record<SwarmDenialCode, string>> = {
  unauthenticated: "Sign in to use this route.",
  tenant_mismatch: "This resource is not in your organization.",
  route_not_listed: "This route has no access rule, so it is refused.",
  human_required: "Only a person can do this.",
  principal_kind_not_allowed: "This kind of credential cannot use this route.",
  missing_grant: "Your role does not allow this.",
  missing_scope: "Your credential's scopes do not allow this.",
  invalid_request: "The request path is not valid.",
};

function deny(
  code: SwarmDenialCode,
  rule?: SwarmRouteRule,
  authorizations: readonly OmegaOperationAuthorization[] = [],
): SwarmAuthorizationResult {
  const status = code === "unauthenticated" ? 401 : 403;
  return {
    allowed: false,
    status,
    code,
    headers: status === 401 ? { "www-authenticate": "Bearer" } : {},
    body: { error: { code, message: MESSAGES[code] } },
    ...(rule === undefined ? {} : { rule }),
    authorizations,
  };
}

const KINDS: readonly string[] = ["user", "token", "service", "channel", "dispatch", "worker"];

function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;

interface Caller {
  readonly id: string;
  readonly kind: SwarmPrincipalKind;
  readonly tenantId: string;
  readonly orgId: unknown;
  readonly roles: readonly string[];
  readonly scopes: readonly unknown[] | undefined;
}

/** The principal's own fields, or undefined when it is not a whole principal. */
function callerOf(principal: SwarmPrincipal | undefined): Caller | undefined {
  if (typeof principal !== "object" || principal === null) return undefined;
  const id = own(principal, "id"),
    kind = own(principal, "kind"),
    tenantId = own(principal, "tenantId");
  const roles = own(principal, "roles"),
    scopes = own(principal, "scopes");
  if (
    !text(id) ||
    !text(tenantId) ||
    typeof kind !== "string" ||
    !KINDS.includes(kind) ||
    !Array.isArray(roles)
  )
    return undefined;
  if (scopes !== undefined && !Array.isArray(scopes)) return undefined;
  return {
    id,
    kind: kind as SwarmPrincipalKind,
    tenantId,
    orgId: own(principal, "orgId"),
    roles: roles.filter(text),
    scopes,
  };
}

function sameOwner(caller: Caller, owner: SwarmResourceOwner | undefined): boolean {
  if (typeof owner !== "object" || owner === null) return false;
  return own(owner, "tenantId") === caller.tenantId && own(owner, "orgId") === caller.orgId;
}

const RPC_READS: Readonly<Record<"a2a" | "mcp", readonly string[]>> = {
  a2a: [
    "GetTask",
    "tasks/get",
    "ListTasks",
    "SubscribeToTask",
    "tasks/resubscribe",
    "GetExtendedAgentCard",
    "GetTaskPushNotificationConfig",
    "ListTaskPushNotificationConfigs",
    "tasks/pushNotificationConfig/get",
    "tasks/pushNotificationConfig/list",
  ],
  mcp: ["initialize", "ping", "tools/list", "notifications/initialized"],
};
const RPC_CANCELS: Readonly<Record<"a2a" | "mcp", readonly string[]>> = {
  a2a: ["CancelTask", "tasks/cancel"],
  mcp: ["notifications/cancelled"],
};
const RPC_SENDS: Readonly<Record<"a2a" | "mcp", readonly string[]>> = {
  a2a: ["SendMessage", "SendStreamingMessage", "message/send", "message/stream"],
  mcp: ["tools/call"],
};

/** What a worker credential may read: its swarm's board and demand, and the mailboxes. Results and receipts are the operator's. */
const WORKER_READS =
  /^\/(?:swarm\/v1\/swarms\/[^/]+\/(?:demand|events|members)|agent-mailboxes\/[^/]+(?:\/events)?)$/u;

interface Asked {
  requires: readonly SwarmRequirement[];
  readonly mayDecide: boolean;
}

/** What a request on a rule's route asks for: a JSON-RPC route serves reads, sends and cancels on one path. */
function askedOf(rule: SwarmRouteRule, request: SwarmRouteRequest): Asked {
  const whole = { requires: rule.requires, mayDecide: true };
  if (rule.rpc === undefined) return whole;
  const method = request.rpcMethod;
  if (method === undefined) return whole;
  if (RPC_READS[rule.rpc].includes(method)) return { requires: [], mayDecide: false };
  if (RPC_CANCELS[rule.rpc].includes(method))
    return { requires: [need("run:cancel")], mayDecide: false };
  if (RPC_SENDS[rule.rpc].includes(method))
    return { requires: [need("run:create")], mayDecide: true };
  return whole;
}

/**
 * Decides one request. Reads (GET, HEAD, OPTIONS) and the exempt routes need a signed-in caller of the owner's tenant
 * and organization, and a worker reads only what WORKER_READS names; a route with a rule needs that and every grant the rule names; anything else is denied.
 */
export function authorizeSwarmRouteRequest(
  request: SwarmRouteRequest,
  options: AuthorizeSwarmRouteOptions = {},
): SwarmAuthorizationResult {
  const caller = callerOf(own(request, "principal") as SwarmPrincipal | undefined);
  if (caller === undefined) return deny("unauthenticated");
  if (!sameOwner(caller, request.owner)) return deny("tenant_mismatch");

  const method = request.method.toUpperCase();
  const [pathname = "", inlineQuery = ""] = request.pathname.split("?");
  const query = new URLSearchParams(request.search ?? inlineQuery);
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    if (caller.kind === "worker" && !WORKER_READS.test(pathname))
      return deny("principal_kind_not_allowed");
    if (!cancelsWhenLeft(pathname, query))
      return { allowed: true, status: 200, code: "read", authorizations: [] };
    return decide(caller, [need("run:cancel")], options);
  }
  const found = matchStudioRoute(COMPILED, method, pathname, new Set());
  const entry = found === undefined ? undefined : ENTRIES.get(found.route);
  if (found === undefined || entry === undefined) return deny("route_not_listed");

  if ("exempt" in entry) {
    if (caller.kind === "worker") return deny("principal_kind_not_allowed");
    return { allowed: true, status: 200, code: "exempt", authorizations: [] };
  }
  const { rule } = entry;
  const asked = askedOf(rule, request);
  if (
    rule.deletesThreads === true &&
    (query.get("deleteThreads") === "true" || query.get("delete_threads") === "true")
  ) {
    asked.requires = [...asked.requires, need("thread:delete")];
  }
  // A cancel that rolls back deletes the run as well. The bulk routes name the action in the body, so they always ask for both.
  if (/\/runs\/[^/]+\/cancel$/u.test(pathname) && query.getAll("action").includes("rollback"))
    asked.requires = [...asked.requires, need("run:delete")];

  const { kind } = caller;
  if (kind === "worker" && !asked.requires.every(({ resource }) => resource === "swarm.work")) {
    return deny("principal_kind_not_allowed", rule);
  }
  if (rule.human === "always" && kind !== "user") return deny("human_required", rule);
  const decides =
    rule.human === "when-deciding" && asked.mayDecide && request.carriesDecision !== false;
  if (decides && kind !== "user") return deny("human_required", rule);

  let resourceId: string | undefined;
  const encoded = rule.idParam === undefined ? undefined : found.params[rule.idParam];
  if (encoded !== undefined) {
    try {
      resourceId = decodeURIComponent(encoded);
    } catch {
      return deny("invalid_request", rule);
    }
  }
  const requests: OmegaOperationRequest[] = asked.requires.map((item, index) =>
    index === 0 && resourceId !== undefined ? { ...item, resourceId } : { ...item },
  );
  // A decision sent through a run route names its approval only in the body, so it takes an unscoped approver grant.
  if (decides) requests.push(need("approval:decide"));
  return decide(caller, requests, options, rule);
}

/** A thread's stream that cancels its runs when the caller leaves is no read. */
function cancelsWhenLeft(pathname: string, query: URLSearchParams): boolean {
  if (!/\/threads\/[^/]+\/stream$/u.test(pathname)) return false;
  return ["cancelOnDisconnect", "cancel_on_disconnect"].some((name) =>
    query.getAll(name).some((value) => !["", "0", "false"].includes(value)),
  );
}

function decide(
  caller: Caller,
  requests: readonly OmegaOperationRequest[],
  options: AuthorizeSwarmRouteOptions,
  rule?: SwarmRouteRule,
): SwarmAuthorizationResult {
  const roles = own(options.policy ?? SWARM_ACCESS_POLICY, "roles");
  if (!Array.isArray(roles)) return deny("missing_grant", rule);
  const policy: OmegaAccessPolicy = { roles, defaultDecision: "deny" };
  const authorizations = requests.map((item) =>
    authorizeOmegaOperation(
      { id: caller.id, roles: caller.roles },
      item,
      policy,
      options.at === undefined ? {} : { at: options.at },
    ),
  );
  if (authorizations.some(({ decision }) => decision !== "allow"))
    return deny("missing_grant", rule, authorizations);
  const scopes = caller.scopes;
  if (
    scopes !== undefined &&
    !requests.every(
      ({ resource, action }) => scopes.includes("*") || scopes.includes(`${resource}:${action}`),
    )
  ) {
    return deny("missing_scope", rule, authorizations);
  }
  return {
    allowed: true,
    status: 200,
    code: "granted",
    ...(rule === undefined ? {} : { rule }),
    authorizations,
  };
}
