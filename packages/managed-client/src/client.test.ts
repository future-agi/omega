// @omega/managed-client - the real HTTP client (`OmegaClient`): surface lock + live calls.
//
// 1. Surface lock: the client's actual per-resource methods MUST equal `OMEGA_CLIENT_SURFACE` in BOTH
//    directions — every manifest route is a real callable method, and every public resource method is a
//    manifest route. This is what lets the console's drift test trust the manifest as the phantom guard.
// 2. Live calls: `omega.runs.create` / `omega.agents.list` issue the exact request (method, URL, Bearer
//    header, JSON body) against an injected stub fetch — the same routes the console calls.

import { createHash } from "node:crypto";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  OmegaClient,
  OmegaApiError,
  OmegaResponseValidationError,
  OMEGA_MANAGED_RUNS_CHANNEL_ID,
  OMEGA_MANAGED_RUN_EVENT_TYPES,
  OMEGA_MANAGED_TASK_EVENTS_CHANNEL_ID,
  OMEGA_MANAGED_TASK_EVENT_TYPES,
  isOmegaApiError,
  OMEGA_CLIENT_SURFACE,
  resolveOmegaClientRoute,
  type OmegaApiPromise,
  type OmegaAgentActionResponse,
  type OmegaAgentDeploymentRollbackOperationResponse,
  type OmegaAgentDeploymentRollbackResponse,
  type OmegaAgentDeploymentRollbacksResponse,
  type OmegaAgentDeploymentsResponse,
  type OmegaChannelDeliveriesResponse,
  type OmegaChannelDeliveryListQuery,
  type OmegaChannelDeliverySloQuery,
  type OmegaChannelDeliverySloResponse,
  type OmegaChannelAlertPoliciesResponse,
  type OmegaChannelAlertPolicy,
  type OmegaChannelAlertPolicyCreateInput,
  type OmegaChannelAlertPolicyListOptions,
  type OmegaChannelAlertPolicyMutationResponse,
  type OmegaChannelAlertPolicyResponse,
  type OmegaChannelAcknowledgeIncidentInput,
  type OmegaChannelCreateEventSchemaRequest,
  type OmegaChannelCreateEventSchemaResponse,
  type OmegaChannelCreateSubscriptionResponse,
  type OmegaChannelCreateReplayRequest,
  type OmegaChannelCreateReplayResponse,
  type OmegaChannelEmitEventResponse,
  type OmegaChannelEventSchemaResponse,
  type OmegaChannelEventSchemasResponse,
  type OmegaChannelEventResponse,
  type OmegaChannelEventListQuery,
  type OmegaChannelEventsResponse,
  type OmegaChannelIncident,
  type OmegaChannelIncidentDeliveryRef,
  type OmegaChannelIncidentEvidence,
  type OmegaChannelIncidentListOptions,
  type OmegaChannelIncidentNotificationDelivery,
  type OmegaChannelIncidentNotificationListOptions,
  type OmegaChannelIncidentNotificationsResponse,
  type OmegaChannelIncidentResponse,
  type OmegaChannelIncidentTransition,
  type OmegaChannelIncidentTransitionResponse,
  type OmegaChannelIncidentsResponse,
  type OmegaChannelPage,
  type OmegaChannelRecordEventBatchOptions,
  type OmegaChannelRecordEventBatchRequest,
  type OmegaChannelRecordEventBatchResponse,
  type OmegaChannelRecordEventResponse,
  type OmegaChannelRedriveDeliveryResponse,
  type OmegaChannelResolveIncidentInput,
  type OmegaChannelReplayResponse,
  type OmegaChannelReplaysResponse,
  type OmegaChannelSubscriptionMutationResponse,
  type OmegaChannelSubscriptionResponse,
  type OmegaChannelSubscriptionsResponse,
  type OmegaChannelSubmitEventResponse,
  type OmegaChannelTestSubscriptionResponse,
  type OmegaChannelsResponse,
  type OmegaConnectorApiKeyBinding,
  type OmegaConnectorApiKeyAgentDisconnectResponse,
  type OmegaConnectorApiKeyAgentMutationResponse,
  type OmegaConnectorApiKeyDisconnectResponse,
  type OmegaConnectorApiKeyMutationResponse,
  type OmegaConnectorApiKeyOrganizationBinding,
  type OmegaConnectorApiKeyOrganizationMutationResponse,
  type OmegaConnectorApiKeyRemountResponse,
  type OmegaConnectorApiKeyStatusResponse,
  type OmegaConnectorOAuthDisconnectResponse,
  type OmegaConnectorOAuthAgentDisconnectResponse,
  type OmegaConnectorOAuthAgentStartResponse,
  type OmegaConnectorOAuthOrganizationBinding,
  type OmegaConnectorOAuthOrganizationStartResponse,
  type OmegaConnectorOAuthRemountResponse,
  type OmegaConnectorOAuthStartResponse,
  type OmegaConnectorOAuthStatusResponse,
  type OmegaConnectorDataOverviewResponse,
  type OmegaConnectorRecordWebhookCreateOptions,
  type OmegaConnectorRecordWebhookRotateSigningSecretOptions,
  type OmegaConnectorRecordWebhookScopeOptions,
  type OmegaConnectorRecordWebhookSubscription,
  type OmegaConnectorRecordWebhookSubscriptionResponse,
  type OmegaConnectorRecordWebhookSubscriptionsResponse,
  type OmegaConnectorRecordWebhookTestResponse,
  type OmegaConnectorDocumentResponse,
  type OmegaConnectorDocumentsResponse,
  type OmegaConnectorExportBundle,
  type OmegaConnectorExportResponse,
  type OmegaConnectorRecordEmissionResponse,
  type OmegaConnectorRecordEmissionsResponse,
  type OmegaConnectorRecordEmitResponse,
  type OmegaConnectorRecordDeleteResponse,
  type OmegaConnectorRecordResponse,
  type OmegaConnectorRecordsIngestResponse,
  type OmegaConnectorRecordsResponse,
  type OmegaConnectorReplayReceiptResponse,
  type OmegaConnectorReplayRequest,
  type OmegaConnectorReplayResponse,
  type OmegaConnectorReplaysResponse,
  type OmegaConnectorSearchResponse,
  type OmegaConnectorSourceDeleteResponse,
  type OmegaConnectorSourceResponse,
  type OmegaConnectorSourcesResponse,
  type OmegaConnectorSync,
  type OmegaConnectorSyncMutationResponse,
  type OmegaConnectorSyncResponse,
  type OmegaConnectorSyncSchedule,
  type OmegaConnectorSyncScheduleDeleteResponse,
  type OmegaConnectorSyncScheduleFireResponse,
  type OmegaConnectorSyncScheduleResponse,
  type OmegaConnectorSyncScheduleRun,
  type OmegaConnectorSyncScheduleRunsResponse,
  type OmegaConnectorSyncSchedulesResponse,
  type OmegaConnectorSyncsResponse,
  type OmegaMcpActionResponse,
  type OmegaMcpCatalogResponse,
  type OmegaMcpConnectRequest,
  type OmegaMcpDisconnectRequest,
  type OmegaMcpListResponse,
  type OmegaMcpServerAssertion,
  type OmegaKeysMutationOptions,
  type OmegaRequestOptions,
  type OmegaJsonValue,
  type OmegaRunStreamFrame,
  type OmegaRunStreamOptions,
  type WorkspaceEvent,
  type WorkspaceEventType,
  type OmegaClientResource
} from "./client.js";

const RESOURCES = Object.keys(OMEGA_CLIENT_SURFACE) as OmegaClientResource[];

/** A stub fetch that records the last call and returns a canned JSON 200 (or a supplied response). */
function stubFetch(response?: { status?: number; body?: unknown }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const status = response?.status ?? 200;
    const body = response?.body ?? { ok: true };
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

function canonicalRoutingHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonicalRoutingValue(value)), "utf8").digest("hex");
}

function canonicalRoutingValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalRoutingValue);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, canonicalRoutingValue(record[key])]));
  }
  return value;
}

function managedDeploymentRoutingResponse(
  rates: readonly { readonly providerId: string; readonly inputPerMillionUsd: number; readonly outputPerMillionUsd: number }[],
  sha256 = canonicalRoutingHash(rates)
) {
  return {
    schemaVersion: "omega-os-agents/v1",
    generatedAt: "2026-07-10T00:00:00.000Z",
    agent: { name: "support", description: "Support", source: "api", status: "deployed" },
    deployments: [{
      action: "deployed",
      agentId: "support",
      processId: "process-1",
      version: 1,
      at: "2026-07-10T00:00:00.000Z",
      active: true,
      effectiveModelRouting: {
        schemaVersion: "omega-managed-model-routing/v2",
        source: "daemon_runtime",
        live: true,
        backend: "codex",
        provider: "openai",
        model: "gpt-5.5",
        providerId: "openai:gpt-5.5",
        agentId: "support",
        processId: "process-1",
        deploymentVersion: 1,
        hardLimits: {
          maxRunTokens: true,
          maxRunCostUsd: true,
          maxTokens: 4096,
          maxCostUsd: 0.25,
          perTask: { maxWallMs: 30_000 },
          honorsMaxOutputTokens: true,
          hardInputEstimator: { identity: "provider-hard-input-estimator/v1:openai:gpt-5.5", providerId: "openai:gpt-5.5" },
          deadlineAbort: {
            enforced: true,
            deadlineOrigin: "task_created_at",
            abortsInFlight: true,
            terminalStatus: "failed",
            failureCode: "budget_exceeded",
            retriesAfterDeadline: false
          }
        },
        priceTable: { sha256, rates }
      }
    }]
  };
}

function workspaceEventFixture(conversationId = "conv/stream") {
  const at = "2026-07-12T12:00:00.000Z";
  const durableBase = (seq: number) => ({
    schemaVersion: "omega-workspace/v1" as const,
    seq,
    conversationId,
    at
  });
  const events = [
    {
      ...durableBase(1_000_000_000_001),
      type: "message_delta",
      messageId: "message/streaming",
      role: "agent",
      delta: "Working"
    },
    {
      ...durableBase(1),
      type: "message_complete",
      message: {
        id: "message/1",
        conversationId,
        role: "agent",
        text: "Complete",
        at,
        sources: [{ url: "https://example.test/source", title: "Source", via: "web_search", accessedAt: at }]
      }
    },
    {
      ...durableBase(2),
      type: "activity",
      step: { id: "task/1:step-0", kind: "tool", title: "Search", status: "ok", detail: { result: true } }
    },
    {
      ...durableBase(1_000_000_000_002),
      type: "activity_output",
      stepId: "task/1:step-1",
      stream: "stdout",
      chunk: "output\n",
      truncated: true
    },
    {
      ...durableBase(3),
      type: "receipt",
      receipt: { id: "receipt/1", kind: "verification", status: "pass", reasonCodes: ["verified"], at }
    },
    {
      ...durableBase(4),
      type: "artifact",
      artifact: { id: "artifact/1", name: "report.md", sha256: "a".repeat(64), bytes: 12, mime: "text/markdown", at }
    },
    {
      ...durableBase(5),
      type: "memory_write",
      memoryWrite: { id: "memory/1", seq: 1, kind: "episodic", tier: "warm", producer: "agent", at }
    },
    { ...durableBase(6), type: "cost", costUsd: 0.25, tokens: 512 },
    {
      ...durableBase(7),
      type: "approval_request",
      approval: {
        id: "approval/1",
        conversationId,
        title: "Log in",
        risk: "high",
        requestedAt: at,
        proposedAction: { kind: "browser", summary: "Open account" },
        takeover: {
          kind: "browser_login_takeover",
          sessionId: "task/browser-login",
          loginUrl: "https://example.test/login",
          lastScreenshot: { sessionId: "session/1", artifactId: "artifact/shot", sha256: "b".repeat(64) },
          preferredTier: "vnc"
        }
      }
    },
    { ...durableBase(8), type: "approval_resolved", approvalId: "approval/1", decision: "approve" },
    { ...durableBase(9), type: "status", status: "done" },
    { ...durableBase(10), type: "error", message: "reported error" },
    { ...durableBase(11), type: "done" }
  ] as const satisfies readonly WorkspaceEvent[];
  return { conversationId, at, events } as const;
}

function workspaceSseFrame(event: WorkspaceEvent, id?: number, lineEnding = "\n"): string {
  return [
    ...(id !== undefined ? [`id: ${id}`] : []),
    `event: ${event.type}`,
    `data: ${JSON.stringify(event)}`,
    "",
    ""
  ].join(lineEnding);
}

function byteStreamResponse(
  chunks: readonly (string | Uint8Array)[],
  options: { readonly status?: number; readonly headers?: Readonly<Record<string, string>>; readonly close?: boolean } = {}
): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      if (options.close !== false) controller.close();
    }
  });
  return new Response(body, {
    status: options.status ?? 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", ...options.headers }
  });
}

function streamingFetch(response: () => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return response();
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

async function collectRunStream(iterable: AsyncIterable<OmegaRunStreamFrame>): Promise<OmegaRunStreamFrame[]> {
  const frames: OmegaRunStreamFrame[] = [];
  for await (const frame of iterable) frames.push(frame);
  return frames;
}

function emptyConnectorExportBundle(
  connectorId = "warehouse/main",
  accountId = "acct/1"
): OmegaConnectorExportBundle {
  return {
    schemaVersion: "omega-os-connector-data/v1",
    kind: "connector-data-export",
    scope: { connectorId, accountId },
    sources: [],
    records: [],
    checksum: "a".repeat(64)
  };
}

function connectorDataOmniResponse() {
  const generatedAt = "2026-07-10T00:00:00.000Z";
  const scope = { connectorId: "warehouse/main", accountId: "acct/1" } as const;
  const source = {
    id: "source/1",
    ...scope,
    grantId: "grant/1",
    providerAccountRef: "provider/1",
    status: "active",
    retentionDays: 30,
    config: {},
    createdAt: generatedAt,
    updatedAt: generatedAt
  } as const;
  const sync = {
    id: "sync/1",
    ...scope,
    sourceId: source.id,
    mode: "incremental",
    status: "succeeded",
    attempt: 1,
    idempotencyKey: "sync-key",
    counts: { received: 1, created: 1, updated: 0, unchanged: 0 },
    errors: [],
    createdAt: generatedAt,
    updatedAt: generatedAt
  } as const;
  const schedule = {
    id: "schedule/1",
    ...scope,
    sourceId: source.id,
    title: "Hourly warehouse sync",
    cadence: { kind: "interval", ms: 3_600_000 },
    mode: "incremental",
    enabled: true,
    nextRunAt: "2026-07-10T01:00:00.000Z",
    lastRunAt: generatedAt,
    lastRunStatus: "queued",
    lastSyncId: sync.id,
    lastRunHash: `sha256-${"c".repeat(64)}`,
    runCount: 1,
    createdAt: generatedAt,
    updatedAt: generatedAt
  } as const;
  const scheduleRun = {
    id: "schedule-run/1",
    ...scope,
    scheduleId: schedule.id,
    sourceId: source.id,
    sequence: 1,
    scheduledFor: generatedAt,
    firedAt: generatedAt,
    status: "queued",
    mode: "incremental",
    idempotencyKey: "schedule-run-key",
    manual: true,
    syncId: sync.id,
    missedWindows: 0,
    hash: `sha256-${"c".repeat(64)}`
  } as const;
  const record = {
    id: "record/1",
    ...scope,
    sourceId: source.id,
    externalId: "external/1",
    type: "document",
    status: "active",
    title: "Record",
    content: "content",
    data: {},
    metadata: {},
    ingestedAt: generatedAt,
    updatedAt: generatedAt,
    version: 1,
    checksum: "b".repeat(64),
    provenance: { ...scope, sourceId: source.id, externalId: "external/1", syncId: sync.id }
  } as const;
  const replay = {
    id: "replay/1",
    ...scope,
    idempotencyKey: "replay-key",
    bundleChecksum: "a".repeat(64),
    sourceCount: 1,
    recordCount: 1,
    created: 1,
    updated: 0,
    unchanged: 0,
    createdAt: generatedAt
  } as const;
  const emission = {
    id: "emission/1",
    at: generatedAt,
    bindingId: "binding/1",
    status: "recorded",
    eventType: "connector.record.emitted",
    recordId: record.id,
    recordVersion: 1,
    recordChecksum: record.checksum,
    fanoutRequested: true,
    deliveries: { total: 1, pending: 0, delivered: 1, failed: 0 }
  } as const;
  return {
    schemaVersion: "omega-os-connector-data/v1",
    generatedAt,
    ok: true,
    data: {
      ...scope,
      sources: 1,
      records: 1,
      documents: 1,
      syncs: { queued: 0, running: 0, succeeded: 1, failed: 0 },
      replays: 1,
      recordEvents: { available: true, bindingId: "binding/1", emissions: 1 }
    },
    source,
    sources: [source],
    sync,
    syncs: [sync],
    schedule,
    schedules: [schedule],
    run: scheduleRun,
    runs: [scheduleRun],
    record,
    records: [record],
    document: record,
    documents: [record],
    emission,
    emissions: [emission],
    replay,
    replays: [replay],
    receipt: replay,
    bundle: { schemaVersion: "omega-os-connector-data/v1", kind: "connector-data-export", scope, sources: [source], records: [record], checksum: "a".repeat(64) },
    page: { total: 1 },
    query: "open incidents",
    duplicate: false,
    accepted: 1,
    deleted: true
  } as const;
}

function channelOmniResponse() {
  const generatedAt = "2026-07-10T00:00:00.000Z";
  const scope = { kind: "tenant", accountId: "acct/1", orgId: "org/1" } as const;
  const event = {
    scope,
    id: "trigger/1",
    seq: 1,
    at: generatedAt,
    dedupeKey: "slack alerts:evt/1",
    agentId: "researcher",
    taskId: "task/1",
    channelId: "slack alerts",
    channelKind: "webhook",
    eventId: "evt/1",
    metadata: { provider: "slack" },
    payload: { text: "hi" }
  } as const;
  const subscription = {
    scope,
    id: "sub/1",
    channelId: "slack alerts",
    url: "https://hooks.example.test/omega",
    status: "active",
    createdAt: generatedAt,
    updatedAt: generatedAt,
    agentId: "researcher",
    eventTypes: ["message.created"],
    headerNames: ["X-Customer-Key"],
    hasSigningSecret: true,
    retryPolicy: { maxAttempts: 3, initialDelayMs: 500, maxDelayMs: 5000 }
  } as const;
  const delivery = {
    scope,
    id: "del/1",
    at: generatedAt,
    updatedAt: generatedAt,
    channelId: "slack alerts",
    subscriptionId: subscription.id,
    eventKey: event.dedupeKey,
    targetUrl: subscription.url,
    status: "delivered",
    attempts: 1,
    cycleAttempt: 1,
    redriveCount: 0,
    statusCode: 204,
    attemptHistory: [{ at: generatedAt, status: "delivered", statusCode: 204 }]
  } as const;
  return {
    schemaVersion: "os-channels/v1",
    generatedAt,
    ok: true,
    status: "submitted",
    duplicate: false,
    taskId: event.taskId,
    taskStatus: "queued",
    triggerEventId: event.id,
    dedupeKey: event.dedupeKey,
    agentId: event.agentId,
    channelId: event.channelId,
    eventId: event.eventId,
    total: 1,
    items: [event],
    event,
    subscriptions: [subscription],
    subscription,
    eventKey: event.dedupeKey,
    counts: { pending: 0, delivered: 1, deadLetter: 0 },
    deliveries: [delivery],
    delivery
  } as const;
}

function channelCreateSubscriptionResponse(channelId: string, duplicate = false) {
  const fixture = channelOmniResponse();
  return {
    schemaVersion: "os-channels/v1",
    generatedAt: fixture.generatedAt,
    ok: true,
    channelId,
    status: duplicate ? "deduplicated" : "created",
    duplicate,
    subscription: { ...fixture.subscription, channelId },
    request_id: `req_subscription_${duplicate ? "deduplicated" : "created"}`
  } as const;
}

function channelOmniFetch() {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const request = { url: String(url), init: init ?? {} };
    calls.push(request);
    const parsed = new URL(request.url);
    const createSubscription =
      request.init.method === "POST" && /\/os\/channels\/[^/]+\/subscriptions$/u.test(parsed.pathname);
    const channelId = decodeURIComponent(parsed.pathname.split("/")[3] ?? "");
    const historyRead =
      request.init.method === "GET" &&
      (/\/os\/channels\/[^/]+\/(?:events|event-export)$/u.test(parsed.pathname) || parsed.pathname.endsWith("/deliveries"));
    const body = createSubscription
      ? channelCreateSubscriptionResponse(channelId)
      : {
          ...channelOmniResponse(),
          ...(historyRead
            ? { page: { limit: Number(parsed.searchParams.get("limit")), hasMore: false } }
            : {})
        };
    return new Response(JSON.stringify(body), {
      status: createSubscription ? 201 : 200,
      headers: { "content-type": "application/json" }
    });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

function channelTestSubscriptionResponse(): OmegaChannelTestSubscriptionResponse {
  const response = channelOmniResponse();
  const subscriptionId = response.subscription.id;
  const event = {
    ...response.event,
    id: "probe-event/1",
    taskId: "probe-event/1",
    dedupeKey: "webhook-probe:probe-event/1",
    agentId: "omega-webhook-probe",
    channelKind: "webhook.probe",
    eventId: "omega.webhook.test",
    metadata: {
      protocol: "omega-webhook-probe/v1",
      eventType: "omega.webhook.test",
      synthetic: true,
      subscriptionId
    },
    payload: {
      protocol: "omega-webhook-probe/v1",
      type: "omega.webhook.test",
      probeId: "probe-event/1",
      channelId: response.channelId,
      subscriptionId,
      sentAt: response.generatedAt
    }
  } as const;
  return {
    schemaVersion: response.schemaVersion,
    ok: true,
    generatedAt: response.generatedAt,
    request_id: "req_probe_1",
    channelId: response.channelId,
    subscriptionId,
    event,
    delivery: {
      ...response.delivery,
      eventKey: event.dedupeKey,
      triggerEventId: event.id,
      eventDedupeKey: event.dedupeKey,
      providerEventId: event.eventId
    }
  };
}

function connectorRecordWebhookFixture(orgId: string | null = "org/1") {
  const generatedAt = "2026-07-10T00:00:00.000Z";
  const channelId = "connector-records/binding";
  const scope = {
    kind: "tenant",
    accountId: "acct/1",
    ...(orgId !== null ? { orgId } : {})
  } as const;
  const receipt = {
    auditEntryId: "audit-connector-webhook-1",
    hash: "audit-hash-1",
    previousHash: null,
    recordedAt: generatedAt
  } as const;
  const subscription = {
    scope,
    id: "sub/1",
    channelId,
    url: "https://hooks.example.test/***",
    status: "active",
    createdAt: generatedAt,
    updatedAt: generatedAt,
    description: "Connector record receiver",
    eventTypes: ["connector.record.emitted"],
    hasSigningSecret: true,
    retryPolicy: { maxAttempts: 3, initialDelayMs: 500, maxDelayMs: 5000 }
  } as const satisfies OmegaConnectorRecordWebhookSubscription;
  const subscriptions = {
    schemaVersion: "os-channels/v1",
    ok: true,
    generatedAt,
    request_id: "req-record-webhooks-list",
    receipt,
    channelId,
    subscriptions: [subscription]
  } as const satisfies OmegaConnectorRecordWebhookSubscriptionsResponse;
  const item = {
    schemaVersion: "os-channels/v1",
    ok: true,
    generatedAt,
    request_id: "req-record-webhook-item",
    receipt,
    channelId,
    subscription
  } as const satisfies OmegaConnectorRecordWebhookSubscriptionResponse;
  const genericTest = channelTestSubscriptionResponse();
  const event = {
    ...genericTest.event,
    scope,
    channelId,
    metadata: { ...genericTest.event.metadata, subscriptionId: subscription.id },
    payload: {
      ...genericTest.event.payload,
      channelId,
      subscriptionId: subscription.id
    }
  } as const;
  const test = {
    ...genericTest,
    receipt,
    channelId,
    subscriptionId: subscription.id,
    event,
    delivery: {
      ...genericTest.delivery,
      scope,
      channelId,
      subscriptionId: subscription.id
    }
  } as const satisfies OmegaConnectorRecordWebhookTestResponse;
  return { generatedAt, scope, receipt, subscription, subscriptions, item, test } as const;
}

function channelListResponse(): OmegaChannelsResponse {
  const generatedAt = "2026-07-10T00:00:00.000Z";
  return {
    schemaVersion: "os-channels/v1",
    generatedAt,
    request_id: "req_channels_1",
    total: 2,
    channels: [
      {
        scope: { kind: "tenant", accountId: "acct/1", orgId: "org/1", workspaceId: "workspace/1" },
        channelId: "slack alerts",
        events: 4,
        subscriptions: { total: 2, active: 1, disabled: 1 },
        deliveries: { total: 3, pending: 1, delivered: 1, deadLetter: 1 },
        declarations: { total: 4, activeAgents: 3, deployedAgents: 2 },
        lastEventAt: generatedAt,
        lastDeliveryAt: generatedAt
      },
      {
        scope: { kind: "deployment", deploymentId: "default" },
        channelId: "managed-runs",
        events: 0,
        subscriptions: { total: 0, active: 0, disabled: 0 },
        deliveries: { total: 0, pending: 0, delivered: 0, deadLetter: 0 }
      }
    ]
  };
}

function channelDeliverySloResponse(
  preset: "24h" | "7d" | "30d" = "24h",
  subscriptionId?: string
): OmegaChannelDeliverySloResponse {
  const config = {
    "24h": { durationMs: 86_400_000, bucketMs: 300_000, bucketCount: 288 },
    "7d": { durationMs: 604_800_000, bucketMs: 3_600_000, bucketCount: 168 },
    "30d": { durationMs: 2_592_000_000, bucketMs: 21_600_000, bucketCount: 120 }
  } as const;
  const selected = config[preset];
  const toMs = Date.parse("2026-07-10T00:00:00.000Z");
  const fromMs = toMs - selected.durationMs;
  const emptyLatency = { samples: 0, p50: null, p95: null, p99: null } as const;
  const buckets = Array.from({ length: selected.bucketCount }, (_, index) => {
    const from = new Date(fromMs + index * selected.bucketMs).toISOString();
    const to = new Date(fromMs + (index + 1) * selected.bucketMs).toISOString();
    if (index === 0) {
      return {
        from,
        to,
        total: 2,
        eligible: 2,
        good: 1,
        bad: 1,
        inFlight: 0,
        timelyDeliveryRate: 0.5,
        latencyMs: { samples: 2, p50: 2_000, p95: 6_000, p99: 6_000 },
        syntheticExcluded: 0,
        legacyWithoutSuccessEvidence: 0
      } as const;
    }
    return {
      from,
      to,
      total: 0,
      eligible: 0,
      good: 0,
      bad: 0,
      inFlight: 0,
      timelyDeliveryRate: null,
      latencyMs: emptyLatency,
      syntheticExcluded: 0,
      legacyWithoutSuccessEvidence: 0
    } as const;
  });
  return {
    schemaVersion: "os-channels/v1",
    generatedAt: new Date(toMs).toISOString(),
    request_id: "req_channel_slo_1",
    channelId: "release:events",
    filter: { ...(subscriptionId !== undefined ? { subscriptionId } : {}) },
    policy: {
      id: "omega-webhook-delivery-slo/v1",
      targetTimelyDeliveryRate: 0.99,
      deliveryDeadlineMs: 300_000,
      maxSuccessfulDeliveryP95Ms: 10_000,
      criticalMinEligible: 20,
      alertWindowMs: 86_400_000
    },
    window: {
      preset,
      from: new Date(fromMs).toISOString(),
      to: new Date(toMs).toISOString(),
      bucketMs: selected.bucketMs
    },
    summary: {
      total: 2,
      eligible: 2,
      good: 1,
      bad: 1,
      inFlight: 0,
      current: { pending: 0, delivered: 2, deadLetter: 0 },
      timelyDeliveryRate: 0.5,
      latencyMs: { samples: 2, p50: 2_000, p95: 6_000, p99: 6_000 },
      syntheticExcluded: 0,
      legacyWithoutSuccessEvidence: 0
    },
    alert: {
      evidence: "low",
      verdict: "degraded",
      severity: "warning",
      breaches: [
        {
          slo: "timely_delivery_rate",
          label: "timely delivery rate",
          observed: 0.5,
          threshold: 0.99,
          direction: "below"
        }
      ]
    },
    buckets
  };
}

function channelDeliverySloCustomResponse(
  from: string,
  to: string,
  subscriptionId?: string,
  generatedAt = new Date(Date.parse(to) + 60_000).toISOString()
): OmegaChannelDeliverySloResponse {
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  const durationMs = toMs - fromMs;
  const bucketMs = durationMs <= 86_400_000 ? 300_000 : durationMs <= 604_800_000 ? 3_600_000 : 21_600_000;
  const bucketCount = Math.ceil(durationMs / bucketMs);
  const emptyLatency = { samples: 0, p50: null, p95: null, p99: null } as const;
  const buckets = Array.from({ length: bucketCount }, (_, index) => {
    const bucketFromMs = fromMs + index * bucketMs;
    const bucketToMs = Math.min(bucketFromMs + bucketMs, toMs);
    const bucket = {
      from: new Date(bucketFromMs).toISOString(),
      to: new Date(bucketToMs).toISOString(),
      total: 0,
      eligible: 0,
      good: 0,
      bad: 0,
      inFlight: 0,
      timelyDeliveryRate: null,
      latencyMs: emptyLatency,
      syntheticExcluded: 0,
      legacyWithoutSuccessEvidence: 0
    } as const;
    if (index !== 0) return bucket;
    return {
      ...bucket,
      total: 2,
      eligible: 2,
      good: 1,
      bad: 1,
      timelyDeliveryRate: 0.5,
      latencyMs: { samples: 2, p50: 2_000, p95: 6_000, p99: 6_000 }
    } as const;
  });
  return {
    schemaVersion: "os-channels/v1",
    generatedAt,
    request_id: "req_channel_slo_custom_1",
    channelId: "release:events",
    filter: { ...(subscriptionId !== undefined ? { subscriptionId } : {}) },
    policy: {
      id: "omega-webhook-delivery-slo/v1",
      targetTimelyDeliveryRate: 0.99,
      deliveryDeadlineMs: 300_000,
      maxSuccessfulDeliveryP95Ms: 10_000,
      criticalMinEligible: 20,
      alertWindowMs: 86_400_000
    },
    window: { preset: "custom", from, to, bucketMs },
    summary: {
      total: 2,
      eligible: 2,
      good: 1,
      bad: 1,
      inFlight: 0,
      current: { pending: 0, delivered: 2, deadLetter: 0 },
      timelyDeliveryRate: 0.5,
      latencyMs: { samples: 2, p50: 2_000, p95: 6_000, p99: 6_000 },
      syntheticExcluded: 0,
      legacyWithoutSuccessEvidence: 0
    },
    alert: {
      evidence: "low",
      verdict: "degraded",
      severity: "warning",
      breaches: [
        {
          slo: "timely_delivery_rate",
          label: "timely delivery rate",
          observed: 0.5,
          threshold: 0.99,
          direction: "below"
        }
      ]
    },
    buckets
  };
}

function channelAlertsFixture(channelId = "release/incidents") {
  const generatedAt = "2026-07-10T00:00:00.000Z";
  const openedAt = "2026-07-10T00:01:00.000Z";
  const acknowledgedAt = "2026-07-10T00:02:00.000Z";
  const resolvedAt = "2026-07-10T00:03:00.000Z";
  const notificationSubscriptionId = "subscription/alerts";
  const monitoredSubscriptionId = "subscription/primary";
  const policyInput = {
    name: "Webhook delivery breach",
    monitoredSubscriptionId,
    notificationSubscriptionId,
    severities: ["warning", "critical"],
    repeatIntervalMs: 3_600_000
  } as const satisfies OmegaChannelAlertPolicyCreateInput;
  const policy = {
    id: "policy/1",
    channelId,
    name: policyInput.name,
    classifierId: "omega-webhook-delivery-slo/v1",
    status: "active",
    monitoredSubscriptionId,
    notificationSubscriptionId,
    severities: policyInput.severities,
    repeatIntervalMs: policyInput.repeatIntervalMs,
    createdAt: generatedAt,
    updatedAt: generatedAt,
    lastEvaluatedAt: openedAt
  } as const satisfies OmegaChannelAlertPolicy;
  const disabledPolicy = {
    ...policy,
    status: "disabled",
    updatedAt: resolvedAt,
    disabledAt: resolvedAt
  } as const satisfies OmegaChannelAlertPolicy;
  const deliveryEvidence = {
    id: "evidence/1",
    kind: "delivery",
    label: "Webhook delivery reached dead letter",
    at: openedAt,
    subscriptionId: monitoredSubscriptionId,
    eventKey: "event/1",
    deliveryId: "delivery/1",
    status: "dead_letter",
    statusCode: 500,
    reason: "retry exhausted"
  } as const satisfies OmegaChannelIncidentEvidence;
  const openedTransition = {
    id: "transition/1",
    at: openedAt,
    action: "opened",
    to: "open"
  } as const satisfies OmegaChannelIncidentTransition;
  const acknowledgedTransition = {
    id: "transition/2",
    at: acknowledgedAt,
    action: "acknowledged",
    from: "open",
    to: "acknowledged",
    note: "Investigating",
    idempotencyKey: "incident-ack-key"
  } as const satisfies OmegaChannelIncidentTransition;
  const resolvedTransition = {
    id: "transition/3",
    at: resolvedAt,
    action: "resolved",
    from: "acknowledged",
    to: "resolved",
    resolution: "fixed",
    note: "Retries drained",
    idempotencyKey: "incident-resolve-key"
  } as const satisfies OmegaChannelIncidentTransition;
  const deliveredNotificationStatus = {
    status: "delivered",
    total: 1,
    counts: { pending: 0, delivered: 1, deadLetter: 0 },
    lastDeliveryAt: resolvedAt
  } as const;
  const incident = {
    id: "incident/1",
    channelId,
    policyId: policy.id,
    status: "open",
    severity: "critical",
    summary: "One durable webhook delivery reached dead letter.",
    openedAt,
    updatedAt: openedAt,
    lastObservedAt: openedAt,
    monitoredSubscriptionId,
    notificationSubscriptionId,
    evidence: [deliveryEvidence],
    transitions: [openedTransition],
    notificationStatus: { status: "none", total: 0, counts: { pending: 0, delivered: 0, deadLetter: 0 } }
  } as const satisfies OmegaChannelIncident;
  const acknowledgedIncident = {
    ...incident,
    status: "acknowledged",
    updatedAt: acknowledgedAt,
    lastObservedAt: acknowledgedAt,
    acknowledgedAt,
    transitions: [openedTransition, acknowledgedTransition],
    notificationStatus: deliveredNotificationStatus
  } as const satisfies OmegaChannelIncident;
  const resolvedIncident = {
    ...acknowledgedIncident,
    status: "resolved",
    updatedAt: resolvedAt,
    lastObservedAt: resolvedAt,
    resolvedAt,
    resolution: "fixed",
    transitions: [openedTransition, acknowledgedTransition, resolvedTransition],
    notificationStatus: deliveredNotificationStatus
  } as const satisfies OmegaChannelIncident;
  const notificationDelivery = {
    id: "notification/1",
    at: acknowledgedAt,
    updatedAt: resolvedAt,
    channelId,
    incidentId: incident.id,
    subscriptionId: notificationSubscriptionId,
    eventKey: "alert:incident/1:acknowledged",
    status: "delivered",
    attempts: 1,
    statusCode: 202
  } as const satisfies OmegaChannelIncidentNotificationDelivery;
  const notifications = {
    schemaVersion: "os-channel-alerts/v1",
    generatedAt,
    channelId,
    incidentId: incident.id,
    total: 1,
    counts: { pending: 0, delivered: 1, deadLetter: 0 },
    deliveries: [notificationDelivery]
  } as const satisfies OmegaChannelIncidentNotificationsResponse;
  return {
    generatedAt,
    policyInput,
    policy,
    disabledPolicy,
    deliveryEvidence,
    notificationDelivery,
    incident,
    acknowledgedIncident,
    resolvedIncident,
    policies: {
      schemaVersion: "os-channel-alerts/v1",
      generatedAt,
      channelId,
      total: 1,
      items: [policy]
    } as const satisfies OmegaChannelAlertPoliciesResponse,
    createdPolicy: {
      schemaVersion: "os-channel-alerts/v1",
      generatedAt,
      channelId,
      ok: true,
      status: "created",
      duplicate: false,
      policy
    } as const satisfies OmegaChannelAlertPolicyMutationResponse,
    policyResponse: {
      schemaVersion: "os-channel-alerts/v1",
      generatedAt,
      channelId,
      policy
    } as const satisfies OmegaChannelAlertPolicyResponse,
    disabledPolicyResponse: {
      schemaVersion: "os-channel-alerts/v1",
      generatedAt,
      channelId,
      ok: true,
      policy: disabledPolicy
    } as const satisfies OmegaChannelAlertPolicyMutationResponse,
    incidents: {
      schemaVersion: "os-channel-alerts/v1",
      generatedAt,
      channelId,
      total: 1,
      filter: {},
      items: [incident]
    } as const satisfies OmegaChannelIncidentsResponse,
    incidentResponse: {
      schemaVersion: "os-channel-alerts/v1",
      generatedAt,
      channelId,
      incident
    } as const satisfies OmegaChannelIncidentResponse,
    acknowledged: {
      schemaVersion: "os-channel-alerts/v1",
      generatedAt,
      channelId,
      ok: true,
      incident: acknowledgedIncident
    } as const satisfies OmegaChannelIncidentTransitionResponse,
    resolved: {
      schemaVersion: "os-channel-alerts/v1",
      generatedAt,
      channelId,
      ok: true,
      incident: resolvedIncident
    } as const satisfies OmegaChannelIncidentTransitionResponse,
    notifications
  } as const;
}

function channelCapabilitiesFixture(channelId = "partner/webhooks") {
  const generatedAt = "2026-07-10T00:00:00.000Z";
  const sourceAt = "2026-07-09T23:30:00.000Z";
  const scope = { kind: "tenant", accountId: "acct/1", orgId: "org/1", workspaceId: "workspace/1" } as const;
  const eventType = "customer:updated";
  const schemaRequest = {
    eventType,
    version: 2,
    schema: {
      type: "object",
      properties: { customerId: { type: "string" } },
      required: ["customerId"],
      additionalProperties: false
    }
  } as const satisfies OmegaChannelCreateEventSchemaRequest;
  const eventSchema = {
    scope,
    id: "schema/1",
    channelId,
    eventType,
    version: schemaRequest.version,
    dialect: "https://json-schema.org/draft/2020-12/schema",
    digest: "a".repeat(64),
    createdAt: sourceAt,
    schema: schemaRequest.schema
  } as const;
  const recordRequest = {
    idempotencyKey: "record-body-key",
    eventType,
    schemaVersion: schemaRequest.version,
    payload: { customerId: "customer/1" },
    metadata: { source: "sdk-test" },
    emit: true,
    subscriptionId: "subscription/1"
  } as const;
  const recordedEvent = {
    scope,
    id: "event/1",
    seq: 1,
    at: sourceAt,
    dedupeKey: "webhook-event:record-key-digest",
    agentId: "omega-webhook-api",
    taskId: "event/1",
    channelId,
    channelKind: "webhook.custom",
    metadata: {
      source: "sdk-test",
      eventType,
      omegaWebhook: {
        protocol: "omega-webhook-event/v1",
        schemaId: eventSchema.id,
        schemaVersion: eventSchema.version,
        schemaDigest: eventSchema.digest,
        requestHash: "b".repeat(64)
      }
    },
    payload: recordRequest.payload
  } as const;
  const recordedDelivery = {
    scope,
    id: "delivery/record-1",
    at: sourceAt,
    updatedAt: sourceAt,
    channelId,
    subscriptionId: recordRequest.subscriptionId,
    eventKey: recordedEvent.dedupeKey,
    targetUrl: "https://hooks.example.test/channel",
    status: "delivered",
    attempts: 1,
    cycleAttempt: 1,
    redriveCount: 0,
    triggerEventId: recordedEvent.id,
    eventDedupeKey: recordedEvent.dedupeKey,
    statusCode: 204,
    attemptHistory: [{ at: sourceAt, status: "delivered", statusCode: 204 }]
  } as const;
  const replayRequest = {
    idempotencyKey: "replay-body-key",
    from: "2026-07-09T23:00:00.000Z",
    to: "2026-07-09T23:59:59.000Z",
    subscriptionId: recordRequest.subscriptionId,
    eventTypes: [eventType],
    limit: 25
  } as const satisfies OmegaChannelCreateReplayRequest;
  const replayReceipt = {
    scope,
    id: "replay/1",
    channelId,
    idempotencyKey: replayRequest.idempotencyKey,
    createdAt: generatedAt,
    from: replayRequest.from,
    to: replayRequest.to,
    subscriptionId: replayRequest.subscriptionId,
    eventTypes: replayRequest.eventTypes,
    limit: replayRequest.limit,
    selected: 1,
    truncated: false,
    sourceEventIds: [recordedEvent.id],
    replayEventIds: ["replay-event/1"]
  } as const;
  const replayEvent = {
    ...recordedEvent,
    id: replayReceipt.replayEventIds[0],
    seq: 2,
    at: replayReceipt.createdAt,
    dedupeKey: `webhook-replay:${replayReceipt.id}:${recordedEvent.id}`,
    channelKind: "webhook.replay",
    metadata: {
      ...recordedEvent.metadata,
      omegaReplay: {
        protocol: "omega-webhook-replay/v1",
        replayId: replayReceipt.id,
        sourceEventId: recordedEvent.id,
        sourceSeq: recordedEvent.seq,
        sourceAt: recordedEvent.at,
        sourceDedupeKey: recordedEvent.dedupeKey
      }
    }
  } as const;
  const replayDelivery = {
    ...recordedDelivery,
    id: "delivery/replay-1",
    at: generatedAt,
    updatedAt: generatedAt,
    eventKey: replayEvent.dedupeKey,
    triggerEventId: replayEvent.id,
    eventDedupeKey: replayEvent.dedupeKey,
    attemptHistory: [{ at: generatedAt, status: "delivered", statusCode: 204 }]
  } as const;
  return {
    channelId,
    eventType,
    schemaRequest,
    recordRequest,
    replayRequest,
    eventSchema,
    recordedEvent,
    recordedDelivery,
    replayReceipt,
    replayEvent,
    replayDelivery,
    schemas: {
      schemaVersion: "os-channels/v1",
      generatedAt,
      channelId,
      total: 1,
      items: [eventSchema],
      request_id: "req_schema_list"
    },
    schema: {
      schemaVersion: "os-channels/v1",
      generatedAt,
      channelId,
      eventSchema,
      request_id: "req_schema_get"
    },
    createdSchema: {
      schemaVersion: "os-channels/v1",
      ok: true,
      generatedAt,
      channelId,
      status: "created",
      duplicate: false,
      eventSchema,
      request_id: "req_schema_create"
    },
    recorded: {
      schemaVersion: "os-channels/v1",
      ok: true,
      generatedAt,
      channelId,
      status: "recorded",
      duplicate: false,
      event: recordedEvent,
      total: 1,
      counts: { pending: 0, delivered: 1, deadLetter: 0 },
      deliveries: [recordedDelivery],
      request_id: "req_event_record"
    },
    replays: {
      schemaVersion: "os-channels/v1",
      generatedAt,
      channelId,
      total: 1,
      items: [replayReceipt],
      request_id: "req_replay_list"
    },
    replay: {
      schemaVersion: "os-channels/v1",
      generatedAt,
      channelId,
      replay: replayReceipt,
      request_id: "req_replay_get"
    },
    createdReplay: {
      schemaVersion: "os-channels/v1",
      ok: true,
      generatedAt,
      channelId,
      status: "created",
      duplicate: false,
      receipt: replayReceipt,
      totalEvents: 1,
      totalDeliveries: 1,
      counts: { pending: 0, delivered: 1, deadLetter: 0 },
      events: [replayEvent],
      deliveries: [replayDelivery],
      request_id: "req_replay_create"
    }
  } as const;
}

function channelRecordEventBatchFixture(channelId = "partner/webhooks") {
  const fixture = channelCapabilitiesFixture(channelId);
  const secondRequest = {
    idempotencyKey: "batch-body-key-2",
    eventType: fixture.eventType,
    schemaVersion: fixture.schemaRequest.version,
    payload: { customerId: "customer/2" },
    metadata: { source: "sdk-batch-test" }
  } as const;
  const request = {
    events: [fixture.recordRequest, secondRequest]
  } as const satisfies OmegaChannelRecordEventBatchRequest;
  const secondEvent = {
    ...fixture.recordedEvent,
    id: "event/2",
    seq: 2,
    dedupeKey: "webhook-event:batch-key-digest-2",
    taskId: "event/2",
    metadata: {
      source: "sdk-batch-test",
      eventType: fixture.eventType,
      omegaWebhook: {
        ...fixture.recordedEvent.metadata.omegaWebhook,
        requestHash: "c".repeat(64)
      }
    },
    payload: secondRequest.payload
  } as const;
  const firstSuccess = {
    index: 0,
    idempotencyKey: fixture.recordRequest.idempotencyKey,
    ok: true,
    status: "recorded",
    duplicate: false,
    event: fixture.recordedEvent,
    total: 1,
    counts: { pending: 0, delivered: 1, deadLetter: 0 },
    deliveries: [fixture.recordedDelivery]
  } as const;
  const secondSuccess = {
    index: 1,
    idempotencyKey: secondRequest.idempotencyKey,
    ok: true,
    status: "recorded",
    duplicate: false,
    event: secondEvent,
    total: 0,
    counts: { pending: 0, delivered: 0, deadLetter: 0 },
    deliveries: []
  } as const;
  const secondFailure = {
    index: 1,
    idempotencyKey: secondRequest.idempotencyKey,
    ok: false,
    code: "not_found",
    message: "No registered schema was found."
  } as const;
  const completed = {
    schemaVersion: "os-channels/v1",
    ok: true,
    status: "completed",
    generatedAt: "2026-07-10T00:00:00.000Z",
    channelId,
    total: 2,
    succeeded: 2,
    failed: 0,
    recorded: 2,
    deduplicated: 0,
    deliveries: 1,
    results: [firstSuccess, secondSuccess],
    request_id: "req_event_batch"
  } as const satisfies OmegaChannelRecordEventBatchResponse;
  const partial = {
    ...completed,
    status: "partial",
    succeeded: 1,
    failed: 1,
    recorded: 1,
    results: [firstSuccess, secondFailure]
  } as const satisfies OmegaChannelRecordEventBatchResponse;
  const repeated = {
    ...completed,
    recorded: 0,
    deduplicated: 2,
    results: [
      { ...firstSuccess, status: "deduplicated", duplicate: true },
      { ...secondSuccess, status: "deduplicated", duplicate: true }
    ]
  } as const satisfies OmegaChannelRecordEventBatchResponse;
  return {
    ...fixture,
    request,
    secondRequest,
    secondEvent,
    firstSuccess,
    secondSuccess,
    secondFailure,
    completed,
    partial,
    repeated
  } as const;
}

function connectorApiKeyFixture(connectorId = "stripe/hosted", agentId = "billing/agent") {
  const generatedAt = "2026-07-10T00:00:00.000Z";
  const binding = {
    bindingId: "binding-public",
    connectorId,
    target: { kind: "agent", agentId },
    capabilities: { dataSync: true, agentTools: true },
    agentId,
    accountId: "acct/1",
    generation: 2,
    createdAt: generatedAt,
    updatedAt: generatedAt,
    mount: {
      status: "mounted",
      lastAttemptAt: generatedAt,
      lastSuccessAt: generatedAt,
      boundTools: ["stripe.customers"]
    }
  } as const;
  return {
    binding,
    status: {
      schemaVersion: "omega-os-connector-api-key/v1",
      generatedAt,
      connectorId,
      auth: "api_key",
      bindings: [binding]
    } satisfies OmegaConnectorApiKeyStatusResponse,
    connected: {
      schemaVersion: "omega-os-connector-api-key/v1",
      generatedAt,
      ok: true,
      accepted: true,
      connected: true,
      idempotent: false,
      rotated: false,
      binding
    } satisfies OmegaConnectorApiKeyMutationResponse,
    remounted: {
      schemaVersion: "omega-os-connector-api-key/v1",
      generatedAt,
      ok: true,
      connectorId,
      agentId,
      connected: true,
      remounted: true,
      binding
    } satisfies OmegaConnectorApiKeyRemountResponse,
    disconnected: {
      schemaVersion: "omega-os-connector-api-key/v1",
      generatedAt,
      ok: true,
      connectorId,
      agentId,
      disconnected: true,
      detached: true
    } satisfies OmegaConnectorApiKeyDisconnectResponse
  } as const;
}

function connectorOrganizationApiKeyFixture(connectorId = "stripe/hosted", orgId = "org/1") {
  const generatedAt = "2026-07-10T00:00:00.000Z";
  const binding = {
    bindingId: "organization-binding-public",
    connectorId,
    target: { kind: "organization", orgId },
    capabilities: { dataSync: true, agentTools: false },
    state: "installed",
    accountId: "acct/1",
    orgId,
    generation: 3,
    createdAt: generatedAt,
    updatedAt: generatedAt
  } as const satisfies OmegaConnectorApiKeyOrganizationBinding;
  return {
    binding,
    status: {
      schemaVersion: "omega-os-connector-api-key/v1",
      generatedAt,
      connectorId,
      auth: "api_key",
      bindings: [binding]
    } satisfies OmegaConnectorApiKeyStatusResponse,
    connected: {
      schemaVersion: "omega-os-connector-api-key/v1",
      generatedAt,
      ok: true,
      accepted: true,
      installed: true,
      idempotent: false,
      rotated: false,
      binding
    } satisfies OmegaConnectorApiKeyOrganizationMutationResponse,
    rotated: {
      schemaVersion: "omega-os-connector-api-key/v1",
      generatedAt,
      ok: true,
      accepted: true,
      installed: true,
      idempotent: false,
      rotated: true,
      binding: { ...binding, generation: binding.generation + 1 }
    } satisfies OmegaConnectorApiKeyOrganizationMutationResponse,
    disconnected: {
      schemaVersion: "omega-os-connector-api-key/v1",
      generatedAt,
      ok: true,
      connectorId,
      bindingId: binding.bindingId,
      target: binding.target,
      disconnected: true,
      removed: true
    } satisfies OmegaConnectorApiKeyDisconnectResponse
  } as const;
}

function connectorOAuthFixture(connectorId = "github/hosted", agentId = "researcher") {
  const generatedAt = "2026-07-10T00:00:00.000Z";
  const binding = {
    bindingId: "oauth-binding-public",
    connectorId,
    target: { kind: "agent", agentId },
    capabilities: { dataSync: true, agentTools: true },
    agentId,
    accountId: "acct/1",
    requestedScopes: ["repo:read"],
    grantedScopes: ["repo:read"],
    refreshable: true,
    connectedAt: generatedAt,
    updatedAt: generatedAt,
    mount: {
      status: "mounted",
      lastAttemptAt: generatedAt,
      lastSuccessAt: generatedAt,
      boundTools: ["github.search_issues"]
    },
    refresh: { status: "idle" }
  } as const;
  return {
    binding,
    status: {
      schemaVersion: "omega-os-connector-oauth/v1",
      generatedAt,
      connectorId,
      auth: "oauth",
      configured: true,
      bindings: [binding]
    } satisfies OmegaConnectorOAuthStatusResponse,
    started: {
      schemaVersion: "omega-os-connector-oauth/v1",
      generatedAt,
      connectorId,
      bindingId: binding.bindingId,
      target: binding.target,
      agentId,
      authorizeUrl: "https://provider.example.test/oauth/authorize"
    } satisfies OmegaConnectorOAuthStartResponse,
    remounted: {
      schemaVersion: "omega-os-connector-oauth/v1",
      generatedAt,
      ok: true,
      connectorId,
      agentId,
      remounted: true,
      toolCount: 1,
      boundTools: ["github.search_issues"]
    } satisfies OmegaConnectorOAuthRemountResponse,
    disconnected: {
      schemaVersion: "omega-os-connector-oauth/v1",
      generatedAt,
      ok: true,
      connectorId,
      agentId,
      disconnected: true
    } satisfies OmegaConnectorOAuthDisconnectResponse
  } as const;
}

function connectorOrganizationOAuthFixture(connectorId = "github/hosted", orgId = "org/1") {
  const generatedAt = "2026-07-10T00:00:00.000Z";
  const binding = {
    bindingId: "oauth-organization-binding-public",
    connectorId,
    target: { kind: "organization", orgId },
    capabilities: { dataSync: true, agentTools: false },
    state: "installed",
    accountId: "acct/1",
    orgId,
    requestedScopes: ["repo:read"],
    grantedScopes: ["repo:read"],
    refreshable: true,
    connectedAt: generatedAt,
    updatedAt: generatedAt,
    refresh: { status: "idle" }
  } as const satisfies OmegaConnectorOAuthOrganizationBinding;
  return {
    binding,
    status: {
      schemaVersion: "omega-os-connector-oauth/v1",
      generatedAt,
      connectorId,
      auth: "oauth",
      configured: true,
      bindings: [binding]
    } satisfies OmegaConnectorOAuthStatusResponse,
    started: {
      schemaVersion: "omega-os-connector-oauth/v1",
      generatedAt,
      connectorId,
      bindingId: binding.bindingId,
      target: binding.target,
      authorizeUrl: "https://provider.example.test/oauth/authorize"
    } satisfies OmegaConnectorOAuthStartResponse,
    disconnected: {
      schemaVersion: "omega-os-connector-oauth/v1",
      generatedAt,
      ok: true,
      connectorId,
      bindingId: binding.bindingId,
      target: binding.target,
      removed: true
    } satisfies OmegaConnectorOAuthDisconnectResponse
  } as const;
}

function mcpFixture() {
  const generatedAt = "2026-07-10T00:00:00.000Z";
  const mount = {
    serverId: "reference/server",
    allowlistId: "reference/server",
    agentId: "support/bot",
    name: "Reference server",
    transport: "http",
    health: "healthy",
    trusted: true,
    toolCount: 1,
    boundTools: ["reference.echo"],
    tools: [{ name: "reference.echo", description: "Echo a value" }],
    mountedAt: generatedAt,
    lastCheckedAt: generatedAt
  } as const;
  const server = {
    id: "reference/server",
    name: "Reference server",
    description: "Allowlisted test server",
    transport: "http",
    trusted: true,
    tags: ["reference", "read-only"]
  } as const;
  const detachedMount = {
    serverId: mount.serverId,
    allowlistId: mount.allowlistId,
    agentId: mount.agentId,
    name: mount.name,
    transport: mount.transport,
    trusted: mount.trusted,
    health: "unknown",
    toolCount: 0,
    boundTools: [],
    mountedAt: mount.mountedAt,
    detachedAt: generatedAt
  } as const;
  return {
    mount,
    server,
    list: {
      schemaVersion: "omega-os-mcp/v1",
      generatedAt,
      mounts: [mount]
    } satisfies OmegaMcpListResponse,
    catalog: {
      schemaVersion: "omega-os-mcp/v1",
      generatedAt,
      servers: [server]
    } satisfies OmegaMcpCatalogResponse,
    connected: {
      schemaVersion: "omega-os-mcp/v1",
      generatedAt,
      mount
    } satisfies OmegaMcpActionResponse,
    disconnected: {
      schemaVersion: "omega-os-mcp/v1",
      generatedAt,
      mount: detachedMount
    } satisfies OmegaMcpActionResponse
  } as const;
}

describe("OmegaClient surface lock (manifest <-> real methods)", () => {
  const client = new OmegaClient({ apiKey: "k" });

  it("every manifest route is a real callable method on its resource facade", () => {
    for (const resource of RESOURCES) {
      const facade = (client as unknown as Record<string, Record<string, unknown>>)[resource];
      expect(facade, `missing resource facade ${resource}`).toBeDefined();
      for (const verb of Object.keys(OMEGA_CLIENT_SURFACE[resource])) {
        expect(typeof facade[verb], `${resource}.${verb} must be a function`).toBe("function");
      }
    }
  });

  it("every public resource method is a manifest route (no undocumented method)", () => {
    for (const resource of RESOURCES) {
      const facade = (client as unknown as Record<string, object>)[resource];
      const methodNames = Object.getOwnPropertyNames(Object.getPrototypeOf(facade)).filter((n) => n !== "constructor");
      for (const name of methodNames) {
        expect(
          resolveOmegaClientRoute(resource, name),
          `${resource}.${name} is a real method but missing from OMEGA_CLIENT_SURFACE`
        ).toBeDefined();
      }
    }
  });

  it("locks managed-agent deployment lifecycle routes and typed defaults", () => {
    expect(resolveOmegaClientRoute("agents", "create")).toEqual({ method: "POST", path: "/os/agents" });
    expect(resolveOmegaClientRoute("agents", "deployments")).toEqual({
      method: "GET",
      path: "/os/agents/:name/deployments"
    });
    expect(resolveOmegaClientRoute("agents", "deploymentRollbacks")).toEqual({
      method: "GET",
      path: "/os/agents/:name/deployment-rollbacks"
    });
    expect(resolveOmegaClientRoute("agents", "deploymentRollback")).toEqual({
      method: "GET",
      path: "/os/agents/:name/deployment-rollbacks/:rollbackId"
    });
    expect(resolveOmegaClientRoute("agents", "rollbackDeployment")).toEqual({
      method: "POST",
      path: "/os/agents/:name/deployments/:version/rollback"
    });
    expect(resolveOmegaClientRoute("agents", "undeploy")).toEqual({
      method: "POST",
      path: "/os/agents/:name/undeploy"
    });
    expect(resolveOmegaClientRoute("agents", "resume")).toEqual({
      method: "POST",
      path: "/os/agents/:name/resume"
    });
    expectTypeOf(client.agents.deployments("support")).toEqualTypeOf<
      OmegaApiPromise<OmegaAgentDeploymentsResponse>
    >();
    expectTypeOf(client.agents.deploymentRollbacks("support", { limit: 10 })).toEqualTypeOf<
      OmegaApiPromise<OmegaAgentDeploymentRollbacksResponse>
    >();
    expectTypeOf(client.agents.deploymentRollback("support", "rollback-1")).toEqualTypeOf<
      OmegaApiPromise<OmegaAgentDeploymentRollbackOperationResponse>
    >();
    expectTypeOf(client.agents.rollbackDeployment("support", 2, {
      expectedDeploymentVersion: 3,
      expectedProcessId: "process/3",
      reason: "restore known-good behavior"
    }, { idempotencyKey: "rollback-2" })).toEqualTypeOf<OmegaApiPromise<OmegaAgentDeploymentRollbackResponse>>();
    expectTypeOf(client.agents.undeploy("support")).toEqualTypeOf<OmegaApiPromise<OmegaAgentActionResponse>>();
    expectTypeOf(client.agents.resume("support")).toEqualTypeOf<OmegaApiPromise<OmegaAgentActionResponse>>();
    expectTypeOf(client.agents.deployments<{ readonly custom: true }>("support")).toEqualTypeOf<
      OmegaApiPromise<{ readonly custom: true }>
    >();
  });

  it("locks the owner-bound native browser evidence route", () => {
    expect(resolveOmegaClientRoute("runs", "nativeBrowserEvidence")).toEqual({
      method: "GET",
      path: "/workspace/conversations/:conversationId/browser/native-evidence"
    });
    expectTypeOf(client.runs.nativeBrowserEvidence("conversation", "run")).toEqualTypeOf<
      OmegaApiPromise<OmegaJsonValue>
    >();
  });

  it("locks auth key routes and one-shot mutation options", () => {
    expect(resolveOmegaClientRoute("keys", "list")).toEqual({ method: "GET", path: "/auth/keys" });
    expect(resolveOmegaClientRoute("keys", "create")).toEqual({ method: "POST", path: "/auth/keys" });
    expect(resolveOmegaClientRoute("keys", "remove")).toEqual({ method: "DELETE", path: "/auth/keys/:id" });
    expect(resolveOmegaClientRoute("keys", "rotate")).toEqual({ method: "POST", path: "/auth/keys/:id/rotate" });

    expectTypeOf(client.keys.create({ name: "console" })).toEqualTypeOf<OmegaApiPromise<OmegaJsonValue>>();
    expectTypeOf(client.keys.rotate("key_1")).toEqualTypeOf<OmegaApiPromise<OmegaJsonValue>>();
    expectTypeOf(client.keys.remove("key_1")).toEqualTypeOf<OmegaApiPromise<OmegaJsonValue>>();

    type CreateOptions = NonNullable<Parameters<typeof client.keys.create>[1]>;
    type RotateOptions = NonNullable<Parameters<typeof client.keys.rotate>[1]>;
    type RemoveOptions = NonNullable<Parameters<typeof client.keys.remove>[1]>;
    expectTypeOf<CreateOptions>().toEqualTypeOf<OmegaKeysMutationOptions>();
    expectTypeOf<RotateOptions>().toEqualTypeOf<OmegaKeysMutationOptions>();
    expectTypeOf<RemoveOptions>().toEqualTypeOf<OmegaKeysMutationOptions>();
    expectTypeOf<CreateOptions["headers"]>().toEqualTypeOf<Readonly<Record<string, string>> | undefined>();
    expectTypeOf<CreateOptions["signal"]>().toEqualTypeOf<AbortSignal | undefined>();
    expectTypeOf<CreateOptions["timeout"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<CreateOptions["idempotencyKey"]>().toEqualTypeOf<undefined>();
    expectTypeOf<CreateOptions["maxRetries"]>().toEqualTypeOf<undefined>();
  });

  it("locks the connector data API route descriptors", () => {
    const expected = {
      data: { method: "GET", path: "/os/connectors/:id/data" },
      listRecordWebhooks: { method: "GET", path: "/os/connectors/:id/data/webhooks" },
      createRecordWebhook: { method: "POST", path: "/os/connectors/:id/data/webhooks" },
      getRecordWebhook: { method: "GET", path: "/os/connectors/:id/data/webhooks/:subscriptionId" },
      deleteRecordWebhook: { method: "DELETE", path: "/os/connectors/:id/data/webhooks/:subscriptionId" },
      rotateRecordWebhookSecret: {
        method: "POST",
        path: "/os/connectors/:id/data/webhooks/:subscriptionId/signing-secret"
      },
      testRecordWebhook: { method: "POST", path: "/os/connectors/:id/data/webhooks/:subscriptionId/test" },
      sources: { method: "GET", path: "/os/connectors/:id/sources" },
      listSources: { method: "GET", path: "/os/connectors/:id/sources" },
      createSource: { method: "POST", path: "/os/connectors/:id/sources" },
      getSource: { method: "GET", path: "/os/connectors/:id/sources/:sourceId" },
      removeSource: { method: "DELETE", path: "/os/connectors/:id/sources/:sourceId" },
      syncs: { method: "GET", path: "/os/connectors/:id/syncs" },
      listSyncs: { method: "GET", path: "/os/connectors/:id/syncs" },
      startSync: { method: "POST", path: "/os/connectors/:id/syncs" },
      getSync: { method: "GET", path: "/os/connectors/:id/syncs/:syncId" },
      claimSync: { method: "POST", path: "/os/connectors/:id/syncs/:syncId/claim" },
      heartbeatSync: { method: "POST", path: "/os/connectors/:id/syncs/:syncId/heartbeat" },
      commitSync: { method: "POST", path: "/os/connectors/:id/syncs/:syncId/commit" },
      failSync: { method: "POST", path: "/os/connectors/:id/syncs/:syncId/fail" },
      listSyncSchedules: { method: "GET", path: "/os/connectors/:id/sync-schedules" },
      createSyncSchedule: { method: "POST", path: "/os/connectors/:id/sync-schedules" },
      getSyncSchedule: { method: "GET", path: "/os/connectors/:id/sync-schedules/:scheduleId" },
      updateSyncSchedule: { method: "PATCH", path: "/os/connectors/:id/sync-schedules/:scheduleId" },
      deleteSyncSchedule: { method: "DELETE", path: "/os/connectors/:id/sync-schedules/:scheduleId" },
      runSyncSchedule: { method: "POST", path: "/os/connectors/:id/sync-schedules/:scheduleId/run" },
      listSyncScheduleRuns: { method: "GET", path: "/os/connectors/:id/sync-schedules/:scheduleId/runs" },
      records: { method: "GET", path: "/os/connectors/:id/records" },
      listRecords: { method: "GET", path: "/os/connectors/:id/records" },
      ingestRecords: { method: "POST", path: "/os/connectors/:id/records" },
      getRecord: { method: "GET", path: "/os/connectors/:id/records/:recordId" },
      removeRecord: { method: "DELETE", path: "/os/connectors/:id/records/:recordId" },
      emitRecord: { method: "POST", path: "/os/connectors/:id/records/:recordId/emit" },
      listRecordEmissions: { method: "GET", path: "/os/connectors/:id/records/:recordId/emissions" },
      getRecordEmission: { method: "GET", path: "/os/connectors/:id/records/:recordId/emissions/:emissionId" },
      redriveRecordEmission: { method: "POST", path: "/os/connectors/:id/records/:recordId/emissions/:emissionId/redrive" },
      documents: { method: "GET", path: "/os/connectors/:id/documents" },
      listDocuments: { method: "GET", path: "/os/connectors/:id/documents" },
      getDocument: { method: "GET", path: "/os/connectors/:id/documents/:recordId" },
      search: { method: "GET", path: "/os/connectors/:id/search" },
      exportData: { method: "GET", path: "/os/connectors/:id/export" },
      queryData: { method: "POST", path: "/os/connectors/:id/query" },
      replay: { method: "POST", path: "/os/connectors/:id/replay" },
      replays: { method: "GET", path: "/os/connectors/:id/replays" },
      listReplays: { method: "GET", path: "/os/connectors/:id/replays" },
      getReplay: { method: "GET", path: "/os/connectors/:id/replays/:replayId" }
    } as const;

    for (const [verb, descriptor] of Object.entries(expected)) {
      expect(resolveOmegaClientRoute("connectors", verb)).toEqual(descriptor);
    }
  });

  it("locks typed connector-data defaults while retaining generic response overrides", () => {
    const replayRequest = { bundle: emptyConnectorExportBundle() } satisfies OmegaConnectorReplayRequest;
    const lease = { syncLease: "connector-sync-lease-credential-0001" } as const;
    const schedule = connectorDataOmniResponse().schedule satisfies OmegaConnectorSyncSchedule;
    const scheduleRun = connectorDataOmniResponse().run satisfies OmegaConnectorSyncScheduleRun;
    const scheduledSync = {
      ...connectorDataOmniResponse().sync,
      mode: "full",
      scheduleId: schedule.id
    } satisfies OmegaConnectorSync;
    const webhookScope = { accountId: "acct/1", orgId: "org/1" } satisfies OmegaConnectorRecordWebhookScopeOptions;
    const webhookCreate = {
      ...webhookScope,
      url: "https://hooks.example.test/records",
      signingSecret: "connector-record-secret"
    } satisfies OmegaConnectorRecordWebhookCreateOptions;
    const webhookRotate = {
      ...webhookScope,
      signingSecret: "rotated-connector-record-secret"
    } satisfies OmegaConnectorRecordWebhookRotateSigningSecretOptions;

    expectTypeOf(client.connectors.data("warehouse")).toEqualTypeOf<OmegaApiPromise<OmegaConnectorDataOverviewResponse>>();
    expectTypeOf(client.connectors.listRecordWebhooks("warehouse", webhookScope)).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorRecordWebhookSubscriptionsResponse>
    >();
    expectTypeOf(client.connectors.createRecordWebhook("warehouse", webhookCreate)).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorRecordWebhookSubscriptionResponse>
    >();
    expectTypeOf(client.connectors.getRecordWebhook("warehouse", "sub", webhookScope)).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorRecordWebhookSubscriptionResponse>
    >();
    expectTypeOf(client.connectors.deleteRecordWebhook("warehouse", "sub", webhookScope)).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorRecordWebhookSubscriptionResponse>
    >();
    expectTypeOf(client.connectors.rotateRecordWebhookSecret("warehouse", "sub", webhookRotate)).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorRecordWebhookSubscriptionResponse>
    >();
    expectTypeOf(client.connectors.testRecordWebhook("warehouse", "sub", webhookScope)).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorRecordWebhookTestResponse>
    >();
    expectTypeOf<OmegaConnectorRecordWebhookScopeOptions["accountId"]>().toEqualTypeOf<string>();
    expectTypeOf<"signingSecret" extends keyof OmegaConnectorRecordWebhookSubscription ? true : false>().toEqualTypeOf<false>();
    expectTypeOf(client.connectors.sources("warehouse")).toEqualTypeOf<OmegaApiPromise<OmegaConnectorSourcesResponse>>();
    expectTypeOf(client.connectors.listSources("warehouse")).toEqualTypeOf<OmegaApiPromise<OmegaConnectorSourcesResponse>>();
    expectTypeOf(
      client.connectors.createSource("warehouse", { grantId: "grant", providerAccountRef: "provider" })
    ).toEqualTypeOf<OmegaApiPromise<OmegaConnectorSourceResponse>>();
    expectTypeOf(client.connectors.getSource("warehouse", "source")).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorSourceResponse>
    >();
    expectTypeOf(client.connectors.removeSource("warehouse", "source")).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorSourceDeleteResponse>
    >();
    expectTypeOf(client.connectors.syncs("warehouse")).toEqualTypeOf<OmegaApiPromise<OmegaConnectorSyncsResponse>>();
    expectTypeOf(client.connectors.listSyncs("warehouse")).toEqualTypeOf<OmegaApiPromise<OmegaConnectorSyncsResponse>>();
    expectTypeOf(
      client.connectors.startSync("warehouse", { sourceId: "source", mode: "full", idempotencyKey: "sync-key" })
    ).toEqualTypeOf<OmegaApiPromise<OmegaConnectorSyncMutationResponse>>();
    expectTypeOf(client.connectors.getSync("warehouse", "sync")).toEqualTypeOf<OmegaApiPromise<OmegaConnectorSyncResponse>>();
    expectTypeOf(client.connectors.claimSync("warehouse", "sync", { workerId: "worker" }, lease)).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorSyncMutationResponse>
    >();
    expectTypeOf(client.connectors.heartbeatSync("warehouse", "sync", { attempt: 1 }, lease)).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorSyncResponse>
    >();
    expectTypeOf(
      client.connectors.ingestRecords(
        "warehouse",
        { syncId: "sync", attempt: 1, records: [{ externalId: "external", type: "document" }] },
        lease
      )
    ).toEqualTypeOf<OmegaApiPromise<OmegaConnectorRecordsIngestResponse>>();
    expectTypeOf(
      client.connectors.commitSync("warehouse", "sync", { attempt: 1, checkpoint: null }, lease)
    ).toEqualTypeOf<OmegaApiPromise<OmegaConnectorSyncMutationResponse>>();
    expectTypeOf(
      client.connectors.failSync("warehouse", "sync", { attempt: 1, errors: [{ message: "failed" }] }, lease)
    ).toEqualTypeOf<OmegaApiPromise<OmegaConnectorSyncMutationResponse>>();
    expectTypeOf(client.connectors.listSyncSchedules("warehouse")).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorSyncSchedulesResponse>
    >();
    expectTypeOf(
      client.connectors.createSyncSchedule("warehouse", {
        sourceId: "source",
        title: "Full sync",
        cadence: { kind: "interval", ms: 60_000 },
        mode: "full"
      })
    ).toEqualTypeOf<OmegaApiPromise<OmegaConnectorSyncScheduleResponse>>();
    expectTypeOf(client.connectors.getSyncSchedule("warehouse", "schedule")).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorSyncScheduleResponse>
    >();
    expectTypeOf(client.connectors.updateSyncSchedule("warehouse", "schedule", { enabled: false })).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorSyncScheduleResponse>
    >();
    expectTypeOf(client.connectors.deleteSyncSchedule("warehouse", "schedule")).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorSyncScheduleDeleteResponse>
    >();
    expectTypeOf(client.connectors.runSyncSchedule("warehouse", "schedule", {})).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorSyncScheduleFireResponse>
    >();
    expectTypeOf(client.connectors.listSyncScheduleRuns("warehouse", "schedule")).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorSyncScheduleRunsResponse>
    >();
    expectTypeOf(schedule.mode).toEqualTypeOf<"incremental">();
    expectTypeOf(schedule.lastRunStatus).toEqualTypeOf<"queued">();
    expectTypeOf(scheduleRun.status).toEqualTypeOf<"queued">();
    expectTypeOf(scheduleRun.hash).toEqualTypeOf<string>();
    expectTypeOf(scheduledSync.mode).toEqualTypeOf<"full">();
    expectTypeOf(scheduledSync.scheduleId).toEqualTypeOf<string>();
    expectTypeOf(client.connectors.records("warehouse")).toEqualTypeOf<OmegaApiPromise<OmegaConnectorRecordsResponse>>();
    expectTypeOf(client.connectors.listRecords("warehouse")).toEqualTypeOf<OmegaApiPromise<OmegaConnectorRecordsResponse>>();
    expectTypeOf(client.connectors.getRecord("warehouse", "record")).toEqualTypeOf<OmegaApiPromise<OmegaConnectorRecordResponse>>();
    expectTypeOf(client.connectors.removeRecord("warehouse", "record")).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorRecordDeleteResponse>
    >();
    expectTypeOf(client.connectors.documents("warehouse")).toEqualTypeOf<OmegaApiPromise<OmegaConnectorDocumentsResponse>>();
    expectTypeOf(client.connectors.listDocuments("warehouse")).toEqualTypeOf<OmegaApiPromise<OmegaConnectorDocumentsResponse>>();
    expectTypeOf(client.connectors.getDocument("warehouse", "record")).toEqualTypeOf<OmegaApiPromise<OmegaConnectorDocumentResponse>>();
    expectTypeOf(client.connectors.search("warehouse", { q: "incident" })).toEqualTypeOf<OmegaApiPromise<OmegaConnectorSearchResponse>>();
    expectTypeOf(client.connectors.exportData("warehouse")).toEqualTypeOf<OmegaApiPromise<OmegaConnectorExportResponse>>();
    expectTypeOf(client.connectors.queryData("warehouse", { fieldEquals: { status: "open" } })).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorRecordsResponse>
    >();
    expectTypeOf(client.connectors.replay("warehouse", replayRequest)).toEqualTypeOf<OmegaApiPromise<OmegaConnectorReplayResponse>>();
    expectTypeOf(client.connectors.replays("warehouse")).toEqualTypeOf<OmegaApiPromise<OmegaConnectorReplaysResponse>>();
    expectTypeOf(client.connectors.listReplays("warehouse")).toEqualTypeOf<OmegaApiPromise<OmegaConnectorReplaysResponse>>();
    expectTypeOf(client.connectors.getReplay("warehouse", "replay")).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorReplayReceiptResponse>
    >();
    expectTypeOf(client.connectors.emitRecord("warehouse", "record", { fanout: true })).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorRecordEmitResponse>
    >();
    expectTypeOf(client.connectors.listRecordEmissions("warehouse", "record")).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorRecordEmissionsResponse>
    >();
    expectTypeOf(client.connectors.listRecordEmissions("warehouse", "record", { cursor: 42 })).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorRecordEmissionsResponse>
    >();
    expectTypeOf(client.connectors.getRecordEmission("warehouse", "record", "emission")).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorRecordEmissionResponse>
    >();
    expectTypeOf(client.connectors.redriveRecordEmission("warehouse", "record", "emission")).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorRecordEmissionResponse>
    >();

    expectTypeOf(client.connectors.data<{ readonly custom: true }>("warehouse")).toEqualTypeOf<
      OmegaApiPromise<{ readonly custom: true }>
    >();
  });

  it("locks the hosted connector API-key lifecycle routes and typed defaults", () => {
    const orgScopedBinding = {
      ...connectorApiKeyFixture("stripe", "billing").binding,
      orgId: "org/1"
    } satisfies OmegaConnectorApiKeyBinding;
    const expected = {
      apiKeyStatus: { method: "GET", path: "/os/connectors/:id/api-key" },
      connectApiKey: { method: "POST", path: "/os/connectors/:id/api-key/connect" },
      rotateApiKey: { method: "POST", path: "/os/connectors/:id/api-key/rotate" },
      remountApiKey: { method: "POST", path: "/os/connectors/:id/api-key/remount" },
      disconnectApiKey: { method: "DELETE", path: "/os/connectors/:id/api-key" }
    } as const;
    for (const [verb, descriptor] of Object.entries(expected)) {
      expect(resolveOmegaClientRoute("connectors", verb)).toEqual(descriptor);
    }

    expectTypeOf(client.connectors.apiKeyStatus("stripe")).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorApiKeyStatusResponse>
    >();
    expectTypeOf(
      client.connectors.connectApiKey("stripe", { agentId: "billing", apiKey: "one-time" })
    ).toEqualTypeOf<OmegaApiPromise<OmegaConnectorApiKeyAgentMutationResponse>>();
    expectTypeOf(
      client.connectors.connectApiKey(
        "stripe",
        { agentId: "billing", apiKey: "one-time" },
        { idempotencyKey: "connect-key" }
      )
    ).toEqualTypeOf<OmegaApiPromise<OmegaConnectorApiKeyAgentMutationResponse>>();
    expectTypeOf(
      client.connectors.connectApiKey("stripe", { target: { kind: "organization" }, apiKey: "one-time" })
    ).toEqualTypeOf<OmegaApiPromise<OmegaConnectorApiKeyOrganizationMutationResponse>>();
    expectTypeOf(
      client.connectors.rotateApiKey("stripe", { agentId: "billing", apiKey: "replacement" })
    ).toEqualTypeOf<OmegaApiPromise<OmegaConnectorApiKeyAgentMutationResponse>>();
    expectTypeOf(
      client.connectors.rotateApiKey("stripe", {
        target: { kind: "agent", agentId: "billing" },
        apiKey: "replacement"
      })
    ).toEqualTypeOf<OmegaApiPromise<OmegaConnectorApiKeyAgentMutationResponse>>();
    expectTypeOf(
      client.connectors.rotateApiKey("stripe", { bindingId: "binding", apiKey: "replacement" })
    ).toEqualTypeOf<OmegaApiPromise<OmegaConnectorApiKeyMutationResponse>>();
    expectTypeOf(
      client.connectors.rotateApiKey(
        "stripe",
        { bindingId: "binding", apiKey: "replacement" },
        { idempotencyKey: "rotate-key" }
      )
    ).toEqualTypeOf<OmegaApiPromise<OmegaConnectorApiKeyMutationResponse>>();
    expectTypeOf(client.connectors.remountApiKey("stripe", { agentId: "billing" })).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorApiKeyRemountResponse>
    >();
    expectTypeOf(client.connectors.disconnectApiKey("stripe", { agentId: "billing" })).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorApiKeyAgentDisconnectResponse>
    >();
    expectTypeOf(client.connectors.disconnectApiKey("stripe", { bindingId: "binding" })).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorApiKeyDisconnectResponse>
    >();
    expectTypeOf(
      client.connectors.apiKeyStatus<{ readonly custom: true }>("stripe")
    ).toEqualTypeOf<OmegaApiPromise<{ readonly custom: true }>>();
    expectTypeOf(orgScopedBinding.orgId).toEqualTypeOf<string>();
  });

  it("locks the hosted connector OAuth lifecycle routes and typed targets", () => {
    const expected = {
      oauthStatus: { method: "GET", path: "/os/connectors/:id/oauth" },
      startOAuth: { method: "POST", path: "/os/connectors/:id/oauth/start" },
      remountOAuth: { method: "POST", path: "/os/connectors/:id/oauth/remount" },
      disconnectOAuth: { method: "DELETE", path: "/os/connectors/:id/oauth" }
    } as const;
    for (const [verb, descriptor] of Object.entries(expected)) {
      expect(resolveOmegaClientRoute("connectors", verb)).toEqual(descriptor);
    }
    expectTypeOf(client.connectors.oauthStatus("github")).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorOAuthStatusResponse>
    >();
    expectTypeOf(client.connectors.startOAuth("github", { agentId: "researcher" })).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorOAuthAgentStartResponse>
    >();
    expectTypeOf(client.connectors.startOAuth("github", { target: { kind: "organization" } })).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorOAuthOrganizationStartResponse>
    >();
    expectTypeOf(client.connectors.startOAuth("github", { bindingId: "binding" })).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorOAuthStartResponse>
    >();
    expectTypeOf(client.connectors.disconnectOAuth("github", { agentId: "researcher" })).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorOAuthAgentDisconnectResponse>
    >();
    expectTypeOf(client.connectors.disconnectOAuth("github", { bindingId: "binding" })).toEqualTypeOf<
      OmegaApiPromise<OmegaConnectorOAuthDisconnectResponse>
    >();
    expect(resolveOmegaClientRoute("connectors", "remove")).toEqual({
      method: "DELETE",
      path: "/os/connectors/:id"
    });
  });

  it("locks the operator MCP device-bus routes, typed defaults, and credential-free request surface", () => {
    expect(resolveOmegaClientRoute("mcp", "list")).toEqual({ method: "GET", path: "/os/mcp" });
    expect(resolveOmegaClientRoute("mcp", "catalog")).toEqual({ method: "GET", path: "/os/mcp/catalog" });
    expect(resolveOmegaClientRoute("mcp", "connect")).toEqual({ method: "POST", path: "/os/mcp/connect" });
    expect(resolveOmegaClientRoute("mcp", "disconnect")).toEqual({ method: "POST", path: "/os/mcp/disconnect" });

    const connect = {
      agentId: "support",
      server: { allowlistId: "reference", transport: "http", url: "https://mcp.example.test/rpc" },
      actor: "release-operator"
    } satisfies OmegaMcpConnectRequest;
    const disconnect = {
      agentId: "support",
      server: { serverId: "reference" }
    } satisfies OmegaMcpDisconnectRequest;
    expectTypeOf(client.mcp.list()).toEqualTypeOf<OmegaApiPromise<OmegaMcpListResponse>>();
    expectTypeOf(client.mcp.catalog()).toEqualTypeOf<OmegaApiPromise<OmegaMcpCatalogResponse>>();
    expectTypeOf(client.mcp.connect(connect)).toEqualTypeOf<OmegaApiPromise<OmegaMcpActionResponse>>();
    expectTypeOf(client.mcp.disconnect(disconnect)).toEqualTypeOf<OmegaApiPromise<OmegaMcpActionResponse>>();
    expectTypeOf(client.mcp.list<{ readonly custom: true }>()).toEqualTypeOf<OmegaApiPromise<{ readonly custom: true }>>();

    type SensitiveAssertionKey = Extract<
      keyof OmegaMcpServerAssertion,
      "authorization" | "authToken" | "credential" | "env" | "environment" | "headers" | "token"
    >;
    expectTypeOf<SensitiveAssertionKey>().toEqualTypeOf<never>();
  });

  it("locks the channel webhook delivery route descriptors", () => {
    expect(resolveOmegaClientRoute("channels", "list")).toEqual({
      method: "GET",
      path: "/os/channels"
    });
    expect(resolveOmegaClientRoute("channels", "emitEvent")).toEqual({
      method: "POST",
      path: "/os/channels/:channel/events/:event/emit"
    });
    expect(resolveOmegaClientRoute("channels", "exportEvents")).toEqual({
      method: "GET",
      path: "/os/channels/:channel/event-export"
    });
    expect(resolveOmegaClientRoute("channels", "reemitEvent")).toEqual({
      method: "POST",
      path: "/os/channels/:channel/events/:event/re-emit"
    });
    expect(resolveOmegaClientRoute("channels", "deliveries")).toEqual({
      method: "GET",
      path: "/os/channels/:channel/events/:event/deliveries"
    });
    expect(resolveOmegaClientRoute("channels", "listDeliveries")).toEqual({
      method: "GET",
      path: "/os/channels/:channel/events/:event/deliveries"
    });
    expect(resolveOmegaClientRoute("channels", "redriveDelivery")).toEqual({
      method: "POST",
      path: "/os/channels/:channel/events/:event/deliveries/:delivery/redrive"
    });
    expect(resolveOmegaClientRoute("channels", "getDeliverySlo")).toEqual({
      method: "GET",
      path: "/os/channels/:channel/delivery-slo"
    });
    expect(resolveOmegaClientRoute("channels", "testSubscription")).toEqual({
      method: "POST",
      path: "/os/channels/:channel/subscriptions/:id/test"
    });
    expect(resolveOmegaClientRoute("channels", "managedRunDeliveries")).toEqual({
      method: "GET",
      path: "/os/channels/managed-runs/events/:event/deliveries"
    });
    expect(resolveOmegaClientRoute("channels", "redriveManagedRunDelivery")).toEqual({
      method: "POST",
      path: "/os/channels/managed-runs/events/:event/deliveries/:delivery/redrive"
    });
    expect(resolveOmegaClientRoute("channels", "listManagedTaskEvents")).toEqual({
      method: "GET",
      path: "/os/channels/managed-task-events/events"
    });
    expect(resolveOmegaClientRoute("channels", "exportManagedTaskEvents")).toEqual({
      method: "GET",
      path: "/os/channels/managed-task-events/event-export"
    });
    expect(resolveOmegaClientRoute("channels", "reemitManagedTaskEvent")).toEqual({
      method: "POST",
      path: "/os/channels/managed-task-events/events/:event/re-emit"
    });

    const sloQuery = { window: "7d", subscriptionId: "primary" } satisfies OmegaChannelDeliverySloQuery;
    const customSloQuery = {
      window: "custom",
      from: "2026-07-08T00:00:00.000Z",
      to: "2026-07-09T02:30:00.000Z",
      subscriptionId: "primary"
    } satisfies OmegaChannelDeliverySloQuery;
    expectTypeOf(client.channels.getDeliverySlo("release-events", sloQuery)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelDeliverySloResponse>
    >();
    expectTypeOf(client.channels.getDeliverySlo("release-events", customSloQuery)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelDeliverySloResponse>
    >();
    expectTypeOf(client.channels.getDeliverySlo<{ readonly custom: true }>("release-events")).toEqualTypeOf<
      OmegaApiPromise<{ readonly custom: true }>
    >();
    type SensitiveSloResponseKey = Extract<
      keyof OmegaChannelDeliverySloResponse,
      "authorization" | "credential" | "headers" | "payload" | "secret" | "signingSecret" | "targetUrl" | "token" | "url"
    >;
    expectTypeOf<SensitiveSloResponseKey>().toEqualTypeOf<never>();
  });

  it("locks exactly nine durable channel alert and incident route descriptors with typed defaults", () => {
    const expected = {
      listAlertPolicies: { method: "GET", path: "/os/channels/:channel/alert-policies" },
      createAlertPolicy: { method: "POST", path: "/os/channels/:channel/alert-policies" },
      getAlertPolicy: { method: "GET", path: "/os/channels/:channel/alert-policies/:policy" },
      disableAlertPolicy: { method: "DELETE", path: "/os/channels/:channel/alert-policies/:policy" },
      listIncidents: { method: "GET", path: "/os/channels/:channel/incidents" },
      getIncident: { method: "GET", path: "/os/channels/:channel/incidents/:incident" },
      acknowledgeIncident: { method: "POST", path: "/os/channels/:channel/incidents/:incident/acknowledge" },
      resolveIncident: { method: "POST", path: "/os/channels/:channel/incidents/:incident/resolve" },
      listIncidentNotifications: { method: "GET", path: "/os/channels/:channel/incidents/:incident/notifications" }
    } as const;
    for (const [verb, descriptor] of Object.entries(expected)) {
      expect(resolveOmegaClientRoute("channels", verb)).toEqual(descriptor);
    }

    const fixture = channelAlertsFixture();
    const policyOptions = { headers: { "x-tenant": "tenant/1" } } satisfies OmegaChannelAlertPolicyListOptions;
    const incidentOptions = {
      status: "open",
      severity: "critical",
      policyId: fixture.policy.id
    } satisfies OmegaChannelIncidentListOptions;
    const notificationOptions = { timeout: 500 } satisfies OmegaChannelIncidentNotificationListOptions;
    const acknowledgeInput = { note: "Investigating" } satisfies OmegaChannelAcknowledgeIncidentInput;
    const resolveInput = { resolution: "fixed", note: "Retries drained" } satisfies OmegaChannelResolveIncidentInput;

    expectTypeOf(client.channels.listAlertPolicies(fixture.policy.channelId, policyOptions)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelAlertPoliciesResponse>
    >();
    expectTypeOf(client.channels.createAlertPolicy(fixture.policy.channelId, fixture.policyInput)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelAlertPolicyMutationResponse>
    >();
    expectTypeOf(client.channels.getAlertPolicy(fixture.policy.channelId, fixture.policy.id)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelAlertPolicyResponse>
    >();
    expectTypeOf(client.channels.disableAlertPolicy(fixture.policy.channelId, fixture.policy.id)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelAlertPolicyMutationResponse>
    >();
    expectTypeOf(client.channels.listIncidents(fixture.policy.channelId, incidentOptions)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelIncidentsResponse>
    >();
    expectTypeOf(client.channels.getIncident(fixture.policy.channelId, fixture.incident.id)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelIncidentResponse>
    >();
    expectTypeOf(
      client.channels.acknowledgeIncident(fixture.policy.channelId, fixture.incident.id, acknowledgeInput)
    ).toEqualTypeOf<OmegaApiPromise<OmegaChannelIncidentTransitionResponse>>();
    expectTypeOf(
      client.channels.resolveIncident(fixture.policy.channelId, fixture.incident.id, resolveInput)
    ).toEqualTypeOf<OmegaApiPromise<OmegaChannelIncidentTransitionResponse>>();
    expectTypeOf(
      client.channels.listIncidentNotifications(fixture.policy.channelId, fixture.incident.id, notificationOptions)
    ).toEqualTypeOf<OmegaApiPromise<OmegaChannelIncidentNotificationsResponse>>();
    expectTypeOf(
      client.channels.getIncident<{ readonly custom: true }>(fixture.policy.channelId, fixture.incident.id)
    ).toEqualTypeOf<OmegaApiPromise<{ readonly custom: true }>>();
    expectTypeOf<OmegaChannelIncidentNotificationDelivery>().toEqualTypeOf<OmegaChannelIncidentDeliveryRef>();
  });

  it("locks exactly eight channel schema, record, and replay route descriptors with typed defaults", () => {
    const expected = {
      listEventSchemas: { method: "GET", path: "/os/channels/:channel/schemas" },
      createEventSchema: { method: "POST", path: "/os/channels/:channel/schemas" },
      getEventSchema: { method: "GET", path: "/os/channels/:channel/schemas/:eventType/:version" },
      recordEvent: { method: "POST", path: "/os/channels/:channel/events/record" },
      recordEvents: { method: "POST", path: "/os/channels/:channel/events/batch" },
      listReplays: { method: "GET", path: "/os/channels/:channel/replays" },
      createReplay: { method: "POST", path: "/os/channels/:channel/replays" },
      getReplay: { method: "GET", path: "/os/channels/:channel/replays/:replay" }
    } as const;
    for (const [verb, descriptor] of Object.entries(expected)) {
      expect(resolveOmegaClientRoute("channels", verb)).toEqual(descriptor);
    }

    const fixture = channelCapabilitiesFixture();
    expectTypeOf(client.channels.listEventSchemas(fixture.channelId)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelEventSchemasResponse>
    >();
    expectTypeOf(client.channels.createEventSchema(fixture.channelId, fixture.schemaRequest)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelCreateEventSchemaResponse>
    >();
    expectTypeOf(client.channels.getEventSchema(fixture.channelId, fixture.eventType, 2)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelEventSchemaResponse>
    >();
    expectTypeOf(client.channels.recordEvent(fixture.channelId, fixture.recordRequest)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelRecordEventResponse>
    >();
    const batch = channelRecordEventBatchFixture();
    expectTypeOf(client.channels.recordEvents(batch.channelId, batch.request)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelRecordEventBatchResponse>
    >();
    expectTypeOf(
      client.channels.recordEvents<{ readonly custom: true }>(batch.channelId, batch.request)
    ).toEqualTypeOf<OmegaApiPromise<{ readonly custom: true }>>();
    expectTypeOf<OmegaChannelRecordEventBatchRequest["events"][number]["idempotencyKey"]>().toEqualTypeOf<string>();
    type BatchOptions = NonNullable<Parameters<typeof client.channels.recordEvents>[2]>;
    expectTypeOf<BatchOptions>().toEqualTypeOf<OmegaChannelRecordEventBatchOptions>();
    expectTypeOf(client.channels.listReplays(fixture.channelId)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelReplaysResponse>
    >();
    expectTypeOf(client.channels.createReplay(fixture.channelId, fixture.replayRequest)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelCreateReplayResponse>
    >();
    expectTypeOf(client.channels.getReplay(fixture.channelId, fixture.replayReceipt.id)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelReplayResponse>
    >();
    expectTypeOf(
      client.channels.getReplay<{ readonly custom: true }>(fixture.channelId, fixture.replayReceipt.id)
    ).toEqualTypeOf<OmegaApiPromise<{ readonly custom: true }>>();
  });

  it("locks strongly typed defaults for every generic channel operation", () => {
    const eventListOptions = {
      agentId: "support",
      limit: 100,
      cursor: "event-page-2"
    } satisfies OmegaChannelEventListQuery;
    const deliveryListOptions = { limit: 25, cursor: "delivery-page-2" } satisfies OmegaChannelDeliveryListQuery;
    const page = { limit: 25, hasMore: true, nextCursor: "delivery-page-2" } satisfies OmegaChannelPage;
    expectTypeOf(client.channels.list()).toEqualTypeOf<OmegaApiPromise<OmegaChannelsResponse>>();
    expectTypeOf(
      client.channels.submitEvent("inbox", { agentId: "support", providerEventId: "evt-1" })
    ).toEqualTypeOf<OmegaApiPromise<OmegaChannelSubmitEventResponse>>();
    expectTypeOf(client.channels.listEvents("inbox", eventListOptions)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelEventsResponse>
    >();
    expectTypeOf(client.channels.exportEvents("inbox", eventListOptions)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelEventsResponse>
    >();
    expectTypeOf(client.channels.getEvent("inbox", "evt-1")).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelEventResponse>
    >();
    expectTypeOf(client.channels.emitEvent("inbox", "evt-1", { subscriptionId: "sub-1" })).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelEmitEventResponse>
    >();
    expectTypeOf(client.channels.reemitEvent("inbox", "evt-1", { subscriptionId: "sub-1" })).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelEmitEventResponse>
    >();
    expectTypeOf(client.channels.deliveries("inbox", "evt-1", deliveryListOptions)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelDeliveriesResponse>
    >();
    expectTypeOf(client.channels.listDeliveries("inbox", "evt-1", deliveryListOptions)).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelDeliveriesResponse>
    >();
    expectTypeOf(page).toEqualTypeOf<{
      limit: number;
      hasMore: true;
      nextCursor: string;
    }>();
    expectTypeOf(client.channels.redriveDelivery("inbox", "evt-1", "delivery-1")).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelRedriveDeliveryResponse>
    >();
    expectTypeOf(client.channels.listSubscriptions("inbox")).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelSubscriptionsResponse>
    >();
    expectTypeOf(client.channels.createSubscription("inbox", {
      idempotencyKey: "subscription-type-lock",
      url: "https://hooks.example.test/inbox"
    })).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelCreateSubscriptionResponse>
    >();
    expectTypeOf(client.channels.getSubscription("inbox", "sub-1")).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelSubscriptionResponse>
    >();
    expectTypeOf(client.channels.testSubscription("inbox", "sub-1")).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelTestSubscriptionResponse>
    >();
    expectTypeOf(
      client.channels.rotateSubscriptionSecret("inbox", "sub-1", { signingSecret: "omega-signing-secret" })
    ).toEqualTypeOf<OmegaApiPromise<OmegaChannelSubscriptionMutationResponse>>();
    expectTypeOf(client.channels.deleteSubscription("inbox", "sub-1")).toEqualTypeOf<
      OmegaApiPromise<OmegaChannelSubscriptionMutationResponse>
    >();
    expectTypeOf(client.channels.getEvent<{ readonly custom: true }>("inbox", "evt-1")).toEqualTypeOf<
      OmegaApiPromise<{ readonly custom: true }>
    >();
    expectTypeOf(client.channels.list<{ readonly custom: true }>()).toEqualTypeOf<
      OmegaApiPromise<{ readonly custom: true }>
    >();
  });

  it("exposes exactly forty-three advertised resources, including workspace credentials, files, identity, runtime, coordination, and teams", () => {
    expect(RESOURCES.sort()).toEqual([
      "agents",
      "artifacts",
      "audit",
      "auth",
      "billing",
      "browser",
      "channels",
      "codeCleanups",
      "codeFleets",
      "codeIntegrations",
      "codePromotions",
      "codePublishes",
      "codeReviews",
      "codeWorktrees",
      "connectors",
      "credentials",
      "devices",
      "files",
      "guest",
      "identity",
      "keys",
      "library",
      "mcp",
      "memory",
      "memoryAdmin",
      "organizations",
      "processes",
      "projects",
      "promotions",
      "realtimeSessions",
      "repoAdmin",
      "runs",
      "runtime",
      "sandboxAdmin",
      "sandboxes",
      "schedules",
      "societies",
      "system",
      "teams",
      "usage",
      "workers",
      "workspaceAdmin",
      "workspaceGovernance"
    ]);
  });
});

describe("OmegaClient live calls (against a stub fetch)", () => {
  it("omega.runs.create POSTs /workspace/conversations with a Bearer header and correlation metadata", async () => {
    const { fn, calls } = stubFetch({
      status: 201,
      body: {
        schemaVersion: "omega-workspace/v1",
        generatedAt: "2026-07-11T00:00:00.000Z",
        conversation: {
          id: "conv_1",
          title: "hi",
          status: "done",
          mode: "agent",
          createdAt: "2026-07-11T00:00:00.000Z",
          updatedAt: "2026-07-11T00:00:01.000Z",
          costUsd: 0,
          tokens: 0,
          managedExecution: { taskId: "task_1", agentVersion: 7, deploymentVersion: 3, deploymentProcessId: "process_1" }
        },
        firstMessage: {
          id: "msg_1",
          conversationId: "conv_1",
          role: "user",
          text: "hi",
          at: "2026-07-11T00:00:00.000Z"
        }
      }
    });
    const omega = new OmegaClient({ apiKey: "secret-key", baseUrl: "https://api.omega.test", fetch: fn });
    const result = await omega.runs.create({
      agentId: "researcher",
      input: "hi",
      mode: "agent",
      metadata: { channelId: "slack alerts", providerEventId: "evt/1", externalCorrelationId: "case 42" }
    });
    expect(result.conversation.id).toBe("conv_1");
    expect(result.conversation.managedExecution).toEqual({
      taskId: "task_1",
      agentVersion: 7,
      deploymentVersion: 3,
      deploymentProcessId: "process_1"
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.omega.test/workspace/conversations");
    expect(calls[0]!.init.method).toBe("POST");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["authorization"]).toBe("Bearer secret-key");
    expect(headers["content-type"]).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      agentId: "researcher",
      input: "hi",
      mode: "agent",
      metadata: { channelId: "slack alerts", providerEventId: "evt/1", externalCorrelationId: "case 42" }
    });
  });

  it("omega.runs.list forwards pagination, agent, status, and correlation filters", async () => {
    const { fn, calls } = stubFetch({ body: { conversations: [] } });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await omega.runs.list({
      limit: 25,
      cursor: "conv/10",
      agentId: "support/bot",
      status: "done",
      agentVersion: 7,
      deploymentVersion: 3,
      channelId: "github issues",
      providerEventId: "delivery/42",
      externalCorrelationId: "case 123"
    });

    expect(calls[0]!.url).toBe(
      "https://api.omega.test/workspace/conversations?limit=25&cursor=conv%2F10&agentId=support%2Fbot&status=done&agentVersion=7&deploymentVersion=3&channelId=github%20issues&providerEventId=delivery%2F42&externalCorrelationId=case%20123"
    );
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it("omega.runs.nativeBrowserEvidence selects one owner-bound run", async () => {
    const { fn, calls } = stubFetch({ body: { schemaVersion: "omega-workspace/v1", runId: "run_1" } });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await omega.runs.nativeBrowserEvidence("conversation/1", "run_1");

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "https://api.omega.test/workspace/conversations/conversation%2F1/browser/native-evidence?runId=run_1"
    );
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it("omega.agents.createRun defaults to a typed managed run response with execution identity", async () => {
    const { fn } = stubFetch({
      status: 201,
      body: {
        schemaVersion: "omega-os-agents/v1",
        generatedAt: "2026-07-11T00:00:00.000Z",
        agent: { name: "researcher", description: "Research", source: "api", status: "deployed" },
        run: {
          id: "conv_1",
          title: "Validation",
          status: "done",
          mode: "agent",
          createdAt: "2026-07-11T00:00:00.000Z",
          updatedAt: "2026-07-11T00:00:01.000Z",
          costUsd: 0,
          tokens: 0,
          agentId: "researcher",
          managedExecution: { taskId: "task_1", agentVersion: 7, deploymentVersion: 3 }
        }
      }
    });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    const result = await omega.agents.createRun("researcher", { input: "validate" });

    expect(result.run.managedExecution).toEqual({ taskId: "task_1", agentVersion: 7, deploymentVersion: 3 });
  });

  it("omega.schedules.create POSTs /workspace/schedules and get/run hit the id routes", async () => {
    const { fn, calls } = stubFetch({ status: 201, body: { schedule: { id: "sched_1" } } });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    const created = await omega.schedules.create<{ schedule: { id: string } }>({ prompt: "weekly deck", cadence: "weekly", kind: "deck" });
    expect(created.schedule.id).toBe("sched_1");
    expect(calls[0]!.url).toBe("https://api.omega.test/workspace/schedules");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ prompt: "weekly deck", cadence: "weekly", kind: "deck" });
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toMatch(/\S+/u);
    await omega.schedules.get("sched_1");
    expect(calls[1]!.url).toBe("https://api.omega.test/workspace/schedules/sched_1");
    expect(calls[1]!.init.method).toBe("GET");
    await omega.schedules.run("sched_1");
    expect(calls[2]!.url).toBe("https://api.omega.test/workspace/schedules/sched_1/run");
    expect(calls[2]!.init.method).toBe("POST");
  });

  it("omega.projects.create POSTs /workspace/projects and get/startTask hit the id routes", async () => {
    const { fn, calls } = stubFetch({ status: 201, body: { project: { id: "proj_1" } } });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    const created = await omega.projects.create<{ project: { id: string } }>({ name: "Q3 Launch", instructions: "cite" });
    expect(created.project.id).toBe("proj_1");
    expect(calls[0]!.url).toBe("https://api.omega.test/workspace/projects");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ name: "Q3 Launch", instructions: "cite" });
    await omega.projects.get("proj_1");
    expect(calls[1]!.url).toBe("https://api.omega.test/workspace/projects/proj_1");
    expect(calls[1]!.init.method).toBe("GET");
    await omega.projects.startTask("proj_1", { input: "draft the plan" });
    expect(calls[2]!.url).toBe("https://api.omega.test/workspace/projects/proj_1/tasks");
    expect(calls[2]!.init.method).toBe("POST");
  });

  it("omega.agents.list GETs /os/agents with a Bearer header and no body", async () => {
    const { fn, calls } = stubFetch({ body: { agents: [] } });
    const omega = new OmegaClient({ apiKey: "k2", baseUrl: "https://api.omega.test", fetch: fn });
    await omega.agents.list();
    expect(calls[0]!.url).toBe("https://api.omega.test/os/agents");
    expect(calls[0]!.init.method).toBe("GET");
    expect((calls[0]!.init.headers as Record<string, string>)["authorization"]).toBe("Bearer k2");
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it("omega.agents.exportBundle GETs the sealed portability bundle and carries the evidence mode", async () => {
    const { fn, calls } = stubFetch({ body: { schemaVersion: "omega-os-agent-portability/v1", ok: true, bundle: {} } });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await omega.agents.exportBundle("support/bot");
    expect(calls[0]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/export");
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.body).toBeUndefined();

    await omega.agents.exportBundle("support/bot", { evidence: "packs" });
    expect(calls[1]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/export?evidence=packs");
  });

  it("omega.agents.importBundle POSTs to the /os/agent-imports collection without retrying a create", async () => {
    const { fn, calls } = stubFetch({ body: { schemaVersion: "omega-os-agent-portability/v1", ok: true, receipt: {} } });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await omega.agents.importBundle({ bundle: { protocol: "omega-agent-portability/v1" }, name: "support-copy" });
    expect(calls[0]!.url).toBe("https://api.omega.test/os/agent-imports");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      bundle: { protocol: "omega-agent-portability/v1" },
      name: "support-copy"
    });
  });

  it("omega.agents.create POSTs a create-only definition with mutation options", async () => {
    const { fn, calls } = stubFetch({ body: { schemaVersion: "omega-os-agents/v1" } });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await omega.agents.create({ markdown: "---\nname: support/bot\n---\nhelp users" }, { idempotencyKey: "create-key" });
    expect(calls[0]!.url).toBe("https://api.omega.test/os/agents");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ markdown: "---\nname: support/bot\n---\nhelp users" });
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("create-key");
  });

  it("omega.agents covers definition CRUD, capability restrictions, revisions, and rollback", async () => {
    const { fn, calls } = stubFetch({
      body: {
        schemaVersion: "omega-os-agents/v1",
        generatedAt: "2026-07-10T00:00:00.000Z",
        name: "support/bot",
        description: "Support",
        source: "api",
        status: "deployed",
        processStatus: "running"
      }
    });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await omega.agents.get("support/bot");
    expect(calls[0]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot");
    expect(calls[0]!.init.method).toBe("GET");

    await omega.agents.save("support/bot", { markdown: "---\nname: support/bot\n---\nhelp users" }, { idempotencyKey: "save-key" });
    expect(calls[1]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot");
    expect(calls[1]!.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ markdown: "---\nname: support/bot\n---\nhelp users" });
    expect((calls[1]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("save-key");

    await omega.agents.deploy("support/bot", { reason: "rollout" });
    expect(calls[2]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/deploy");
    expect(calls[2]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ reason: "rollout" });

    await omega.agents.pause("support/bot");
    expect(calls[3]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/pause");
    expect(calls[3]!.init.method).toBe("POST");

    await omega.agents.capabilities("support/bot");
    expect(calls[4]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/capabilities");
    expect(calls[4]!.init.method).toBe("GET");

    await omega.agents.updateCapabilities("support/bot", { capabilityRestriction: { allow: [{ surface: "tools", grants: ["web_search"] }] } });
    expect(calls[5]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/capabilities");
    expect(calls[5]!.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[5]!.init.body))).toEqual({ capabilityRestriction: { allow: [{ surface: "tools", grants: ["web_search"] }] } });

    await omega.agents.clearCapabilities("support/bot");
    expect(calls[6]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/capabilities");
    expect(calls[6]!.init.method).toBe("DELETE");

    await omega.agents.revisions("support/bot");
    expect(calls[7]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/revisions");
    expect(calls[7]!.init.method).toBe("GET");

    await omega.agents.rollback("support/bot", 3, { idempotencyKey: "rollback-key" });
    expect(calls[8]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/revisions/3/rollback");
    expect(calls[8]!.init.method).toBe("POST");
    expect((calls[8]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("rollback-key");

    await omega.agents.createRun(
      "support/bot",
      {
        input: "validate this agent",
        title: "Validation",
        metadata: { channelId: "github issues", providerEventId: "delivery/42", externalCorrelationId: "case 123" }
      },
      { idempotencyKey: "run-key" }
    );
    expect(calls[9]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/runs");
    expect(calls[9]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[9]!.init.body))).toEqual({
      input: "validate this agent",
      title: "Validation",
      metadata: { channelId: "github issues", providerEventId: "delivery/42", externalCorrelationId: "case 123" }
    });
    expect((calls[9]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("run-key");

    await omega.agents.listRuns("support/bot", {
      limit: 25,
      cursor: "conv/10",
      status: "done",
      agentVersion: 7,
      deploymentVersion: 3,
      channelId: "github issues",
      providerEventId: "delivery/42",
      externalCorrelationId: "case 123"
    });
    expect(calls[10]!.url).toBe(
      "https://api.omega.test/os/agents/support%2Fbot/runs?limit=25&cursor=conv%2F10&status=done&agentVersion=7&deploymentVersion=3&channelId=github%20issues&providerEventId=delivery%2F42&externalCorrelationId=case%20123"
    );
    expect(calls[10]!.init.method).toBe("GET");

    await omega.agents.getRun("support/bot", "conv/1");
    expect(calls[11]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/runs/conv%2F1");
    expect(calls[11]!.init.method).toBe("GET");

    await omega.agents.getRunProofPack("support/bot", "conv/1");
    expect(calls[12]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/runs/conv%2F1/proof-pack");
    expect(calls[12]!.init.method).toBe("GET");

    const stream = await omega.agents.streamRun("support/bot", "conv/1");
    expect(stream).toBeInstanceOf(Response);
    expect(calls[13]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/runs/conv%2F1/events");
    expect(calls[13]!.init.method).toBe("GET");
    expect((calls[13]!.init.headers as Record<string, string>)["accept"]).toBe("text/event-stream");

    const controller = new AbortController();
    const legacyStream = await omega.agents.streamRun("support/bot", "conv/1", controller.signal);
    expect(calls[14]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/runs/conv%2F1/events");
    expect(calls[14]!.init.signal).toBe(controller.signal);
    expectTypeOf(legacyStream).toEqualTypeOf<Response>();

    const streamOptions = { after: 0, signal: controller.signal } satisfies OmegaRunStreamOptions;
    const resumedStream = await omega.agents.streamRun("support/bot", "conv/1", streamOptions);
    expect(calls[15]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/runs/conv%2F1/events");
    expect(calls[15]!.url).not.toContain("after");
    expect((calls[15]!.init.headers as Record<string, string>)["last-event-id"]).toBe("0");
    expect(calls[15]!.init.signal).toBe(controller.signal);
    expectTypeOf(resumedStream).toEqualTypeOf<Response>();

    await omega.agents.remove("support/bot");
    expect(calls[16]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot");
    expect(calls[16]!.init.method).toBe("DELETE");
  });

  it("omega.agents.streamRun rejects invalid or obsolete cursors before fetch", () => {
    const fetch = vi.fn(async () => new Response()) as unknown as typeof globalThis.fetch;
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch });
    for (const after of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => omega.agents.streamRun("support", "conv_1", { after })).toThrow(/safe non-negative integer/u);
    }
    expect(() =>
      omega.agents.streamRun("support", "conv_1", { afterSeq: 1 } as unknown as OmegaRunStreamOptions)
    ).toThrow(/afterSeq/u);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("omega.agents reads typed deployment lineage and undeploys without a request body", async () => {
    const generatedAt = "2026-07-10T00:00:00.000Z";
    const rates = [{ providerId: "openai:gpt-5.5", inputPerMillionUsd: 2.5, outputPerMillionUsd: 10 }] as const;
    const agent = {
      name: "support/bot",
      description: "Support",
      source: "api",
      status: "deployed",
      processStatus: "running"
    } as const;
    const history: OmegaAgentDeploymentsResponse = {
      schemaVersion: "omega-os-agents/v1",
      generatedAt,
      agent,
      deployments: [
        {
          action: "deployed",
          agentId: "support/bot",
          processId: "process/1",
          version: 3,
          at: generatedAt,
          active: true,
          processStatus: "running",
          spend: { tokens: 12, costUsd: 0.01 },
          budget: { maxTokens: 100 },
          effectiveModelRouting: {
            schemaVersion: "omega-managed-model-routing/v2",
            source: "daemon_runtime",
            live: true,
            backend: "codex",
            provider: "openai",
            model: "gpt-5.5",
            providerId: "openai:gpt-5.5",
            agentId: "support/bot",
            processId: "process/1",
            deploymentVersion: 3,
            hardLimits: {
              maxRunTokens: true,
              maxRunCostUsd: true,
              maxTokens: 4096,
              maxCostUsd: 0.25,
              perTask: { maxWallMs: 30_000 },
              honorsMaxOutputTokens: true,
              hardInputEstimator: { identity: "provider-hard-input-estimator/v1:openai:gpt-5.5", providerId: "openai:gpt-5.5" },
              deadlineAbort: {
                enforced: true,
                deadlineOrigin: "task_created_at",
                abortsInFlight: true,
                terminalStatus: "failed",
                failureCode: "budget_exceeded",
                retriesAfterDeadline: false
              }
            },
            priceTable: {
              sha256: canonicalRoutingHash(rates),
              rates
            }
          }
        }
      ]
    };
    const undeployed: OmegaAgentActionResponse = {
      schemaVersion: "omega-os-agents/v1",
      generatedAt,
      ...agent,
      status: "paused",
      processStatus: "stopped"
    };
    const { fn, calls } = scriptedFetch([{ body: history }, { body: undeployed }]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    const deployments = await omega.agents.deployments("support/bot");
    expect(deployments.deployments[0]).toMatchObject({ processId: "process/1", active: true, version: 3 });
    expect(deployments.deployments[0]?.effectiveModelRouting?.priceTable.rates).toContainEqual({
      providerId: "openai:gpt-5.5", inputPerMillionUsd: 2.5, outputPerMillionUsd: 10
    });
    expect(calls[0]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/deployments");
    expect(calls[0]!.init.method).toBe("GET");

    const result = await omega.agents.undeploy("support/bot", { idempotencyKey: "undeploy-key", maxRetries: 2 });
    expect(result.status).toBe("paused");
    expect(calls[1]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/undeploy");
    expect(calls[1]!.init.method).toBe("POST");
    expect(calls[1]!.init.body).toBeUndefined();
    expect((calls[1]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("undeploy-key");
  });

  it("omega.agents rejects deployment routing evidence without a physical-provider rate", async () => {
    const rates = [{ providerId: "other", inputPerMillionUsd: 1, outputPerMillionUsd: 1 }] as const;
    const response = {
      schemaVersion: "omega-os-agents/v1",
      generatedAt: "2026-07-10T00:00:00.000Z",
      agent: { name: "support", description: "Support", source: "api", status: "deployed" },
      deployments: [{
        action: "deployed",
        agentId: "support",
        processId: "process-1",
        version: 1,
        at: "2026-07-10T00:00:00.000Z",
        active: true,
        effectiveModelRouting: {
          schemaVersion: "omega-managed-model-routing/v2",
          source: "daemon_runtime",
          live: true,
          backend: "codex",
          provider: "openai",
          model: "gpt-5.5",
          providerId: "openai:gpt-5.5",
          agentId: "support",
          processId: "process-1",
          deploymentVersion: 1,
          hardLimits: {
            maxRunTokens: true,
            maxRunCostUsd: true,
            maxTokens: 4096,
            maxCostUsd: 0.25,
            perTask: { maxWallMs: 30_000 },
            honorsMaxOutputTokens: true,
            hardInputEstimator: { identity: "provider-hard-input-estimator/v1:openai:gpt-5.5", providerId: "openai:gpt-5.5" },
            deadlineAbort: {
              enforced: true,
              deadlineOrigin: "task_created_at",
              abortsInFlight: true,
              terminalStatus: "failed",
              failureCode: "budget_exceeded",
              retriesAfterDeadline: false
            }
          },
          priceTable: {
            sha256: canonicalRoutingHash(rates),
            rates
          }
        }
      }]
    };
    const { fn } = scriptedFetch([{ body: response }]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await expect(omega.agents.deployments("support")).rejects.toThrow("lacks the physical provider");
  });

  it("omega.agents rejects duplicate, unsorted, and forged effective-routing rates", async () => {
    const openai = { providerId: "openai:gpt-5.5", inputPerMillionUsd: 2.5, outputPerMillionUsd: 10 } as const;
    const anthropic = { providerId: "anthropic:claude", inputPerMillionUsd: 3, outputPerMillionUsd: 15 } as const;
    const duplicate = [openai, openai] as const;
    const unsorted = [openai, anthropic] as const;
    const forged = [openai] as const;
    const responses = [
      managedDeploymentRoutingResponse(duplicate),
      managedDeploymentRoutingResponse(unsorted),
      managedDeploymentRoutingResponse(forged, "0".repeat(64))
    ];

    for (const response of responses) {
      const { fn } = scriptedFetch([{ body: response }]);
      const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(omega.agents.deployments("support")).rejects.toBeInstanceOf(OmegaResponseValidationError);
    }
  });

  it("omega.agents rolls back a runtime deployment with exact CAS and a required idempotency key", async () => {
    const requestedAt = "2026-07-10T00:00:00.000Z";
    const completedAt = "2026-07-10T00:00:01.000Z";
    const response: OmegaAgentDeploymentRollbackResponse = {
      schemaVersion: "omega-os-agents/v1",
      generatedAt: completedAt,
      agent: {
        name: "support/bot",
        description: "Support",
        source: "api",
        status: "deployed",
        processStatus: "running"
      },
      rollback: {
        protocol: "omega-managed-deployment-rollback/v1",
        rollbackId: "rollback_1",
        agentId: "support/bot",
        status: "completed",
        source: { version: 3, processId: "process/3" },
        target: { version: 2, processId: "process/2-rollback" },
        actor: "account:acct-1",
        reason: "restore known-good behavior",
        requestedAt,
        completedAt
      }
    };
    const { fn, calls } = scriptedFetch([{ body: response }]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    const result = await omega.agents.rollbackDeployment(
      "support/bot",
      2,
      {
        expectedDeploymentVersion: 3,
        expectedProcessId: "process/3",
        reason: "restore known-good behavior"
      },
      { idempotencyKey: "rollback-support-v2" }
    );

    expect(result.rollback).toEqual(response.rollback);
    expect(calls[0]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/deployments/2/rollback");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      expectedDeploymentVersion: 3,
      expectedProcessId: "process/3",
      reason: "restore known-good behavior"
    });
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("rollback-support-v2");
  });

  it("omega.agents lists and inspects strictly typed durable deployment rollback operations", async () => {
    const agent = {
      name: "support/bot",
      description: "Support",
      source: "api",
      status: "deployed",
      processStatus: "running"
    } as const;
    const completed = {
      protocol: "omega-managed-deployment-rollback-operation/v1",
      rollbackId: "rollback/completed",
      agentId: "support/bot",
      status: "completed",
      source: { version: 3, processId: "process/source" },
      target: { version: 2, processId: "process/target" },
      actor: "account:acct-1",
      reason: "restore known-good behavior",
      requestedAt: "2026-07-10T00:00:02.000Z",
      switchedAt: "2026-07-10T00:00:03.000Z",
      completedAt: "2026-07-10T00:00:04.000Z",
      receipt: {
        protocol: "omega-managed-deployment-rollback/v1",
        rollbackId: "rollback/completed",
        agentId: "support/bot",
        status: "completed",
        source: { processId: "process/source", version: 3 },
        target: { processId: "process/target", version: 2 },
        actor: "account:acct-1",
        reason: "restore known-good behavior",
        requestedAt: "2026-07-10T00:00:02.000Z",
        completedAt: "2026-07-10T00:00:04.000Z"
      }
    } as const;
    const failed = {
      protocol: "omega-managed-deployment-rollback-operation/v1",
      rollbackId: "rollback-failed",
      agentId: "support/bot",
      status: "failed",
      source: { version: 2, processId: "process/older-source" },
      target: { version: 1, processId: "process/failed-target" },
      actor: "account:acct-1",
      reason: "failed target start",
      requestedAt: "2026-07-10T00:00:00.000Z",
      failure: {
        code: "deployment_rollback_failed",
        message: "Target process failed to start.",
        failedAt: "2026-07-10T00:00:01.000Z"
      }
    } as const;
    const requested = {
      protocol: "omega-managed-deployment-rollback-operation/v1",
      rollbackId: "rollback-requested",
      agentId: "support/bot",
      status: "requested",
      source: { version: 2, processId: "process/requested-source" },
      target: { version: 1, processId: "process/requested-target" },
      actor: "account:acct-1",
      reason: "pending target start",
      requestedAt: "2026-07-09T23:59:59.000Z"
    } as const;
    const list: OmegaAgentDeploymentRollbacksResponse = {
      schemaVersion: "omega-os-agents/v1",
      generatedAt: "2026-07-10T00:00:05.000Z",
      agent,
      rollbacks: [completed, failed, requested]
    };
    const detail: OmegaAgentDeploymentRollbackOperationResponse = {
      schemaVersion: "omega-os-agents/v1",
      generatedAt: "2026-07-10T00:00:05.000Z",
      agent,
      rollback: completed
    };
    const { fn, calls } = scriptedFetch([{ body: list }, { body: detail }]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    const listed = await omega.agents.deploymentRollbacks("support/bot", { limit: 3 });
    expect(listed.rollbacks).toEqual([completed, failed, requested]);
    expect(calls[0]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/deployment-rollbacks?limit=3");
    expect(calls[0]!.init.method).toBe("GET");

    const inspected = await omega.agents.deploymentRollback("support/bot", "rollback/completed");
    expect(inspected.rollback).toEqual(completed);
    expect(calls[1]!.url).toBe(
      "https://api.omega.test/os/agents/support%2Fbot/deployment-rollbacks/rollback%2Fcompleted"
    );
    expect(calls[1]!.init.method).toBe("GET");
  });

  it("rejects invalid deployment rollback list limits before fetch", () => {
    const fetch = vi.fn(async () => new Response()) as unknown as typeof globalThis.fetch;
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch });
    for (const limit of [0, -1, 1.5, 1001, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => omega.agents.deploymentRollbacks("support", { limit })).toThrow(/integer from 1 to 1000/u);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["idempotencyKey", "requestHash", "targetSpecHash"])(
    "rejects leaked internal deployment rollback field %s",
    async (field) => {
      const operation = {
        protocol: "omega-managed-deployment-rollback-operation/v1",
        rollbackId: "rollback-1",
        agentId: "support",
        status: "requested",
        source: { version: 2, processId: "source" },
        target: { version: 1, processId: "target" },
        actor: "account:acct-1",
        reason: "restore",
        requestedAt: "2026-07-10T00:00:00.000Z",
        [field]: "internal-secret"
      };
      const { fn } = stubFetch({
        body: {
          schemaVersion: "omega-os-agents/v1",
          generatedAt: "2026-07-10T00:00:01.000Z",
          agent: { name: "support", description: "Support", source: "api", status: "deployed" },
          rollback: operation
        }
      });
      const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(omega.agents.deploymentRollback("support", "rollback-1")).rejects.toBeInstanceOf(
        OmegaResponseValidationError
      );
    }
  );

  it("rejects a failed deployment rollback carrying switchedAt", async () => {
    const { fn } = stubFetch({
      body: {
        schemaVersion: "omega-os-agents/v1",
        generatedAt: "2026-07-10T00:00:02.000Z",
        agent: { name: "support", description: "Support", source: "api", status: "deployed" },
        rollback: {
          protocol: "omega-managed-deployment-rollback-operation/v1",
          rollbackId: "rollback-1",
          agentId: "support",
          status: "failed",
          source: { version: 2, processId: "source" },
          target: { version: 1, processId: "target" },
          actor: "account:acct-1",
          reason: "restore",
          requestedAt: "2026-07-10T00:00:00.000Z",
          switchedAt: "2026-07-10T00:00:01.000Z",
          failure: { code: "failed", message: "failed", failedAt: "2026-07-10T00:00:02.000Z" }
        }
      }
    });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    await expect(omega.agents.deploymentRollback("support", "rollback-1")).rejects.toBeInstanceOf(
      OmegaResponseValidationError
    );
  });

  it.each([
    ["another agent", { agentName: "another-agent", agentId: "another-agent" }],
    ["another source version", { sourceVersion: 4 }],
    ["another source process", { sourceProcessId: "process/other" }],
    ["another target version", { targetVersion: 1 }],
    ["the source process as target", { targetProcessId: "process/3" }],
    ["completion before request", { completedAt: "2026-07-09T23:59:59.000Z" }]
  ])("rejects a deployment rollback receipt bound to %s", async (_label, override) => {
    const requestedAt = "2026-07-10T00:00:00.000Z";
    const response = {
      schemaVersion: "omega-os-agents/v1",
      generatedAt: "2026-07-10T00:00:01.000Z",
      agent: {
        name: override.agentName ?? "support/bot",
        description: "Support",
        source: "api",
        status: "deployed",
        processStatus: "running"
      },
      rollback: {
        protocol: "omega-managed-deployment-rollback/v1",
        rollbackId: "rollback_1",
        agentId: override.agentId ?? "support/bot",
        status: "completed",
        source: {
          version: override.sourceVersion ?? 3,
          processId: override.sourceProcessId ?? "process/3"
        },
        target: {
          version: override.targetVersion ?? 2,
          processId: override.targetProcessId ?? "process/2-rollback"
        },
        actor: "account:acct-1",
        reason: "restore known-good behavior",
        requestedAt,
        completedAt: override.completedAt ?? "2026-07-10T00:00:01.000Z"
      }
    };
    const { fn } = stubFetch({ body: response });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await expect(omega.agents.rollbackDeployment(
      "support/bot",
      2,
      { expectedDeploymentVersion: 3, expectedProcessId: "process/3", reason: "restore known-good behavior" },
      { idempotencyKey: "rollback-support-v2" }
    )).rejects.toBeInstanceOf(OmegaResponseValidationError);
  });

  it("rejects malformed managed-agent deployment success bodies", async () => {
    const malformed = [
      {
        body: {
          schemaVersion: "omega-os-agents/v1",
          generatedAt: "2026-07-10T00:00:00.000Z",
          agent: { name: "support", description: "Support", source: "api", status: "deployed" },
          deployments: [{ action: "deployed", agentId: "support", processId: "process/1", version: 0, at: "now", active: true }]
        },
        call: (client: OmegaClient) => client.agents.deployments("support")
      },
      {
        body: {
          schemaVersion: "omega-os-agents/v1",
          generatedAt: "2026-07-10T00:00:00.000Z",
          name: "support",
          description: "Support",
          source: "api",
          status: "stopping"
        },
        call: (client: OmegaClient) => client.agents.undeploy("support")
      },
      {
        body: {
          schemaVersion: "omega-os-agents/v1",
          generatedAt: "not-a-timestamp",
          name: "support",
          description: "Support",
          source: "api",
          status: "deployed",
          processStatus: "running"
        },
        call: (client: OmegaClient) => client.agents.resume("support")
      }
    ] as const;

    for (const testCase of malformed) {
      const { fn } = stubFetch({ body: testCase.body });
      const client = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(testCase.call(client)).rejects.toBeInstanceOf(OmegaResponseValidationError);
    }
  });

  it("omega.agents.resume sends a strict no-body mutation and validates the managed-agent action response", async () => {
    const generatedAt = "2026-07-10T00:00:00.000Z";
    const resumed: OmegaAgentActionResponse = {
      schemaVersion: "omega-os-agents/v1",
      generatedAt,
      name: "support/bot",
      description: "Support",
      source: "api",
      status: "deployed",
      processStatus: "running"
    };
    const { fn, calls } = stubFetch({ body: resumed });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    const result = await omega.agents.resume("support/bot", { idempotencyKey: "resume-key", maxRetries: 7 });

    expect(result).toEqual(resumed);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.omega.test/os/agents/support%2Fbot/resume");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.body).toBeUndefined();
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("resume-key");
  });

  it("omega.mcp lists encoded agent mounts, reads the catalog, and sends only allowlist assertions", async () => {
    const fixture = mcpFixture();
    const { fn, calls } = scriptedFetch([
      { body: fixture.list },
      { body: fixture.catalog },
      { body: fixture.connected },
      { body: fixture.disconnected }
    ]);
    const omega = new OmegaClient({ apiKey: "operator", baseUrl: "https://api.omega.test", fetch: fn });

    const listed = await omega.mcp.list({ agentId: "support/bot & reviewer" });
    expect(listed.mounts[0]).toMatchObject({ serverId: "reference/server", health: "healthy", toolCount: 1 });
    expect(calls[0]!.url).toBe("https://api.omega.test/os/mcp?agentId=support%2Fbot%20%26%20reviewer");
    expect(calls[0]!.init.method).toBe("GET");

    const catalog = await omega.mcp.catalog();
    expect(catalog.servers[0]).toMatchObject({ id: "reference/server", transport: "http", trusted: true });
    expect(calls[1]!.url).toBe("https://api.omega.test/os/mcp/catalog");
    expect(calls[1]!.init.method).toBe("GET");

    await omega.mcp.connect(
      {
        agentId: "support/bot",
        allowlistId: "reference/server",
        transport: "http",
        url: "https://mcp.example.test/rpc",
        actor: "release-operator"
      },
      { idempotencyKey: "mcp-connect-once", maxRetries: 9 }
    );
    expect(calls[2]!.url).toBe("https://api.omega.test/os/mcp/connect");
    expect(calls[2]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({
      agentId: "support/bot",
      allowlistId: "reference/server",
      transport: "http",
      url: "https://mcp.example.test/rpc",
      actor: "release-operator"
    });
    expect((calls[2]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("mcp-connect-once");

    await omega.mcp.disconnect({ agentId: "support/bot", server: { serverId: "reference/server" } });
    expect(calls[3]!.url).toBe("https://api.omega.test/os/mcp/disconnect");
    expect(calls[3]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[3]!.init.body))).toEqual({
      agentId: "support/bot",
      server: { serverId: "reference/server" }
    });
  });

  it("rejects malformed MCP schemas, mounts, tools, catalog entries, and error projections", async () => {
    const fixture = mcpFixture();
    const malformed: readonly {
      readonly body: unknown;
      readonly call: (client: OmegaClient) => PromiseLike<unknown>;
    }[] = [
      {
        body: { ...fixture.list, schemaVersion: "omega-os-mcp/v2" },
        call: (client) => client.mcp.list()
      },
      {
        body: { ...fixture.list, ok: true },
        call: (client) => client.mcp.list()
      },
      {
        body: { ...fixture.list, mounts: [{ ...fixture.mount, transport: "websocket" }] },
        call: (client) => client.mcp.list()
      },
      {
        body: { ...fixture.list, mounts: [{ ...fixture.mount, tools: [{ name: "" }] }] },
        call: (client) => client.mcp.list()
      },
      {
        body: { ...fixture.list, mounts: [{ ...fixture.mount, error: { message: "probe failed" } }] },
        call: (client) => client.mcp.list()
      },
      {
        body: { ...fixture.catalog, servers: [{ ...fixture.server, headers: ["Authorization"] }] },
        call: (client) => client.mcp.catalog()
      },
      {
        body: { ...fixture.connected, generatedAt: "not-a-date" },
        call: (client) => client.mcp.connect({ agentId: "support", allowlistId: "reference/server" })
      }
    ];

    for (const testCase of malformed) {
      const { fn } = stubFetch({ body: testCase.body });
      const client = new OmegaClient({ apiKey: "operator", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(testCase.call(client)).rejects.toBeInstanceOf(OmegaResponseValidationError);
    }
  });

  it("omega.connectors covers detail, tools, bind, health, build, disconnect, and hosted OAuth", async () => {
    const oauth = connectorOAuthFixture("github hosted", "researcher");
    const remount = connectorOAuthFixture("github hosted", "support/reviewer");
    const { fn, calls } = scriptedFetch([
      { body: { ok: true } },
      { body: { ok: true } },
      { body: { ok: true } },
      { body: oauth.status },
      { body: oauth.started },
      { body: remount.remounted },
      { body: { ok: true } },
      { body: { ok: true } },
      { body: { ok: true } },
      { body: { ok: true } },
      { body: { ok: true } },
      { body: oauth.disconnected }
    ]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await omega.connectors.list();
    expect(calls[0]!.url).toBe("https://api.omega.test/os/connectors");
    expect(calls[0]!.init.method).toBe("GET");

    await omega.connectors.get("github hosted");
    expect(calls[1]!.url).toBe("https://api.omega.test/os/connectors/github%20hosted");
    expect(calls[1]!.init.method).toBe("GET");

    await omega.connectors.tools("github hosted");
    expect(calls[2]!.url).toBe("https://api.omega.test/os/connectors/github%20hosted/tools");

    await omega.connectors.oauthStatus("github hosted");
    expect(calls[3]!.url).toBe("https://api.omega.test/os/connectors/github%20hosted/oauth");

    await omega.connectors.startOAuth("github hosted", { agentId: "researcher" });
    expect(calls[4]!.url).toBe("https://api.omega.test/os/connectors/github%20hosted/oauth/start");
    expect(calls[4]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[4]!.init.body))).toEqual({ agentId: "researcher" });
    expect((calls[4]!.init.headers as Record<string, string>)["idempotency-key"]).toBeTruthy();

    await omega.connectors.remountOAuth(
      "github hosted",
      { agentId: "support/reviewer" },
      { idempotencyKey: "oauth-remount-key" }
    );
    expect(calls[5]!.url).toBe("https://api.omega.test/os/connectors/github%20hosted/oauth/remount");
    expect(calls[5]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[5]!.init.body))).toEqual({ agentId: "support/reviewer" });
    expect((calls[5]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("oauth-remount-key");

    await omega.connectors.connect("github hosted", { agent: "researcher", tools: ["github.search_issues"] });
    expect(calls[6]!.url).toBe("https://api.omega.test/os/connectors/github%20hosted/connect");
    expect(JSON.parse(String(calls[6]!.init.body))).toEqual({ agent: "researcher", tools: ["github.search_issues"] });

    await omega.connectors.test("github hosted");
    expect(calls[7]!.url).toBe("https://api.omega.test/os/connectors/github%20hosted/test");

    await omega.connectors.build({ name: "Weather", description: "current weather", tools: [] });
    expect(calls[8]!.url).toBe("https://api.omega.test/os/connectors/build");

    await omega.connectors.remove("github hosted", { idempotencyKey: "legacy-remove-key" });
    expect(calls[9]!.url).toBe("https://api.omega.test/os/connectors/github%20hosted");
    expect(calls[9]!.init.method).toBe("DELETE");
    expect((calls[9]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("legacy-remove-key");

    await omega.connectors.remove(
      "github hosted",
      { agent: "support/reviewer" },
      { idempotencyKey: "selective-remove-key" }
    );
    expect(calls[10]!.url).toBe(
      "https://api.omega.test/os/connectors/github%20hosted?agent=support%2Freviewer"
    );
    expect(calls[10]!.init.method).toBe("DELETE");
    expect((calls[10]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("selective-remove-key");

    await omega.connectors.disconnectOAuth("github hosted", { agentId: "researcher" });
    expect(calls[11]!.url).toBe("https://api.omega.test/os/connectors/github%20hosted/oauth");
    expect(calls[11]!.init.method).toBe("DELETE");
    expect(JSON.parse(String(calls[11]!.init.body))).toEqual({ agentId: "researcher" });
  });

  it("omega.connectors runs the API-key lifecycle with encoded paths/query and no response echo", async () => {
    const connectorId = "stripe hosted/v2";
    const agentId = "billing/agent & one";
    const fixture = connectorApiKeyFixture(connectorId, agentId);
    const rotated = {
      ...fixture.connected,
      rotated: true,
      binding: { ...fixture.binding, generation: 3 }
    } satisfies OmegaConnectorApiKeyMutationResponse;
    const { fn, calls } = scriptedFetch([
      { body: fixture.status },
      { body: fixture.connected },
      { status: 202, body: rotated },
      { body: fixture.remounted },
      { body: fixture.disconnected }
    ]);
    const omega = new OmegaClient({ apiKey: "operator", baseUrl: "https://api.omega.test", fetch: fn });

    const status = await omega.connectors.apiKeyStatus(connectorId, { agentId });
    const connected = await omega.connectors.connectApiKey(connectorId, { agentId, apiKey: "sk_live_once" });
    const replacement = await omega.connectors.rotateApiKey(connectorId, { agentId, apiKey: "sk_live_rotate" });
    const remounted = await omega.connectors.remountApiKey(connectorId, { agentId });
    const disconnected = await omega.connectors.disconnectApiKey(connectorId, { agentId });

    expect(status.bindings[0]).toMatchObject({ agentId, generation: 2, mount: { status: "mounted" } });
    expect(connected.connected).toBe(true);
    expect(replacement.rotated).toBe(true);
    expect(remounted.remounted).toBe(true);
    expect(disconnected).toMatchObject({ disconnected: true, detached: true });
    expect(JSON.stringify([status, connected, replacement, remounted, disconnected])).not.toContain("sk_live");

    expect(calls.map(({ url, init }) => ({ url, method: init.method }))).toEqual([
      {
        url: "https://api.omega.test/os/connectors/stripe%20hosted%2Fv2/api-key?agentId=billing%2Fagent%20%26%20one",
        method: "GET"
      },
      { url: "https://api.omega.test/os/connectors/stripe%20hosted%2Fv2/api-key/connect", method: "POST" },
      { url: "https://api.omega.test/os/connectors/stripe%20hosted%2Fv2/api-key/rotate", method: "POST" },
      { url: "https://api.omega.test/os/connectors/stripe%20hosted%2Fv2/api-key/remount", method: "POST" },
      {
        url: "https://api.omega.test/os/connectors/stripe%20hosted%2Fv2/api-key?agentId=billing%2Fagent%20%26%20one",
        method: "DELETE"
      }
    ]);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ agentId, apiKey: "sk_live_once" });
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ agentId, apiKey: "sk_live_rotate" });
    expect(JSON.parse(String(calls[3]!.init.body))).toEqual({ agentId });
    expect(calls[4]!.init.body).toBeUndefined();
  });

  it("uses first-class organization targets and stable binding IDs across OAuth and API-key credentials", async () => {
    const connectorId = "github hosted/v2";
    const oauthFixture = connectorOrganizationOAuthFixture(connectorId, "org/server-derived");
    const apiKeyFixture = connectorOrganizationApiKeyFixture(connectorId, "org/server-derived");
    const { fn, calls } = scriptedFetch([
      { body: oauthFixture.status },
      { body: oauthFixture.started },
      { body: oauthFixture.started },
      { body: oauthFixture.disconnected },
      { body: apiKeyFixture.status },
      { body: apiKeyFixture.connected },
      { body: apiKeyFixture.rotated },
      { body: apiKeyFixture.disconnected }
    ]);
    const client = new OmegaClient({ apiKey: "operator", baseUrl: "https://api.omega.test", fetch: fn });

    const oauthStatus = await client.connectors.oauthStatus(connectorId);
    const oauthStarted = await client.connectors.startOAuth(connectorId, { target: { kind: "organization" } });
    const oauthReauthorized = await client.connectors.startOAuth(connectorId, {
      bindingId: oauthFixture.binding.bindingId
    });
    const oauthRemoved = await client.connectors.disconnectOAuth(connectorId, {
      bindingId: oauthFixture.binding.bindingId
    });
    const apiKeyStatus = await client.connectors.apiKeyStatus(connectorId);
    const installed = await client.connectors.connectApiKey(connectorId, {
      target: { kind: "organization" },
      apiKey: "org-key-once"
    });
    const rotated = await client.connectors.rotateApiKey(connectorId, {
      bindingId: apiKeyFixture.binding.bindingId,
      apiKey: "org-key-replacement"
    });
    const removed = await client.connectors.disconnectApiKey(connectorId, {
      bindingId: apiKeyFixture.binding.bindingId
    });

    expect(oauthStatus.bindings[0]).toMatchObject({
      target: { kind: "organization", orgId: "org/server-derived" },
      capabilities: { dataSync: true, agentTools: false },
      state: "installed"
    });
    expect(oauthStarted.target).toEqual({ kind: "organization", orgId: "org/server-derived" });
    expect(oauthReauthorized.bindingId).toBe(oauthFixture.binding.bindingId);
    expect(oauthRemoved).toMatchObject({ bindingId: oauthFixture.binding.bindingId, removed: true });
    expect(apiKeyStatus.bindings[0]).not.toHaveProperty("mount");
    expect(installed.binding).toMatchObject({
      target: { kind: "organization", orgId: "org/server-derived" },
      capabilities: { dataSync: true, agentTools: false },
      state: "installed"
    });
    expect(rotated.binding.bindingId).toBe(apiKeyFixture.binding.bindingId);
    expect(removed).toMatchObject({ bindingId: apiKeyFixture.binding.bindingId, disconnected: true });
    expect(JSON.stringify([oauthStatus, installed, rotated])).not.toContain("org-key");

    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ target: { kind: "organization" } });
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ bindingId: oauthFixture.binding.bindingId });
    expect(JSON.parse(String(calls[3]!.init.body))).toEqual({ bindingId: oauthFixture.binding.bindingId });
    expect(JSON.parse(String(calls[5]!.init.body))).toEqual({
      target: { kind: "organization" },
      apiKey: "org-key-once"
    });
    expect(JSON.parse(String(calls[6]!.init.body))).toEqual({
      bindingId: apiKeyFixture.binding.bindingId,
      apiKey: "org-key-replacement"
    });
    expect(calls[7]!.url).toBe(
      `https://api.omega.test/os/connectors/github%20hosted%2Fv2/api-key?bindingId=${apiKeyFixture.binding.bindingId}`
    );
    for (const call of calls) expect(call.url).not.toContain("org%2Fserver-derived");
  });

  it("rejects caller-supplied organization authority before issuing a credential request", () => {
    const { fn } = stubFetch();
    const client = new OmegaClient({ apiKey: "operator", baseUrl: "https://api.omega.test", fetch: fn });
    const target = { kind: "organization", orgId: "caller-controlled" } as const;

    expect(() => client.connectors.startOAuth("github", { target } as never)).toThrow(
      "target.orgId is not part of the public contract"
    );
    expect(() => client.connectors.connectApiKey("stripe", { target, apiKey: "secret" } as never)).toThrow(
      "target.orgId is not part of the public contract"
    );
    expect(fn).not.toHaveBeenCalled();
  });

  it("accepts and validates optional organization scope on connector API-key bindings", async () => {
    const fixture = connectorApiKeyFixture("stripe", "billing");
    const body = {
      ...fixture.status,
      bindings: [{ ...fixture.binding, orgId: "org/1" }]
    } satisfies OmegaConnectorApiKeyStatusResponse;
    const { fn } = stubFetch({ body });
    const client = new OmegaClient({ apiKey: "operator", baseUrl: "https://api.omega.test", fetch: fn });

    await expect(client.connectors.apiKeyStatus("stripe")).resolves.toMatchObject({
      bindings: [{ accountId: "acct/1", orgId: "org/1" }]
    });

    const malformed = stubFetch({
      body: { ...fixture.status, bindings: [{ ...fixture.binding, orgId: "" }] }
    });
    const malformedClient = new OmegaClient({
      apiKey: "operator",
      baseUrl: "https://api.omega.test",
      fetch: malformed.fn
    });
    await expect(malformedClient.connectors.apiKeyStatus("stripe")).rejects.toBeInstanceOf(
      OmegaResponseValidationError
    );
  });

  it("rejects malformed API-key envelopes, bindings, and inconsistent mount states", async () => {
    const fixture = connectorApiKeyFixture("stripe", "billing");
    const malformed: readonly {
      body: unknown;
      call: (client: OmegaClient) => PromiseLike<unknown>;
    }[] = [
      {
        body: { ...fixture.status, auth: "oauth" },
        call: (client) => client.connectors.apiKeyStatus("stripe", { agentId: "billing" })
      },
      {
        body: {
          ...fixture.status,
          bindings: [{ ...fixture.binding, generation: 0 }]
        },
        call: (client) => client.connectors.apiKeyStatus("stripe")
      },
      {
        body: {
          ...fixture.connected,
          binding: { ...fixture.binding, mount: { ...fixture.binding.mount, status: "ready" } }
        },
        call: (client) => client.connectors.connectApiKey("stripe", { agentId: "billing", apiKey: "once" })
      },
      {
        body: { ...fixture.connected, connected: false },
        call: (client) => client.connectors.rotateApiKey("stripe", { agentId: "billing", apiKey: "rotate" })
      },
      {
        body: { ...fixture.remounted, remounted: false },
        call: (client) => client.connectors.remountApiKey("stripe", { agentId: "billing" })
      },
      {
        body: { ...fixture.disconnected, detached: "yes" },
        call: (client) => client.connectors.disconnectApiKey("stripe", { agentId: "billing" })
      }
    ];

    for (const testCase of malformed) {
      const { fn } = stubFetch({ body: testCase.body });
      const client = new OmegaClient({ apiKey: "operator", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(testCase.call(client)).rejects.toBeInstanceOf(OmegaResponseValidationError);
    }
  });

  it("rejects contradictory credential targets, capabilities, states, duplicate IDs, and foreign echoes", async () => {
    const organizationApiKey = connectorOrganizationApiKeyFixture("stripe", "org/1");
    const organizationOAuth = connectorOrganizationOAuthFixture("github", "org/1");
    const malformed: readonly {
      body: unknown;
      call: (client: OmegaClient) => PromiseLike<unknown>;
    }[] = [
      {
        body: {
          ...organizationApiKey.status,
          bindings: [{ ...organizationApiKey.binding, capabilities: { dataSync: true, agentTools: true } }]
        },
        call: (client) => client.connectors.apiKeyStatus("stripe")
      },
      {
        body: {
          ...organizationApiKey.status,
          bindings: [{ ...organizationApiKey.binding, state: "mounted" }]
        },
        call: (client) => client.connectors.apiKeyStatus("stripe")
      },
      {
        body: {
          ...organizationApiKey.status,
          bindings: [{ ...organizationApiKey.binding, mount: { status: "mounted" } }]
        },
        call: (client) => client.connectors.apiKeyStatus("stripe")
      },
      {
        body: {
          ...organizationApiKey.status,
          bindings: [organizationApiKey.binding, organizationApiKey.binding]
        },
        call: (client) => client.connectors.apiKeyStatus("stripe")
      },
      {
        body: {
          ...organizationApiKey.rotated,
          binding: { ...organizationApiKey.rotated.binding, bindingId: "foreign-binding" }
        },
        call: (client) => client.connectors.rotateApiKey(
          "stripe",
          { bindingId: organizationApiKey.binding.bindingId, apiKey: "replacement" }
        )
      },
      {
        body: { ...organizationOAuth.started, bindingId: "foreign-binding" },
        call: (client) => client.connectors.startOAuth("github", { bindingId: organizationOAuth.binding.bindingId })
      },
      {
        body: {
          ...organizationOAuth.status,
          bindings: [{ ...organizationOAuth.binding, mount: { status: "failed" } }]
        },
        call: (client) => client.connectors.oauthStatus("github")
      },
      {
        body: { ...organizationOAuth.status, connectorId: "foreign/path" },
        call: (client) => client.connectors.oauthStatus("github")
      },
      {
        body: { ...organizationOAuth.status, accessToken: "projected-token" },
        call: (client) => client.connectors.oauthStatus("github")
      },
      {
        body: {
          ...organizationOAuth.status,
          bindings: [{ ...organizationOAuth.binding, target: { kind: "organization", orgId: "foreign-org" } }]
        },
        call: (client) => client.connectors.oauthStatus("github")
      }
    ];

    for (const testCase of malformed) {
      const { fn } = stubFetch({ body: testCase.body });
      const client = new OmegaClient({ apiKey: "operator", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(testCase.call(client)).rejects.toBeInstanceOf(OmegaResponseValidationError);
    }
  });

  it("rejects and redacts any API-key success or error response that reflects the submitted secret", async () => {
    const secret = "sk_live_must_never_echo";
    const fixture = connectorApiKeyFixture("stripe", "billing");
    const echoedSuccess = stubFetch({ body: { ...fixture.connected, apiKey: secret } });
    const successClient = new OmegaClient({
      apiKey: "operator",
      baseUrl: "https://api.omega.test",
      fetch: echoedSuccess.fn
    });

    let successError: unknown;
    try {
      await successClient.connectors.connectApiKey("stripe", { agentId: "billing", apiKey: secret });
    } catch (error) {
      successError = error;
    }
    expect(successError).toBeInstanceOf(OmegaResponseValidationError);
    expect(JSON.stringify(successError)).not.toContain(secret);
    expect((successError as OmegaResponseValidationError).body).toMatchObject({ apiKey: "[REDACTED]" });

    const echoedFailure = stubFetch({
      status: 422,
      body: { schemaVersion: "omega-os-connector-api-key/v1", ok: false, code: "credential_rejected", message: `rejected ${secret}` }
    });
    const failureClient = new OmegaClient({
      apiKey: "operator",
      baseUrl: "https://api.omega.test",
      fetch: echoedFailure.fn
    });
    let apiError: unknown;
    try {
      await failureClient.connectors.rotateApiKey("stripe", { agentId: "billing", apiKey: secret });
    } catch (error) {
      apiError = error;
    }
    expect(apiError).toBeInstanceOf(OmegaApiError);
    expect(JSON.stringify(apiError)).not.toContain(secret);
    expect((apiError as OmegaApiError).message).toContain("[REDACTED]");
  });

  it("omega.connectors covers the connector-owned data, sync, retrieval, and replay request paths", async () => {
    const { fn, calls } = stubFetch({ body: connectorDataOmniResponse() });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    const connectorId = "warehouse/main";

    const data = await omega.connectors.data<{ ok: boolean }>(connectorId, {
      accountId: "acct/1",
      orgId: "org one"
    });
    expect(data.ok).toBe(true);
    await omega.connectors.sources(connectorId, { accountId: "acct/1" });
    await omega.connectors.listSources(connectorId);
    await omega.connectors.createSource(
      connectorId,
      { accountId: "acct/1", grantId: "grant/1", providerAccountRef: "provider/1" },
      { idempotencyKey: "source-create-key" }
    );
    await omega.connectors.getSource(connectorId, "source/1", { accountId: "acct/1" });
    await omega.connectors.removeSource(connectorId, "source/1", { accountId: "acct/1" }, { idempotencyKey: "source-remove-key" });

    await omega.connectors.syncs(connectorId, { orgId: "org one" });
    await omega.connectors.listSyncs(connectorId);
    await omega.connectors.startSync(
      connectorId,
      { accountId: "acct/1", sourceId: "source/1", mode: "full", idempotencyKey: "sync-start-key" },
      { idempotencyKey: "sync-start-key" }
    );
    await omega.connectors.getSync(connectorId, "sync/1", { accountId: "acct/1" });
    await omega.connectors.commitSync(
      connectorId,
      "sync/1",
      { accountId: "acct/1", attempt: 1, checkpoint: "cursor/1", idempotencyKey: "sync-commit-key" },
      { syncLease: "connector-sync-lease-credential-0001", idempotencyKey: "sync-commit-key" }
    );
    await omega.connectors.failSync(
      connectorId,
      "sync/2",
      { accountId: "acct/1", attempt: 1, idempotencyKey: "sync-fail-key", errors: [{ message: "provider timeout", code: "timeout" }] },
      { syncLease: "connector-sync-lease-credential-0002", idempotencyKey: "sync-fail-key" }
    );

    await omega.connectors.records(connectorId, { accountId: "acct/1", type: "ticket", limit: 20 });
    await omega.connectors.listRecords(connectorId);
    await omega.connectors.ingestRecords(
      connectorId,
      { accountId: "acct/1", syncId: "sync/1", attempt: 1, idempotencyKey: "records-ingest-key", records: [{ externalId: "case/1", type: "ticket" }] },
      { syncLease: "connector-sync-lease-credential-0001", idempotencyKey: "records-ingest-key" }
    );
    await omega.connectors.getRecord(connectorId, "record/1", { accountId: "acct/1" });
    await omega.connectors.removeRecord(connectorId, "record/1", { accountId: "acct/1" }, { idempotencyKey: "record-remove-key" });

    await omega.connectors.documents(connectorId, { accountId: "acct/1", sourceId: "source/1" });
    await omega.connectors.listDocuments(connectorId);
    await omega.connectors.getDocument(connectorId, "record/1", { accountId: "acct/1" });
    await omega.connectors.search(connectorId, { accountId: "acct/1", q: "open incidents", limit: 5 });
    await omega.connectors.exportData(connectorId, { accountId: "acct/1", from: "2026-07-01T00:00:00Z" });
    await omega.connectors.queryData(
      connectorId,
      { accountId: "acct/1", q: "open incidents", limit: 5 },
      { idempotencyKey: "query-key" }
    );
    await omega.connectors.replay(
      connectorId,
      {
        accountId: "acct/1",
        idempotencyKey: "replay-key",
        bundle: { schemaVersion: "omega-os-connector-data/v1", kind: "connector-data-export", scope: { connectorId, accountId: "acct/1" }, sources: [], records: [], checksum: "a".repeat(64) }
      },
      { idempotencyKey: "replay-key" }
    );
    await omega.connectors.replays(connectorId, { accountId: "acct/1" });
    await omega.connectors.listReplays(connectorId);
    await omega.connectors.getReplay(connectorId, "replay/1", { accountId: "acct/1" });

    expect(calls.map(({ url, init }) => ({ url, method: init.method }))).toEqual([
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/data?accountId=acct%2F1&orgId=org%20one", method: "GET" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/sources?accountId=acct%2F1", method: "GET" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/sources", method: "GET" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/sources", method: "POST" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/sources/source%2F1?accountId=acct%2F1", method: "GET" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/sources/source%2F1?accountId=acct%2F1", method: "DELETE" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/syncs?orgId=org%20one", method: "GET" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/syncs", method: "GET" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/syncs", method: "POST" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/syncs/sync%2F1?accountId=acct%2F1", method: "GET" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/syncs/sync%2F1/commit", method: "POST" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/syncs/sync%2F2/fail", method: "POST" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/records?accountId=acct%2F1&type=ticket&limit=20", method: "GET" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/records", method: "GET" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/records", method: "POST" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/records/record%2F1?accountId=acct%2F1", method: "GET" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/records/record%2F1?accountId=acct%2F1", method: "DELETE" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/documents?accountId=acct%2F1&sourceId=source%2F1", method: "GET" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/documents", method: "GET" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/documents/record%2F1?accountId=acct%2F1", method: "GET" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/search?accountId=acct%2F1&q=open%20incidents&limit=5", method: "GET" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/export?accountId=acct%2F1&from=2026-07-01T00%3A00%3A00Z", method: "GET" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/query", method: "POST" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/replay", method: "POST" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/replays?accountId=acct%2F1", method: "GET" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/replays", method: "GET" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/replays/replay%2F1?accountId=acct%2F1", method: "GET" }
    ]);

    expect(JSON.parse(String(calls[3]!.init.body))).toEqual({ accountId: "acct/1", grantId: "grant/1", providerAccountRef: "provider/1" });
    expect(JSON.parse(String(calls[8]!.init.body))).toEqual({
      accountId: "acct/1",
      sourceId: "source/1",
      mode: "full",
      idempotencyKey: "sync-start-key"
    });
    expect(JSON.parse(String(calls[10]!.init.body))).toEqual({
      accountId: "acct/1",
      attempt: 1,
      checkpoint: "cursor/1",
      idempotencyKey: "sync-commit-key"
    });
    expect(JSON.parse(String(calls[11]!.init.body))).toEqual({
      accountId: "acct/1",
      attempt: 1,
      idempotencyKey: "sync-fail-key",
      errors: [{ message: "provider timeout", code: "timeout" }]
    });
    expect(JSON.parse(String(calls[14]!.init.body))).toEqual({
      accountId: "acct/1",
      syncId: "sync/1",
      attempt: 1,
      idempotencyKey: "records-ingest-key",
      records: [{ externalId: "case/1", type: "ticket" }]
    });
    expect(calls[20]!.init.body).toBeUndefined();
    expect(JSON.parse(String(calls[22]!.init.body))).toEqual({ accountId: "acct/1", q: "open incidents", limit: 5 });
    expect(JSON.parse(String(calls[23]!.init.body))).toEqual({
      accountId: "acct/1",
      idempotencyKey: "replay-key",
      bundle: {
        schemaVersion: "omega-os-connector-data/v1",
        kind: "connector-data-export",
        scope: { connectorId, accountId: "acct/1" },
        sources: [],
        records: [],
        checksum: "a".repeat(64)
      }
    });

    const idempotencyKeys = new Map([
      [3, "source-create-key"],
      [5, "source-remove-key"],
      [8, "sync-start-key"],
      [10, "sync-commit-key"],
      [11, "sync-fail-key"],
      [14, "records-ingest-key"],
      [16, "record-remove-key"],
      [22, "query-key"],
      [23, "replay-key"]
    ]);
    for (const [index, key] of idempotencyKeys) {
      expect((calls[index]!.init.headers as Record<string, string>)["idempotency-key"]).toBe(key);
    }
  });

  it("omega.connectors manages trusted record webhooks with exact encoded scope, org headers, and write-only secrets", async () => {
    const fixture = connectorRecordWebhookFixture();
    const unscopedFixture = connectorRecordWebhookFixture(null);
    const disabled = {
      ...fixture.item,
      subscription: { ...fixture.subscription, status: "disabled", updatedAt: "2026-07-10T00:01:00.000Z" }
    } as const;
    const { fn, calls } = scriptedFetch([
      { body: fixture.subscriptions },
      { status: 201, body: { ...fixture.item, duplicate: false } },
      { body: fixture.item },
      { body: disabled },
      { body: fixture.item },
      { status: 201, body: fixture.test },
      { body: unscopedFixture.subscriptions }
    ]);
    const omega = new OmegaClient({
      apiKey: "k",
      baseUrl: "https://api.omega.test",
      fetch: fn,
      headers: { "X-Omega-Org": "stale-client-org" }
    });
    const connectorId = "github/remote";
    const subscriptionId = "sub/1";
    const scope = { accountId: "acct/1", orgId: "org/1" } as const;

    const listed = await omega.connectors
      .listRecordWebhooks(connectorId, {
        ...scope,
        headers: { "X-Omega-Org": "forged-request-org", "X-Request-Source": "sdk-list" }
      })
      .withResponse();
    await omega.connectors.createRecordWebhook(connectorId, {
      ...scope,
      url: "https://hooks.example.test/records",
      description: "Connector record receiver",
      signingSecret: "connector-record-signing-secret-1234", // gitleaks:allow - synthetic webhook fixture
      retryPolicy: { maxAttempts: 3, initialDelayMs: 500, maxDelayMs: 5000 },
      idempotencyKey: "record-webhook-create-1",
      headers: { "X-Request-Source": "sdk-create" }
    });
    await omega.connectors.getRecordWebhook(connectorId, subscriptionId, scope);
    await omega.connectors.deleteRecordWebhook(connectorId, subscriptionId, scope);
    await omega.connectors.rotateRecordWebhookSecret(connectorId, subscriptionId, {
      ...scope,
      signingSecret: "rotated-record-signing-secret-5678" // gitleaks:allow - synthetic webhook fixture
    });
    await omega.connectors.testRecordWebhook(connectorId, subscriptionId, scope);
    await omega.connectors.listRecordWebhooks(connectorId, { accountId: "acct/1" });

    expect(listed.data).toEqual(fixture.subscriptions);
    expect(listed.receipt).toEqual(fixture.receipt);
    expect(calls.map(({ url, init }) => ({ url, method: init.method }))).toEqual([
      {
        url: "https://api.omega.test/os/connectors/github%2Fremote/data/webhooks?accountId=acct%2F1&orgId=org%2F1",
        method: "GET"
      },
      { url: "https://api.omega.test/os/connectors/github%2Fremote/data/webhooks", method: "POST" },
      {
        url: "https://api.omega.test/os/connectors/github%2Fremote/data/webhooks/sub%2F1?accountId=acct%2F1&orgId=org%2F1",
        method: "GET"
      },
      { url: "https://api.omega.test/os/connectors/github%2Fremote/data/webhooks/sub%2F1", method: "DELETE" },
      {
        url: "https://api.omega.test/os/connectors/github%2Fremote/data/webhooks/sub%2F1/signing-secret",
        method: "POST"
      },
      { url: "https://api.omega.test/os/connectors/github%2Fremote/data/webhooks/sub%2F1/test", method: "POST" },
      {
        url: "https://api.omega.test/os/connectors/github%2Fremote/data/webhooks?accountId=acct%2F1",
        method: "GET"
      }
    ]);
    expect(calls[0]!.init.body).toBeUndefined();
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({
      accountId: "acct/1",
      orgId: "org/1",
      url: "https://hooks.example.test/records",
      description: "Connector record receiver",
      signingSecret: "connector-record-signing-secret-1234", // gitleaks:allow - synthetic webhook fixture
      retryPolicy: { maxAttempts: 3, initialDelayMs: 500, maxDelayMs: 5000 },
      idempotencyKey: "record-webhook-create-1"
    });
    expect((calls[1]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("record-webhook-create-1");
    expect(calls[2]!.init.body).toBeUndefined();
    expect(JSON.parse(String(calls[3]!.init.body))).toEqual(scope);
    expect(JSON.parse(String(calls[4]!.init.body))).toEqual({
      ...scope,
      signingSecret: "rotated-record-signing-secret-5678" // gitleaks:allow - synthetic webhook fixture
    });
    expect(JSON.parse(String(calls[5]!.init.body))).toEqual(scope);
    for (const { init } of calls.slice(0, 6)) {
      expect((init.headers as Record<string, string>)["x-omega-org"]).toBe("org/1");
    }
    expect((calls[0]!.init.headers as Record<string, string>)["x-request-source"]).toBe("sdk-list");
    expect((calls[1]!.init.headers as Record<string, string>)["x-request-source"]).toBe("sdk-create");
    expect((calls[6]!.init.headers as Record<string, string>)["x-omega-org"]).toBeUndefined();
  });

  it("rejects secret-bearing, duplicate, malformed-audit, and cross-linked record webhook responses", async () => {
    const fixture = connectorRecordWebhookFixture();
    const scope = { accountId: "acct/1", orgId: "org/1" } as const;
    const cases: readonly {
      readonly name: string;
      readonly body: unknown;
      readonly call: (client: OmegaClient) => PromiseLike<unknown>;
    }[] = [
      {
        name: "duplicate subscription ids",
        body: { ...fixture.subscriptions, subscriptions: [fixture.subscription, fixture.subscription] },
        call: (client) => client.connectors.listRecordWebhooks("github/remote", scope)
      },
      {
        name: "cross-scope subscription",
        body: {
          ...fixture.item,
          subscription: { ...fixture.subscription, scope: { kind: "tenant", accountId: "acct/other", orgId: "org/1" } }
        },
        call: (client) => client.connectors.getRecordWebhook("github/remote", "sub/1", scope)
      },
      {
        name: "item id crosses request path",
        body: { ...fixture.item, subscription: { ...fixture.subscription, id: "sub/other" } },
        call: (client) => client.connectors.deleteRecordWebhook("github/remote", "sub/1", scope)
      },
      {
        name: "response projects signing secret",
        body: { ...fixture.item, subscription: { ...fixture.subscription, signingSecret: "server-secret" } },
        call: (client) => client.connectors.rotateRecordWebhookSecret("github/remote", "sub/1", {
          ...scope,
          signingSecret: "submitted-rotation-secret"
        })
      },
      {
        name: "test event crosses scope",
        body: {
          ...fixture.test,
          event: { ...fixture.test.event, scope: { kind: "tenant", accountId: "acct/other", orgId: "org/1" } }
        },
        call: (client) => client.connectors.testRecordWebhook("github/remote", "sub/1", scope)
      },
      {
        name: "audit receipt has a non-public field",
        body: { ...fixture.subscriptions, receipt: { ...fixture.receipt, internalLedgerOffset: 17 } },
        call: (client) => client.connectors.listRecordWebhooks("github/remote", scope)
      },
      {
        name: "audit receipt omits its durable timestamp",
        body: {
          ...fixture.subscriptions,
          receipt: {
            auditEntryId: fixture.receipt.auditEntryId,
            hash: fixture.receipt.hash,
            previousHash: fixture.receipt.previousHash
          }
        },
        call: (client) => client.connectors.listRecordWebhooks("github/remote", scope)
      }
    ];

    for (const testCase of cases) {
      const { fn } = stubFetch({ body: testCase.body });
      const client = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(testCase.call(client), testCase.name).rejects.toBeInstanceOf(OmegaResponseValidationError);
    }
  });

  it("rejects and redacts a record webhook response that echoes the submitted signing secret", async () => {
    const fixture = connectorRecordWebhookFixture();
    const signingSecret = "connector-record-signing-secret-never-echo";
    const { fn } = stubFetch({
      status: 201,
      body: {
        ...fixture.item,
        subscription: { ...fixture.subscription, description: `reflected ${signingSecret}` }
      }
    });
    const client = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    let caught: unknown;
    try {
      await client.connectors.createRecordWebhook("github/remote", {
        accountId: "acct/1",
        orgId: "org/1",
        url: "https://hooks.example.test/records",
        signingSecret
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OmegaResponseValidationError);
    expect(JSON.stringify(caught)).not.toContain(signingSecret);
    expect((caught as OmegaResponseValidationError).body).toMatchObject({
      subscription: { description: "reflected [REDACTED]" }
    });
  });

  it("omega.connectors covers sync schedule CRUD, manual runs, tenancy, and idempotency", async () => {
    const { fn, calls } = stubFetch({ body: connectorDataOmniResponse() });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    const connectorId = "warehouse/main";
    const scheduleId = "schedule/1";

    const listed = await omega.connectors.listSyncSchedules(connectorId, {
      accountId: "acct/1",
      orgId: "org one",
      limit: 10
    });
    const created = await omega.connectors.createSyncSchedule(
      connectorId,
      {
        sourceId: "source/1",
        title: "Full warehouse refresh",
        cadence: { kind: "cron", expr: "0 2 * * *", tz: "America/Los_Angeles" },
        mode: "full",
        enabled: true
      },
      { accountId: "acct/1", orgId: "org one" },
      { idempotencyKey: "schedule-create-header" }
    );
    await omega.connectors.getSyncSchedule(connectorId, scheduleId, { orgId: "org one" });
    await omega.connectors.updateSyncSchedule(
      connectorId,
      scheduleId,
      { title: "Nightly refresh", enabled: false },
      { accountId: "acct/1" },
      { idempotencyKey: "schedule-update-key" }
    );
    await omega.connectors.deleteSyncSchedule(
      connectorId,
      scheduleId,
      { accountId: "acct/1" },
      { idempotencyKey: "schedule-delete-key", maxRetries: 7 }
    );
    const fired = await omega.connectors.runSyncSchedule(
      connectorId,
      scheduleId,
      { idempotencyKey: "schedule-run-body" },
      { orgId: "org one" },
      { idempotencyKey: "schedule-run-header" }
    );
    const runs = await omega.connectors.listSyncScheduleRuns(connectorId, scheduleId, {
      accountId: "acct/1",
      limit: 25,
      cursor: "run-cursor"
    });

    expect(listed.schedules).toHaveLength(1);
    expect(created.schedule.title).toBe("Hourly warehouse sync");
    expect(fired).toMatchObject({ duplicate: false, run: { manual: true, status: "queued" } });
    expect(runs.runs[0]?.hash).toMatch(/^sha256-[a-f0-9]{64}$/u);
    expect(calls.map(({ url, init }) => ({ url, method: init.method }))).toEqual([
      {
        url: "https://api.omega.test/os/connectors/warehouse%2Fmain/sync-schedules?accountId=acct%2F1&orgId=org%20one&limit=10",
        method: "GET"
      },
      {
        url: "https://api.omega.test/os/connectors/warehouse%2Fmain/sync-schedules?accountId=acct%2F1&orgId=org%20one",
        method: "POST"
      },
      {
        url: "https://api.omega.test/os/connectors/warehouse%2Fmain/sync-schedules/schedule%2F1?orgId=org%20one",
        method: "GET"
      },
      {
        url: "https://api.omega.test/os/connectors/warehouse%2Fmain/sync-schedules/schedule%2F1?accountId=acct%2F1",
        method: "PATCH"
      },
      {
        url: "https://api.omega.test/os/connectors/warehouse%2Fmain/sync-schedules/schedule%2F1?accountId=acct%2F1",
        method: "DELETE"
      },
      {
        url: "https://api.omega.test/os/connectors/warehouse%2Fmain/sync-schedules/schedule%2F1/run?orgId=org%20one",
        method: "POST"
      },
      {
        url: "https://api.omega.test/os/connectors/warehouse%2Fmain/sync-schedules/schedule%2F1/runs?accountId=acct%2F1&limit=25&cursor=run-cursor",
        method: "GET"
      }
    ]);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({
      sourceId: "source/1",
      title: "Full warehouse refresh",
      cadence: { kind: "cron", expr: "0 2 * * *", tz: "America/Los_Angeles" },
      mode: "full",
      enabled: true
    });
    expect(JSON.parse(String(calls[3]!.init.body))).toEqual({
      title: "Nightly refresh",
      enabled: false
    });
    expect(JSON.parse(String(calls[5]!.init.body))).toEqual({ idempotencyKey: "schedule-run-body" });
    expect(calls.map(({ init }) => (init.headers as Record<string, string>)["idempotency-key"])).toEqual([
      undefined,
      "schedule-create-header",
      undefined,
      "schedule-update-key",
      "schedule-delete-key",
      "schedule-run-header",
      undefined
    ]);
  });

  it("accepts a duplicate manual sync schedule occurrence with the original receipt hash", async () => {
    const response = connectorDataOmniResponse();
    const { fn } = stubFetch({ body: { ...response, duplicate: true } });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await expect(
      omega.connectors.runSyncSchedule("warehouse/main", "schedule/1", {
        idempotencyKey: "schedule-run-key"
      })
    ).resolves.toMatchObject({
      duplicate: true,
      run: { manual: true, idempotencyKey: "schedule-run-key", hash: response.run.hash }
    });
  });

  it("promotes connector sync, schedule run, and replay body idempotency keys to request headers", async () => {
    const { fn, calls } = stubFetch({ body: connectorDataOmniResponse() });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await omega.connectors.startSync("warehouse/main", {
      sourceId: "source/1",
      idempotencyKey: "sync-body-key"
    });
    await omega.connectors.runSyncSchedule("warehouse/main", "schedule/1", {
      idempotencyKey: "schedule-run-body-key"
    });
    await omega.connectors.replay("warehouse/main", {
      idempotencyKey: "replay-body-key",
      bundle: emptyConnectorExportBundle()
    });

    expect(calls.map(({ init }) => (init.headers as Record<string, string>)["idempotency-key"])).toEqual([
      "sync-body-key",
      "schedule-run-body-key",
      "replay-body-key"
    ]);
  });

  it("keeps matching explicit idempotency options for sync, schedule run, and replay", async () => {
    const { fn, calls } = stubFetch({ body: connectorDataOmniResponse() });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await omega.connectors.startSync(
      "warehouse/main",
      { sourceId: "source/1", idempotencyKey: "sync-shared-key" },
      { idempotencyKey: "sync-shared-key" }
    );
    await omega.connectors.runSyncSchedule(
      "warehouse/main",
      "schedule/1",
      { idempotencyKey: "schedule-run-shared-key" },
      undefined,
      { idempotencyKey: "schedule-run-shared-key" }
    );
    await omega.connectors.replay(
      "warehouse/main",
      { idempotencyKey: "replay-shared-key", bundle: emptyConnectorExportBundle() },
      { idempotencyKey: "replay-shared-key" }
    );

    expect(calls.map(({ init }) => (init.headers as Record<string, string>)["idempotency-key"])).toEqual([
      "sync-shared-key",
      "schedule-run-shared-key",
      "replay-shared-key"
    ]);
  });

  it("rejects malformed typed connector responses, including non-numeric emission cursors", async () => {
    const malformedRecords = {
      ...connectorDataOmniResponse(),
      records: [{ id: 7 }]
    };
    const recordsFetch = stubFetch({ body: malformedRecords });
    const recordsClient = new OmegaClient({
      apiKey: "k",
      baseUrl: "https://api.omega.test",
      fetch: recordsFetch.fn
    });
    await expect(recordsClient.connectors.listRecords("warehouse/main")).rejects.toBeInstanceOf(
      OmegaResponseValidationError
    );

    const malformedCursor = {
      ...connectorDataOmniResponse(),
      page: { total: 1, nextCursor: "opaque-cursor" }
    };
    const emissionsFetch = stubFetch({ body: malformedCursor });
    const emissionsClient = new OmegaClient({
      apiKey: "k",
      baseUrl: "https://api.omega.test",
      fetch: emissionsFetch.fn
    });
    await expect(
      emissionsClient.connectors.listRecordEmissions("warehouse/main", "record/1")
    ).rejects.toMatchObject({
      name: "OmegaResponseValidationError",
      path: "/os/connectors/warehouse%2Fmain/records/record%2F1/emissions"
    });
  });

  it("rejects malformed nested success shapes across connector response families", async () => {
    const malformedCases: Array<{
      readonly name: string;
      readonly body: Record<string, unknown>;
      readonly call: (client: OmegaClient) => PromiseLike<unknown>;
    }> = [
      {
        name: "overview binding",
        body: { ...connectorDataOmniResponse(), data: { ...connectorDataOmniResponse().data, recordEvents: { available: true, emissions: 1 } } },
        call: (client) => client.connectors.data("warehouse/main")
      },
      {
        name: "source config",
        body: { ...connectorDataOmniResponse(), source: { ...connectorDataOmniResponse().source, config: [] } },
        call: (client) => client.connectors.getSource("warehouse/main", "source/1")
      },
      {
        name: "sync counts",
        body: {
          ...connectorDataOmniResponse(),
          sync: { ...connectorDataOmniResponse().sync, counts: { ...connectorDataOmniResponse().sync.counts, received: -1 } }
        },
        call: (client) => client.connectors.getSync("warehouse/main", "sync/1")
      },
      {
        name: "sync mode",
        body: { ...connectorDataOmniResponse(), sync: { ...connectorDataOmniResponse().sync, mode: "snapshot" } },
        call: (client) => client.connectors.getSync("warehouse/main", "sync/1")
      },
      {
        name: "schedule receipt hash",
        body: {
          ...connectorDataOmniResponse(),
          schedule: { ...connectorDataOmniResponse().schedule, lastRunHash: "not-a-hash" }
        },
        call: (client) => client.connectors.getSyncSchedule("warehouse/main", "schedule/1")
      },
      {
        name: "schedule run window count",
        body: { ...connectorDataOmniResponse(), run: { ...connectorDataOmniResponse().run, missedWindows: -1 } },
        call: (client) => client.connectors.runSyncSchedule("warehouse/main", "schedule/1")
      },
      {
        name: "schedule run manual marker",
        body: { ...connectorDataOmniResponse(), run: { ...connectorDataOmniResponse().run, manual: "true" } },
        call: (client) => client.connectors.runSyncSchedule("warehouse/main", "schedule/1")
      },
      {
        name: "schedule run duplicate marker",
        body: { ...connectorDataOmniResponse(), duplicate: "false" },
        call: (client) => client.connectors.runSyncSchedule("warehouse/main", "schedule/1")
      },
      {
        name: "record metadata",
        body: { ...connectorDataOmniResponse(), record: { ...connectorDataOmniResponse().record, metadata: [] } },
        call: (client) => client.connectors.getRecord("warehouse/main", "record/1")
      },
      {
        name: "export checksum length",
        body: {
          ...connectorDataOmniResponse(),
          bundle: { ...connectorDataOmniResponse().bundle, checksum: "a" }
        },
        call: (client) => client.connectors.exportData("warehouse/main")
      },
      {
        name: "export checksum alphabet",
        body: {
          ...connectorDataOmniResponse(),
          bundle: { ...connectorDataOmniResponse().bundle, checksum: "z".repeat(64) }
        },
        call: (client) => client.connectors.exportData("warehouse/main")
      },
      {
        name: "export source total",
        body: { ...connectorDataOmniResponse(), page: { total: 0, sourceTotal: -1 } },
        call: (client) => client.connectors.exportData("warehouse/main")
      },
      {
        name: "replay receipt count",
        body: { ...connectorDataOmniResponse(), receipt: { ...connectorDataOmniResponse().receipt, recordCount: -1 } },
        call: (client) => client.connectors.replay("warehouse/main", {
          idempotencyKey: "malformed-replay-response",
          bundle: emptyConnectorExportBundle()
        })
      },
      {
        name: "delete marker",
        body: { ...connectorDataOmniResponse(), deleted: false },
        call: (client) => client.connectors.removeRecord("warehouse/main", "record/1")
      },
      {
        name: "emission delivery count",
        body: {
          ...connectorDataOmniResponse(),
          emission: {
            ...connectorDataOmniResponse().emission,
            deliveries: { ...connectorDataOmniResponse().emission.deliveries, pending: "1" }
          }
        },
        call: (client) => client.connectors.emitRecord(
          "warehouse/main",
          "record/1",
          { fanout: true, idempotencyKey: "malformed-emission-response" }
        )
      },
      {
        name: "search query echo",
        body: { ...connectorDataOmniResponse(), query: 7 },
        call: (client) => client.connectors.search("warehouse/main", { q: "incident" })
      }
    ];

    for (const testCase of malformedCases) {
      const response = stubFetch({ body: testCase.body });
      const client = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: response.fn });
      await expect(testCase.call(client), testCase.name).rejects.toBeInstanceOf(OmegaResponseValidationError);
    }
  });

  it("accepts a 64-character uppercase hexadecimal connector export checksum", async () => {
    const response = connectorDataOmniResponse();
    const { fn } = stubFetch({
      body: { ...response, bundle: { ...response.bundle, checksum: "A".repeat(64) } }
    });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    await expect(omega.connectors.exportData("warehouse/main")).resolves.toMatchObject({
      bundle: { checksum: "A".repeat(64) }
    });
  });

  it("gives SDK-owned reserved headers case-insensitive precedence", async () => {
    const { fn, calls } = stubFetch({ body: connectorDataOmniResponse() });
    const omega = new OmegaClient({
      apiKey: "correct-key",
      baseUrl: "https://api.omega.test",
      fetch: fn,
      headers: {
        Authorization: "Bearer wrong-global",
        "Content-Type": "text/plain",
        "Idempotency-Key": "wrong-global-idempotency",
        Accept: "text/plain",
        "X-Omega-Sync-Lease": "wrong-global-lease",
        "X-Request-Source": "global"
      }
    });

    await omega.connectors.startSync(
      "warehouse/main",
      { sourceId: "source/1", idempotencyKey: "correct-idempotency" },
      {
        idempotencyKey: "correct-idempotency",
        headers: {
          AUTHORIZATION: "Bearer wrong-call",
          "content-TYPE": "application/xml",
          "IDEMPOTENCY-key": "wrong-call-idempotency",
          "x-omega-SYNC-lease": "wrong-call-lease",
          "x-request-source": "call"
        }
      }
    );

    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers).toMatchObject({
      authorization: "Bearer correct-key",
      "content-type": "application/json",
      "idempotency-key": "correct-idempotency",
      "x-request-source": "call"
    });
    expect(headers.accept).toBeUndefined();
    expect(headers["x-omega-sync-lease"]).toBeUndefined();
    expect(Object.keys(headers).every((name) => name === name.toLowerCase())).toBe(true);
  });

  it("uses explicit idempotency options as headers and preserves mismatched body values for server validation", async () => {
    const mismatch = {
      code: "validation",
      message: "Body idempotencyKey must match the Idempotency-Key header."
    };
    const { fn, calls } = stubFetch({ status: 400, body: mismatch });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await expect(
      omega.connectors.startSync(
        "warehouse/main",
        { sourceId: "source/1", idempotencyKey: "sync-body-key" },
        { idempotencyKey: "sync-option-key" }
      )
    ).rejects.toMatchObject({ status: 400, body: mismatch });
    await expect(
      omega.connectors.replay(
        "warehouse/main",
        { idempotencyKey: "replay-body-key", bundle: emptyConnectorExportBundle() },
        { idempotencyKey: "replay-option-key" }
      )
    ).rejects.toMatchObject({ status: 400, body: mismatch });
    await expect(
      omega.connectors.runSyncSchedule(
        "warehouse/main",
        "schedule/1",
        { idempotencyKey: "schedule-run-body-key" },
        undefined,
        { idempotencyKey: "schedule-run-option-key" }
      )
    ).rejects.toMatchObject({ status: 400, body: mismatch });

    expect(
      calls.map(({ init }) => ({
        bodyKey: (JSON.parse(String(init.body)) as { idempotencyKey: string }).idempotencyKey,
        headerKey: (init.headers as Record<string, string>)["idempotency-key"]
      }))
    ).toEqual([
      { bodyKey: "sync-body-key", headerKey: "sync-option-key" },
      { bodyKey: "replay-body-key", headerKey: "replay-option-key" },
      { bodyKey: "schedule-run-body-key", headerKey: "schedule-run-option-key" }
    ]);
  });

  it("omega.connectors sends the sync lease only as a required header on fenced worker mutations", async () => {
    const { fn, calls } = stubFetch({ body: connectorDataOmniResponse() });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    const syncLease = "connector-sync-lease-credential-0123456789";

    await omega.connectors.claimSync(
      "warehouse/main",
      "sync/1",
      { workerId: "worker/7", accountId: "acct/1" },
      {
        syncLease,
        headers: {
          "X-Omega-Sync-Lease": "must-be-overridden",
          "x-worker-region": "us-west"
        }
      }
    );
    await omega.connectors.heartbeatSync(
      "warehouse/main",
      "sync/1",
      { attempt: 3, accountId: "acct/1" },
      { syncLease }
    );
    await omega.connectors.ingestRecords(
      "warehouse/main",
      {
        syncId: "sync/1",
        attempt: 3,
        idempotencyKey: "ingest-3",
        records: [{ externalId: "case/1", type: "ticket" }]
      },
      { syncLease }
    );
    await omega.connectors.commitSync(
      "warehouse/main",
      "sync/1",
      { attempt: 3, idempotencyKey: "commit-3", checkpoint: { cursor: "page/3" } },
      { syncLease, timeout: 5_000 }
    );
    await omega.connectors.failSync(
      "warehouse/main",
      "sync/2",
      {
        attempt: 4,
        idempotencyKey: "fail-4",
        errors: [{ message: "provider timeout", code: "timeout" }]
      },
      { syncLease, maxRetries: 0 }
    );

    expect(calls.map(({ url, init }) => ({ url, method: init.method }))).toEqual([
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/syncs/sync%2F1/claim", method: "POST" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/syncs/sync%2F1/heartbeat", method: "POST" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/records", method: "POST" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/syncs/sync%2F1/commit", method: "POST" },
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/syncs/sync%2F2/fail", method: "POST" }
    ]);
    expect(calls.map(({ init }) => JSON.parse(String(init.body)))).toEqual([
      { workerId: "worker/7", accountId: "acct/1" },
      { attempt: 3, accountId: "acct/1" },
      { syncId: "sync/1", attempt: 3, idempotencyKey: "ingest-3", records: [{ externalId: "case/1", type: "ticket" }] },
      { attempt: 3, idempotencyKey: "commit-3", checkpoint: { cursor: "page/3" } },
      { attempt: 4, idempotencyKey: "fail-4", errors: [{ message: "provider timeout", code: "timeout" }] }
    ]);
    for (const { init } of calls) {
      expect((init.headers as Record<string, string>)["x-omega-sync-lease"]).toBe(syncLease);
      expect(JSON.stringify(JSON.parse(String(init.body)))).not.toContain(syncLease);
    }
    expect((calls[0]!.init.headers as Record<string, string>)["X-Omega-Sync-Lease"]).toBeUndefined();
    expect((calls[0]!.init.headers as Record<string, string>)["x-worker-region"]).toBe("us-west");
    expect((calls[2]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("ingest-3");
    expect((calls[3]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("commit-3");
    expect((calls[4]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("fail-4");
  });

  it("omega.connectors emits records and reads or redrives scoped emission history", async () => {
    const { fn, calls } = stubFetch({ body: connectorDataOmniResponse() });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await omega.connectors.emitRecord(
      "warehouse/main",
      "record/1",
      { fanout: true, idempotencyKey: "record-emit-key", accountId: "acct/1", orgId: "org one" },
      { headers: { "x-request-source": "sdk-test" } }
    );
    await omega.connectors.listRecordEmissions("warehouse/main", "record/1", {
      accountId: "acct/1",
      orgId: "org one",
      limit: 25,
      cursor: 10
    });
    await omega.connectors.getRecordEmission("warehouse/main", "record/1", "emission/1", {
      accountId: "acct/1",
      orgId: "org one"
    });
    await omega.connectors.redriveRecordEmission(
      "warehouse/main",
      "record/1",
      "emission/1",
      { accountId: "acct/1", orgId: "org one" },
      { idempotencyKey: "record-redrive-key", headers: { "x-request-source": "sdk-test" } }
    );

    expect(calls.map(({ url, init }) => ({ url, method: init.method }))).toEqual([
      { url: "https://api.omega.test/os/connectors/warehouse%2Fmain/records/record%2F1/emit", method: "POST" },
      {
        url: "https://api.omega.test/os/connectors/warehouse%2Fmain/records/record%2F1/emissions?accountId=acct%2F1&orgId=org%20one&limit=25&cursor=10",
        method: "GET"
      },
      {
        url: "https://api.omega.test/os/connectors/warehouse%2Fmain/records/record%2F1/emissions/emission%2F1?accountId=acct%2F1&orgId=org%20one",
        method: "GET"
      },
      {
        url: "https://api.omega.test/os/connectors/warehouse%2Fmain/records/record%2F1/emissions/emission%2F1/redrive",
        method: "POST"
      }
    ]);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      fanout: true,
      idempotencyKey: "record-emit-key",
      accountId: "acct/1",
      orgId: "org one"
    });
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("record-emit-key");
    expect((calls[0]!.init.headers as Record<string, string>)["x-request-source"]).toBe("sdk-test");
    expect(calls[1]!.init.body).toBeUndefined();
    expect(calls[2]!.init.body).toBeUndefined();
    expect(JSON.parse(String(calls[3]!.init.body))).toEqual({ accountId: "acct/1", orgId: "org one" });
    expect((calls[3]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("record-redrive-key");
    expect((calls[3]!.init.headers as Record<string, string>)["x-request-source"]).toBe("sdk-test");
  });

  it("omega.channels covers saved events, custom endpoints, emissions, and delivery history", async () => {
    const { fn, calls } = channelOmniFetch();
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await omega.channels.submitEvent("slack alerts", { agentId: "researcher", providerEventId: "evt/1", payload: { text: "hi" } });
    expect(calls[0]!.url).toBe("https://api.omega.test/os/channels/slack%20alerts/events");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ agentId: "researcher", providerEventId: "evt/1", payload: { text: "hi" } });
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBeTruthy();

    await omega.channels.listEvents("slack alerts", { agentId: "researcher" });
    expect(calls[1]!.url).toBe("https://api.omega.test/os/channels/slack%20alerts/events?agentId=researcher&limit=100");
    expect(calls[1]!.init.method).toBe("GET");

    await omega.channels.exportEvents("slack alerts", { agentId: "researcher" });
    expect(calls[2]!.url).toBe("https://api.omega.test/os/channels/slack%20alerts/event-export?agentId=researcher&limit=100");
    expect(calls[2]!.init.method).toBe("GET");

    await omega.channels.getEvent("slack alerts", "evt/1");
    expect(calls[3]!.url).toBe("https://api.omega.test/os/channels/slack%20alerts/events/evt%2F1");

    await omega.channels.createSubscription("slack alerts", {
      idempotencyKey: "subscription-sdk-create",
      url: "https://hooks.example.test/omega",
      agentId: "researcher",
      headers: { "X-Customer-Key": "key_123" },
      signingSecret: "omega-dev-signing-secret",
      retryPolicy: { maxAttempts: 3, initialDelayMs: 500, maxDelayMs: 5000 }
    });
    expect(calls[4]!.url).toBe("https://api.omega.test/os/channels/slack%20alerts/subscriptions");
    expect(calls[4]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[4]!.init.body))).toEqual({
      idempotencyKey: "subscription-sdk-create",
      url: "https://hooks.example.test/omega",
      agentId: "researcher",
      headers: { "X-Customer-Key": "key_123" },
      signingSecret: "omega-dev-signing-secret",
      retryPolicy: { maxAttempts: 3, initialDelayMs: 500, maxDelayMs: 5000 }
    });
    expect((calls[4]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("subscription-sdk-create");

    await omega.channels.listSubscriptions("slack alerts");
    expect(calls[5]!.url).toBe("https://api.omega.test/os/channels/slack%20alerts/subscriptions");
    expect(calls[5]!.init.method).toBe("GET");

    await omega.channels.getSubscription("slack alerts", "sub/1");
    expect(calls[6]!.url).toBe("https://api.omega.test/os/channels/slack%20alerts/subscriptions/sub%2F1");

    await omega.channels.rotateSubscriptionSecret("slack alerts", "sub/1", { signingSecret: "omega-new-signing-secret" });
    expect(calls[7]!.url).toBe("https://api.omega.test/os/channels/slack%20alerts/subscriptions/sub%2F1/signing-secret");
    expect(calls[7]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[7]!.init.body))).toEqual({ signingSecret: "omega-new-signing-secret" });

    await omega.channels.emitEvent("slack alerts", "evt/1", { subscriptionId: "sub/1" });
    expect(calls[8]!.url).toBe("https://api.omega.test/os/channels/slack%20alerts/events/evt%2F1/emit");
    expect(calls[8]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[8]!.init.body))).toEqual({ subscriptionId: "sub/1" });

    await omega.channels.reemitEvent("slack alerts", "evt/1", { subscriptionId: "sub/1" });
    expect(calls[9]!.url).toBe("https://api.omega.test/os/channels/slack%20alerts/events/evt%2F1/re-emit");
    expect(calls[9]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[9]!.init.body))).toEqual({ subscriptionId: "sub/1" });

    await omega.channels.deliveries("slack alerts", "evt/1");
    expect(calls[10]!.url).toBe("https://api.omega.test/os/channels/slack%20alerts/events/evt%2F1/deliveries?limit=100");

    await omega.channels.redriveDelivery("slack alerts", "evt/1", "del/1");
    expect(calls[11]!.url).toBe("https://api.omega.test/os/channels/slack%20alerts/events/evt%2F1/deliveries/del%2F1/redrive");
    expect(calls[11]!.init.method).toBe("POST");
    expect((calls[11]!.init.headers as Record<string, string>)["idempotency-key"]).toBeTruthy();

    await omega.channels.deleteSubscription("slack alerts", "sub/1");
    expect(calls[12]!.url).toBe("https://api.omega.test/os/channels/slack%20alerts/subscriptions/sub%2F1");
    expect(calls[12]!.init.method).toBe("DELETE");
  });

  it("omega.channels reads bounded delivery SLO evidence with encoded filters and ordinary GET retries", async () => {
    const filtered = channelDeliverySloResponse("7d", "primary.team:prod_1");
    const customFrom = "2026-07-08T00:00:00.000Z";
    const customTo = "2026-07-09T02:30:00.000Z";
    const custom = channelDeliverySloCustomResponse(customFrom, customTo, "primary.team:prod_1");
    const unfiltered = channelDeliverySloResponse();
    const { fn, calls } = scriptedFetch([
      { status: 503, body: { error: "temporarily unavailable" } },
      { body: filtered },
      { body: custom },
      { body: unfiltered }
    ]);
    const omega = new OmegaClient({
      apiKey: "k",
      baseUrl: "https://api.omega.test",
      fetch: fn,
      maxRetries: 1
    });

    await expect(
      omega.channels.getDeliverySlo("release:events", {
        window: "7d",
        subscriptionId: "primary.team:prod_1"
      })
    ).resolves.toEqual(filtered);
    await expect(
      omega.channels.getDeliverySlo("release:events", {
        window: "custom",
        from: customFrom,
        to: customTo,
        subscriptionId: "primary.team:prod_1"
      })
    ).resolves.toEqual(custom);
    await expect(omega.channels.getDeliverySlo("release:events")).resolves.toEqual(unfiltered);

    expect(calls.map(({ url, init }) => ({ url, method: init.method }))).toEqual([
      {
        url: "https://api.omega.test/os/channels/release%3Aevents/delivery-slo?window=7d&subscriptionId=primary.team%3Aprod_1",
        method: "GET"
      },
      {
        url: "https://api.omega.test/os/channels/release%3Aevents/delivery-slo?window=7d&subscriptionId=primary.team%3Aprod_1",
        method: "GET"
      },
      {
        url: "https://api.omega.test/os/channels/release%3Aevents/delivery-slo?window=custom&from=2026-07-08T00%3A00%3A00.000Z&to=2026-07-09T02%3A30%3A00.000Z&subscriptionId=primary.team%3Aprod_1",
        method: "GET"
      },
      { url: "https://api.omega.test/os/channels/release%3Aevents/delivery-slo", method: "GET" }
    ]);
    for (const { init } of calls) {
      expect(init.body).toBeUndefined();
      expect((init.headers as Record<string, string>)["idempotency-key"]).toBeUndefined();
    }
  });

  it("rejects unsupported delivery SLO query shapes before transport", () => {
    const { fn, calls } = stubFetch({ body: channelDeliverySloResponse() });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    const validFrom = "2026-07-08T00:00:00.000Z";
    const validTo = "2026-07-08T00:05:00.000Z";
    const invalidQueries: readonly unknown[] = [
      { window: "custom", from: "2026-07-08T00:00:00Z", to: validTo },
      { window: "custom", from: validFrom, to: "2026-07-08T00:04:59.999Z" },
      { window: "custom", from: validTo, to: validFrom },
      { window: "custom", from: validFrom, to: "2026-08-08T00:00:00.001Z" },
      { window: "custom", from: validFrom, to: validTo, bucket: "5m" },
      { window: "7d", from: validFrom },
      { window: "1h" },
      { subscriptionId: "" },
      { subscriptionId: " primary" },
      { subscriptionId: "sub/primary" },
      { subscriptionId: "s".repeat(129) }
    ];

    for (const query of invalidQueries) {
      expect(() => omega.channels.getDeliverySlo("release:events", query as OmegaChannelDeliverySloQuery)).toThrow(
        TypeError
      );
    }
    expect(calls).toHaveLength(0);
  });

  it("omega.channels calls durable alert and incident routes with encoded segments and option idempotency", async () => {
    const channelId = "release/incidents & ops";
    const fixture = channelAlertsFixture(channelId);
    const filteredIncidents = {
      ...fixture.incidents,
      filter: { status: "open", severity: "critical", policyId: fixture.policy.id }
    } as const satisfies OmegaChannelIncidentsResponse;
    const { fn, calls } = scriptedFetch([
      { body: fixture.policies },
      { status: 201, body: fixture.createdPolicy },
      { body: fixture.policyResponse },
      { body: fixture.disabledPolicyResponse },
      { body: filteredIncidents },
      { body: fixture.incidentResponse },
      { body: fixture.acknowledged },
      { body: fixture.resolved },
      { body: fixture.notifications }
    ]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await omega.channels.listAlertPolicies(channelId, { headers: { "x-request-source": "sdk-test" } });
    await omega.channels.createAlertPolicy(channelId, fixture.policyInput, {
      idempotencyKey: "policy-create-key",
      headers: { "x-request-source": "sdk-test" }
    });
    await omega.channels.getAlertPolicy(channelId, fixture.policy.id);
    await omega.channels.disableAlertPolicy(channelId, fixture.policy.id, { idempotencyKey: "policy-disable-key" });
    await omega.channels.listIncidents(channelId, {
      status: "open",
      severity: "critical",
      policyId: fixture.policy.id
    });
    await omega.channels.getIncident(channelId, fixture.incident.id);
    await omega.channels.acknowledgeIncident(channelId, fixture.incident.id, { note: " Investigating " }, {
      idempotencyKey: "incident-ack-key"
    });
    await omega.channels.resolveIncident(channelId, fixture.incident.id, {
      resolution: " fixed ",
      note: " Retries drained "
    }, { idempotencyKey: "incident-resolve-key" });
    await omega.channels.listIncidentNotifications(channelId, fixture.incident.id);

    expect(calls.map(({ url, init }) => ({ url, method: init.method }))).toEqual([
      { url: "https://api.omega.test/os/channels/release%2Fincidents%20%26%20ops/alert-policies", method: "GET" },
      { url: "https://api.omega.test/os/channels/release%2Fincidents%20%26%20ops/alert-policies", method: "POST" },
      {
        url: "https://api.omega.test/os/channels/release%2Fincidents%20%26%20ops/alert-policies/policy%2F1",
        method: "GET"
      },
      {
        url: "https://api.omega.test/os/channels/release%2Fincidents%20%26%20ops/alert-policies/policy%2F1",
        method: "DELETE"
      },
      {
        url: "https://api.omega.test/os/channels/release%2Fincidents%20%26%20ops/incidents?status=open&severity=critical&policyId=policy%2F1",
        method: "GET"
      },
      {
        url: "https://api.omega.test/os/channels/release%2Fincidents%20%26%20ops/incidents/incident%2F1",
        method: "GET"
      },
      {
        url: "https://api.omega.test/os/channels/release%2Fincidents%20%26%20ops/incidents/incident%2F1/acknowledge",
        method: "POST"
      },
      {
        url: "https://api.omega.test/os/channels/release%2Fincidents%20%26%20ops/incidents/incident%2F1/resolve",
        method: "POST"
      },
      {
        url: "https://api.omega.test/os/channels/release%2Fincidents%20%26%20ops/incidents/incident%2F1/notifications",
        method: "GET"
      }
    ]);
    for (const { init } of calls) {
      expect((init.headers as Record<string, string>).authorization).toBe("Bearer k");
    }
    expect((calls[0]!.init.headers as Record<string, string>)["x-request-source"]).toBe("sdk-test");
    expect((calls[1]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("policy-create-key");
    expect((calls[3]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("policy-disable-key");
    expect((calls[6]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("incident-ack-key");
    expect((calls[7]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("incident-resolve-key");
    expect(calls[0]!.init.body).toBeUndefined();
    expect(calls[3]!.init.body).toBeUndefined();
    expect(calls[8]!.init.body).toBeUndefined();
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({
      name: "Webhook delivery breach",
      monitoredSubscriptionId: "subscription/primary",
      notificationSubscriptionId: "subscription/alerts",
      severities: ["warning", "critical"],
      repeatIntervalMs: 3_600_000
    });
    expect(JSON.parse(String(calls[6]!.init.body))).toEqual({ note: "Investigating" });
    expect(JSON.parse(String(calls[7]!.init.body))).toEqual({ resolution: "fixed", note: "Retries drained" });
    for (const index of [1, 6, 7]) {
      expect(JSON.parse(String(calls[index]!.init.body))).not.toHaveProperty("idempotencyKey");
      expect(JSON.parse(String(calls[index]!.init.body))).not.toHaveProperty("actor");
      expect(JSON.parse(String(calls[index]!.init.body))).not.toHaveProperty("scope");
    }
  });

  it("rejects malformed durable alert and incident responses", async () => {
    const fixture = channelAlertsFixture();
    const manyEvidence = Array.from({ length: 101 }, (_, index) => ({
      ...fixture.deliveryEvidence,
      id: `evidence/${index}`
    }));
    const cases: readonly {
      readonly name: string;
      readonly body: unknown;
      readonly call: (client: OmegaClient) => PromiseLike<unknown>;
    }[] = [
      {
        name: "unsupported schema",
        body: { ...fixture.policies, schemaVersion: "os-channel-alerts/v2" },
        call: (client) => client.channels.listAlertPolicies(fixture.policy.channelId)
      },
      {
        name: "policy channel mismatch",
        body: { ...fixture.policyResponse, policy: { ...fixture.policy, channelId: "other" } },
        call: (client) => client.channels.getAlertPolicy(fixture.policy.channelId, fixture.policy.id)
      },
      {
        name: "stale condition field",
        body: { ...fixture.policyResponse, policy: { ...fixture.policy, condition: { metric: "dead_letter_count" } } },
        call: (client) => client.channels.getAlertPolicy(fixture.policy.channelId, fixture.policy.id)
      },
      {
        name: "incident total mismatch",
        body: { ...fixture.incidents, total: 2 },
        call: (client) => client.channels.listIncidents(fixture.policy.channelId)
      },
      {
        name: "incident filter mismatch",
        body: { ...fixture.incidents, filter: { status: "acknowledged" } },
        call: (client) => client.channels.listIncidents(fixture.policy.channelId, { status: "open" })
      },
      {
        name: "incident transition final status mismatch",
        body: { ...fixture.incidentResponse, incident: { ...fixture.acknowledgedIncident, status: "open" } },
        call: (client) => client.channels.getIncident(fixture.policy.channelId, fixture.incident.id)
      },
      {
        name: "incident timestamp regression",
        body: {
          ...fixture.incidentResponse,
          incident: { ...fixture.incident, updatedAt: "2026-07-09T23:59:59.000Z" }
        },
        call: (client) => client.channels.getIncident(fixture.policy.channelId, fixture.incident.id)
      },
      {
        name: "incident evidence bound",
        body: { ...fixture.incidentResponse, incident: { ...fixture.incident, evidence: manyEvidence } },
        call: (client) => client.channels.getIncident(fixture.policy.channelId, fixture.incident.id)
      },
      {
        name: "incident notification status counts mismatch",
        body: {
          ...fixture.incidentResponse,
          incident: {
            ...fixture.acknowledgedIncident,
            notificationStatus: {
              status: "delivered",
              total: 1,
              counts: { pending: 1, delivered: 1, deadLetter: 0 },
              lastDeliveryAt: fixture.generatedAt
            }
          }
        },
        call: (client) => client.channels.getIncident(fixture.policy.channelId, fixture.incident.id)
      },
      {
        name: "notification delivery counts mismatch",
        body: { ...fixture.notifications, counts: { pending: 1, delivered: 0, deadLetter: 0 } },
        call: (client) => client.channels.listIncidentNotifications(fixture.policy.channelId, fixture.incident.id)
      },
      {
        name: "notification delivery status invalid",
        body: {
          ...fixture.notifications,
          deliveries: [{ ...fixture.notificationDelivery, status: "sent" }]
        },
        call: (client) => client.channels.listIncidentNotifications(fixture.policy.channelId, fixture.incident.id)
      },
      {
        name: "notification delivery channel mismatch",
        body: {
          ...fixture.notifications,
          deliveries: [{ ...fixture.notificationDelivery, channelId: "other" }]
        },
        call: (client) => client.channels.listIncidentNotifications(fixture.policy.channelId, fixture.incident.id)
      },
      {
        name: "notification delivery incident mismatch",
        body: {
          ...fixture.notifications,
          deliveries: [{ ...fixture.notificationDelivery, incidentId: "incident/other" }]
        },
        call: (client) => client.channels.listIncidentNotifications(fixture.policy.channelId, fixture.incident.id)
      }
    ];

    for (const testCase of cases) {
      const { fn } = stubFetch({ body: testCase.body });
      const client = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(testCase.call(client), testCase.name).rejects.toMatchObject({
        name: "OmegaResponseValidationError"
      });
    }
  });

  it("propagates durable alert and incident API errors without response validation masking", async () => {
    const fixture = channelAlertsFixture();
    const { fn, calls } = scriptedFetch([
      {
        status: 409,
        body: {
          schemaVersion: "os-channel-alerts/v1",
          ok: false,
          code: "conflict",
          message: "incident is already resolved"
        }
      }
    ]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await expect(
      omega.channels.resolveIncident(
        fixture.policy.channelId,
        fixture.incident.id,
        { resolution: "fixed" },
        { idempotencyKey: "incident-resolve-conflict" }
      )
    ).rejects.toMatchObject({
      name: "OmegaApiError",
      status: 409,
      body: {
        code: "conflict",
        message: "incident is already resolved"
      }
    });
    await expect(
      omega.channels.resolveIncident(
        fixture.policy.channelId,
        fixture.incident.id,
        { resolution: "fixed" },
        { idempotencyKey: "incident-resolve-conflict" }
      )
    ).rejects.toBeInstanceOf(OmegaApiError);
    expect(calls[0]!.url).toBe("https://api.omega.test/os/channels/release%2Fincidents/incidents/incident%2F1/resolve");
  });

  it("rejects malformed, inconsistent, or secret-bearing delivery SLO responses", async () => {
    const valid = channelDeliverySloResponse();
    const firstBucket = valid.buckets[0]!;
    const replaceBucket = (index: number, bucket: unknown): unknown => ({
      ...valid,
      buckets: [...valid.buckets.slice(0, index), bucket, ...valid.buckets.slice(index + 1)]
    });
    const replaceFirstBucket = (bucket: unknown): unknown => replaceBucket(0, bucket);
    const cases: readonly { readonly name: string; readonly body: unknown }[] = [
      { name: "unsupported schema", body: { ...valid, schemaVersion: "os-channels/v2" } },
      { name: "wrong channel", body: { ...valid, channelId: "other" } },
      { name: "secret top-level field", body: { ...valid, signingSecret: "must-not-escape" } },
      { name: "invalid request id", body: { ...valid, request_id: "" } },
      { name: "unexpected filter", body: { ...valid, filter: { subscriptionId: "other" } } },
      { name: "scope injected into filter", body: { ...valid, filter: { accountId: "acct-1" } } },
      {
        name: "changed policy threshold",
        body: { ...valid, policy: { ...valid.policy, targetTimelyDeliveryRate: 0.9 } }
      },
      { name: "unknown policy field", body: { ...valid, policy: { ...valid.policy, token: "secret" } } },
      { name: "wrong window preset", body: { ...valid, window: { ...valid.window, preset: "7d" } } },
      { name: "wrong window duration", body: { ...valid, window: { ...valid.window, from: valid.buckets[1]!.from } } },
      { name: "wrong bucket width", body: { ...valid, window: { ...valid.window, bucketMs: 1 } } },
      { name: "missing bucket", body: { ...valid, buckets: valid.buckets.slice(1) } },
      {
        name: "discontinuous bucket",
        body: replaceFirstBucket({ ...firstBucket, from: new Date(Date.parse(firstBucket.from) + 1).toISOString() })
      },
      { name: "secret bucket field", body: replaceFirstBucket({ ...firstBucket, targetUrl: "https://secret.test" }) },
      { name: "negative bucket count", body: replaceFirstBucket({ ...firstBucket, bad: -1 }) },
      { name: "inconsistent eligible count", body: replaceFirstBucket({ ...firstBucket, eligible: 1 }) },
      { name: "inconsistent bucket rate", body: replaceFirstBucket({ ...firstBucket, timelyDeliveryRate: 0.75 }) },
      {
        name: "unordered latency percentiles",
        body: replaceFirstBucket({ ...firstBucket, latencyMs: { samples: 2, p50: 7_000, p95: 6_000, p99: 6_000 } })
      },
      {
        name: "non-null empty latency",
        body: replaceBucket(1, {
          ...valid.buckets[1]!,
          latencyMs: { samples: 0, p50: 0, p95: null, p99: null }
        })
      },
      {
        name: "summary current counts do not total",
        body: { ...valid, summary: { ...valid.summary, current: { pending: 0, delivered: 1, deadLetter: 0 } } }
      },
      {
        name: "summary differs from buckets",
        body: { ...valid, summary: { ...valid.summary, syntheticExcluded: 1 } }
      },
      { name: "invalid alert evidence", body: { ...valid, alert: { ...valid.alert, evidence: "ample" } } },
      { name: "alert severity disagrees", body: { ...valid, alert: { ...valid.alert, severity: "critical" } } },
      { name: "alert missing breach", body: { ...valid, alert: { ...valid.alert, breaches: [] } } },
      {
        name: "unknown breach SLO",
        body: {
          ...valid,
          alert: { ...valid.alert, breaches: [{ ...valid.alert.breaches[0]!, slo: "receiverAvailability" }] }
        }
      },
      {
        name: "breach direction disagrees",
        body: {
          ...valid,
          alert: { ...valid.alert, breaches: [{ ...valid.alert.breaches[0]!, direction: "above" }] }
        }
      },
      {
        name: "secret breach field",
        body: {
          ...valid,
          alert: { ...valid.alert, breaches: [{ ...valid.alert.breaches[0]!, headers: { authorization: "secret" } }] }
        }
      }
    ];

    for (const testCase of cases) {
      const { fn } = stubFetch({ body: testCase.body });
      const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(omega.channels.getDeliverySlo("release:events"), testCase.name).rejects.toMatchObject({
        name: "OmegaResponseValidationError",
        method: "GET",
        path: "/os/channels/release%3Aevents/delivery-slo"
      });
    }
  });

  it("rejects malformed custom delivery SLO response ranges and buckets", async () => {
    const query = {
      window: "custom",
      from: "2026-07-08T00:00:00.000Z",
      to: "2026-07-09T02:30:00.000Z",
      subscriptionId: "primary.team:prod_1"
    } satisfies OmegaChannelDeliverySloQuery;
    const valid = channelDeliverySloCustomResponse(query.from, query.to, query.subscriptionId);
    const secondBucket = valid.buckets[1]!;
    const lastBucket = valid.buckets[valid.buckets.length - 1]!;
    const replaceBucket = (index: number, bucket: unknown): unknown => ({
      ...valid,
      buckets: [...valid.buckets.slice(0, index), bucket, ...valid.buckets.slice(index + 1)]
    });
    const cases: readonly { readonly name: string; readonly body: unknown }[] = [
      {
        name: "generated before selected end",
        body: { ...valid, generatedAt: "2026-07-09T02:29:59.999Z" }
      },
      {
        name: "custom from does not echo query",
        body: { ...valid, window: { ...valid.window, from: "2026-07-08T00:05:00.000Z" } }
      },
      {
        name: "custom to does not echo query",
        body: { ...valid, window: { ...valid.window, to: "2026-07-09T02:35:00.000Z" } }
      },
      {
        name: "wrong custom bucket ladder",
        body: { ...valid, window: { ...valid.window, bucketMs: 300_000 } }
      },
      {
        name: "non-final bucket shorter than ladder",
        body: replaceBucket(1, { ...secondBucket, to: "2026-07-08T01:30:00.000Z" })
      },
      {
        name: "final bucket longer than ladder",
        body: replaceBucket(valid.buckets.length - 1, {
          ...lastBucket,
          to: "2026-07-09T03:30:00.001Z"
        })
      }
    ];

    for (const testCase of cases) {
      const { fn } = stubFetch({ body: testCase.body });
      const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(omega.channels.getDeliverySlo("release:events", query), testCase.name).rejects.toMatchObject({
        name: "OmegaResponseValidationError",
        method: "GET",
        path: "/os/channels/release%3Aevents/delivery-slo"
      });
    }
  });

  it("encodes channel event and delivery cursor-page query values exactly", async () => {
    const { fn, calls } = channelOmniFetch();
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await omega.channels.listEvents("slack alerts", {
      agentId: "researcher/team + oncall?&=",
      limit: 37,
      cursor: "ocpc1.A/B+C== ?&"
    });
    await omega.channels.listDeliveries("slack alerts", "evt/1", {
      limit: 19,
      cursor: "ocpc1.delivery/next +?&="
    });
    await omega.channels.deliveries("slack alerts", "evt/1", {
      limit: 7,
      cursor: "alias/page 2"
    });
    await omega.channels.managedRunDeliveries("workspace:conv/1", {
      limit: 5,
      cursor: "managed/page + 2"
    });

    expect(calls.map(({ url }) => url)).toEqual([
      "https://api.omega.test/os/channels/slack%20alerts/events?agentId=researcher%2Fteam%20%2B%20oncall%3F%26%3D&limit=37&cursor=ocpc1.A%2FB%2BC%3D%3D%20%3F%26",
      "https://api.omega.test/os/channels/slack%20alerts/events/evt%2F1/deliveries?limit=19&cursor=ocpc1.delivery%2Fnext%20%2B%3F%26%3D",
      "https://api.omega.test/os/channels/slack%20alerts/events/evt%2F1/deliveries?limit=7&cursor=alias%2Fpage%202",
      "https://api.omega.test/os/channels/managed-runs/events/workspace%3Aconv%2F1/deliveries?limit=5&cursor=managed%2Fpage%20%2B%202"
    ]);
  });

  it("requires bounded page envelopes for default channel history reads", async () => {
    const response = channelOmniResponse();
    const eventPage = {
      schemaVersion: response.schemaVersion,
      generatedAt: response.generatedAt,
      channelId: response.channelId,
      agentId: response.agentId,
      total: response.items.length,
      items: response.items,
      page: { limit: 100, hasMore: true, nextCursor: "ocpc1.event-next" }
    } satisfies OmegaChannelEventsResponse;
    const deliveryPage = {
      schemaVersion: response.schemaVersion,
      generatedAt: response.generatedAt,
      channelId: response.channelId,
      eventKey: response.eventKey,
      total: response.deliveries.length,
      counts: response.counts,
      deliveries: response.deliveries,
      page: { limit: 100, hasMore: false }
    } satisfies OmegaChannelDeliveriesResponse;
    const { fn } = scriptedFetch([
      { body: eventPage },
      { body: deliveryPage }
    ]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await expect(omega.channels.listEvents(response.channelId)).resolves.toEqual(eventPage);
    await expect(omega.channels.listDeliveries(response.channelId, response.eventKey)).resolves.toEqual(deliveryPage);
  });

  it("rejects malformed or inexact channel history page envelopes", async () => {
    const response = channelOmniResponse();
    const eventEnvelope = {
      schemaVersion: response.schemaVersion,
      generatedAt: response.generatedAt,
      channelId: response.channelId,
      total: response.items.length,
      items: response.items
    };
    const deliveryEnvelope = {
      schemaVersion: response.schemaVersion,
      generatedAt: response.generatedAt,
      channelId: response.channelId,
      eventKey: response.eventKey,
      total: response.deliveries.length,
      counts: response.counts,
      deliveries: response.deliveries
    };
    const cases: readonly {
      readonly name: string;
      readonly resource: "events" | "deliveries";
      readonly page: unknown;
    }[] = [
      { name: "page is missing", resource: "events", page: undefined },
      { name: "page is not an object", resource: "events", page: null },
      { name: "limit is missing", resource: "events", page: { hasMore: false } },
      { name: "limit is below one", resource: "events", page: { limit: 0, hasMore: false } },
      {
        name: "page limit exceeds one thousand",
        resource: "events",
        page: { limit: 1_001, hasMore: true, nextCursor: "ocpc1.event-next" }
      },
      { name: "terminal page limit exceeds one thousand", resource: "deliveries", page: { limit: 1_001, hasMore: false } },
      { name: "page limit does not match the request", resource: "events", page: { limit: 99, hasMore: false } },
      { name: "limit is not an integer", resource: "events", page: { limit: 1.5, hasMore: false } },
      { name: "hasMore is missing", resource: "events", page: { limit: 10 } },
      { name: "hasMore is not boolean", resource: "events", page: { limit: 10, hasMore: 1 } },
      { name: "next cursor is missing", resource: "events", page: { limit: 10, hasMore: true } },
      { name: "next cursor is empty", resource: "events", page: { limit: 10, hasMore: true, nextCursor: "" } },
      {
        name: "next cursor is oversized",
        resource: "events",
        page: { limit: 10, hasMore: true, nextCursor: "x".repeat(8_193) }
      },
      {
        name: "next cursor accompanies terminal page",
        resource: "deliveries",
        page: { limit: 10, hasMore: false, nextCursor: "unexpected" }
      },
      {
        name: "page has an unknown field",
        resource: "deliveries",
        page: { limit: 10, hasMore: false, total: 1 }
      }
    ];

    for (const testCase of cases) {
      const body = testCase.resource === "events"
        ? { ...eventEnvelope, page: testCase.page }
        : { ...deliveryEnvelope, page: testCase.page };
      const { fn } = stubFetch({ body });
      const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
      const operation = testCase.resource === "events"
        ? omega.channels.listEvents(response.channelId)
        : omega.channels.listDeliveries(response.channelId, response.eventKey);

      await expect(operation, testCase.name).rejects.toMatchObject({
        name: "OmegaResponseValidationError",
        method: "GET"
      });
    }
  });

  it("omega.channels calls all eight schema, record, and replay routes with encoded segments", async () => {
    const fixture = channelCapabilitiesFixture();
    const batch = channelRecordEventBatchFixture(fixture.channelId);
    const { fn, calls } = scriptedFetch([
      { body: fixture.schemas },
      { status: 201, body: fixture.createdSchema },
      { body: fixture.schema },
      { status: 201, body: fixture.recorded },
      { status: 201, body: batch.completed },
      { body: fixture.replays },
      { status: 202, body: fixture.createdReplay },
      { body: fixture.replay }
    ]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await omega.channels.listEventSchemas(fixture.channelId);
    await omega.channels.createEventSchema(fixture.channelId, fixture.schemaRequest);
    await omega.channels.getEventSchema(fixture.channelId, fixture.eventType, fixture.schemaRequest.version);
    await omega.channels.recordEvent(fixture.channelId, fixture.recordRequest);
    await omega.channels.recordEvents(fixture.channelId, batch.request);
    await omega.channels.listReplays(fixture.channelId);
    await omega.channels.createReplay(fixture.channelId, fixture.replayRequest);
    await omega.channels.getReplay(fixture.channelId, fixture.replayReceipt.id);

    expect(calls.map(({ url, init }) => ({ url, method: init.method }))).toEqual([
      { url: "https://api.omega.test/os/channels/partner%2Fwebhooks/schemas", method: "GET" },
      { url: "https://api.omega.test/os/channels/partner%2Fwebhooks/schemas", method: "POST" },
      {
        url: "https://api.omega.test/os/channels/partner%2Fwebhooks/schemas/customer%3Aupdated/2",
        method: "GET"
      },
      { url: "https://api.omega.test/os/channels/partner%2Fwebhooks/events/record", method: "POST" },
      { url: "https://api.omega.test/os/channels/partner%2Fwebhooks/events/batch", method: "POST" },
      { url: "https://api.omega.test/os/channels/partner%2Fwebhooks/replays", method: "GET" },
      { url: "https://api.omega.test/os/channels/partner%2Fwebhooks/replays", method: "POST" },
      { url: "https://api.omega.test/os/channels/partner%2Fwebhooks/replays/replay%2F1", method: "GET" }
    ]);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual(fixture.schemaRequest);
    expect(JSON.parse(String(calls[3]!.init.body))).toEqual(fixture.recordRequest);
    expect(JSON.parse(String(calls[4]!.init.body))).toEqual(batch.request);
    expect(JSON.parse(String(calls[6]!.init.body))).toEqual(fixture.replayRequest);
    expect((calls[3]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("record-body-key");
    expect((calls[4]!.init.headers as Record<string, string>)["idempotency-key"]).toBeUndefined();
    expect((calls[6]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("replay-body-key");
    for (const index of [0, 2, 5, 7]) expect(calls[index]!.init.body).toBeUndefined();
  });

  it("accepts partial outcomes and supports a safe same-item-key retry without an outer idempotency header", async () => {
    const fixture = channelRecordEventBatchFixture("partner/webhooks");
    const { fn, calls } = scriptedFetch([
      { status: 207, body: fixture.partial },
      { status: 200, body: fixture.repeated }
    ]);
    const omega = new OmegaClient({
      apiKey: "k",
      baseUrl: "https://api.omega.test",
      fetch: fn,
      headers: { "Idempotency-Key": "constructor-key-must-not-escape", "X-Test": "batch" },
      maxRetries: 4
    });

    await expect(omega.channels.recordEvents(fixture.channelId, fixture.request)).resolves.toMatchObject({
      status: "partial",
      succeeded: 1,
      failed: 1,
      results: [{ idempotencyKey: "record-body-key", ok: true }, { idempotencyKey: "batch-body-key-2", ok: false }]
    });
    await expect(omega.channels.recordEvents(fixture.channelId, fixture.request)).resolves.toMatchObject({
      status: "completed",
      recorded: 0,
      deduplicated: 2
    });

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.url).toBe("https://api.omega.test/os/channels/partner%2Fwebhooks/events/batch");
      expect(call.init.method).toBe("POST");
      expect(JSON.parse(String(call.init.body))).toEqual(fixture.request);
      expect((call.init.headers as Record<string, string>)["idempotency-key"]).toBeUndefined();
      expect((call.init.headers as Record<string, string>)["x-test"]).toBe("batch");
    }
  });

  it("enforces batch bounds, item keys, uniqueness, and the absence of request-level idempotency before transport", async () => {
    const fixture = channelRecordEventBatchFixture();
    const base = fixture.secondRequest;
    const requestsAt = (count: number): OmegaChannelRecordEventBatchRequest => ({
      events: Array.from({ length: count }, (_, index) => ({
        ...base,
        idempotencyKey: `boundary-key-${index}`,
        payload: { customerId: `customer/${index}` }
      }))
    });
    const failureResponseAt = (count: number): OmegaChannelRecordEventBatchResponse => ({
      schemaVersion: "os-channels/v1",
      ok: true,
      status: "partial",
      generatedAt: "2026-07-10T00:00:00.000Z",
      channelId: fixture.channelId,
      total: count,
      succeeded: 0,
      failed: count,
      recorded: 0,
      deduplicated: 0,
      deliveries: 0,
      results: Array.from({ length: count }, (_, index) => ({
        index,
        idempotencyKey: `boundary-key-${index}`,
        ok: false as const,
        code: "not_found",
        message: "Schema unavailable."
      }))
    });
    const { fn, calls } = scriptedFetch([
      { status: 207, body: failureResponseAt(1) },
      { status: 207, body: failureResponseAt(100) }
    ]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    await omega.channels.recordEvents(fixture.channelId, requestsAt(1));
    await omega.channels.recordEvents(fixture.channelId, requestsAt(100));
    expect(calls).toHaveLength(2);

    const rejectedFetch = vi.fn(async () => {
      throw new Error("invalid batch must not reach fetch");
    }) as unknown as typeof fetch;
    const rejected = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: rejectedFetch });
    const duplicate = { ...base, idempotencyKey: "duplicate-key" };
    const invalidBodies: readonly unknown[] = [
      { events: [] },
      requestsAt(101),
      { events: [{ ...base, idempotencyKey: "" }] },
      { events: [{ ...base, idempotencyKey: "   " }] },
      { events: [{ eventType: base.eventType, schemaVersion: base.schemaVersion, payload: base.payload }] },
      { events: [duplicate, { ...duplicate, idempotencyKey: " duplicate-key " }] }
    ];
    for (const body of invalidBodies) {
      expect(() =>
        rejected.channels.recordEvents(
          fixture.channelId,
          body as OmegaChannelRecordEventBatchRequest
        )
      ).toThrow(TypeError);
    }
    expect(() =>
      rejected.channels.recordEvents(fixture.channelId, fixture.request, {
        idempotencyKey: "outer-key"
      } as unknown as OmegaChannelRecordEventBatchOptions)
    ).toThrow(/request-level Idempotency-Key/u);
    expect(() =>
      rejected.channels.recordEvents(fixture.channelId, fixture.request, {
        headers: { "IDEMPOTENCY-KEY": "outer-header-key" }
      })
    ).toThrow(/request-level Idempotency-Key/u);
    expect(rejectedFetch).not.toHaveBeenCalled();
  });

  it("rejects malformed, miscounted, reordered, or cross-linked batch envelopes", async () => {
    const fixture = channelRecordEventBatchFixture();
    const otherScope = { kind: "tenant", accountId: "acct/other" } as const;
    const cases: readonly { readonly name: string; readonly status: number; readonly body: unknown }[] = [
      { name: "unsupported HTTP status", status: 202, body: fixture.completed },
      { name: "HTTP status disagrees with completed outcome", status: 200, body: fixture.completed },
      { name: "unknown envelope field", status: 201, body: { ...fixture.completed, accepted: true } },
      { name: "aggregate arithmetic mismatch", status: 201, body: { ...fixture.completed, succeeded: 1 } },
      { name: "aggregate delivery mismatch", status: 201, body: { ...fixture.completed, deliveries: 0 } },
      {
        name: "noncontiguous result index",
        status: 201,
        body: { ...fixture.completed, results: [{ ...fixture.firstSuccess, index: 1 }, fixture.secondSuccess] }
      },
      {
        name: "item key does not echo request",
        status: 201,
        body: { ...fixture.completed, results: [{ ...fixture.firstSuccess, idempotencyKey: "other-key" }, fixture.secondSuccess] }
      },
      {
        name: "success item has an extra field",
        status: 201,
        body: { ...fixture.completed, results: [{ ...fixture.firstSuccess, accepted: true }, fixture.secondSuccess] }
      },
      {
        name: "failure item has an extra field",
        status: 207,
        body: { ...fixture.partial, results: [fixture.firstSuccess, { ...fixture.secondFailure, retryable: true }] }
      },
      {
        name: "event payload belongs to another request",
        status: 201,
        body: {
          ...fixture.completed,
          results: [
            { ...fixture.firstSuccess, event: { ...fixture.recordedEvent, payload: fixture.secondRequest.payload } },
            fixture.secondSuccess
          ]
        }
      },
      {
        name: "event schema binding belongs to another request",
        status: 201,
        body: {
          ...fixture.completed,
          results: [
            {
              ...fixture.firstSuccess,
              event: {
                ...fixture.recordedEvent,
                metadata: {
                  ...fixture.recordedEvent.metadata,
                  omegaWebhook: { ...fixture.recordedEvent.metadata.omegaWebhook, schemaVersion: 3 }
                }
              }
            },
            fixture.secondSuccess
          ]
        }
      },
      {
        name: "successful items have cross-linked scopes",
        status: 201,
        body: {
          ...fixture.completed,
          results: [
            fixture.firstSuccess,
            { ...fixture.secondSuccess, event: { ...fixture.secondEvent, scope: otherScope } }
          ]
        }
      },
      {
        name: "successful items reference the same event",
        status: 201,
        body: {
          ...fixture.completed,
          results: [
            fixture.firstSuccess,
            {
              ...fixture.secondSuccess,
              event: {
                ...fixture.secondEvent,
                id: fixture.recordedEvent.id,
                taskId: fixture.recordedEvent.id,
                dedupeKey: fixture.recordedEvent.dedupeKey
              }
            }
          ]
        }
      },
      {
        name: "delivery references another event",
        status: 201,
        body: {
          ...fixture.completed,
          results: [
            {
              ...fixture.firstSuccess,
              deliveries: [{ ...fixture.recordedDelivery, triggerEventId: fixture.secondEvent.id }]
            },
            fixture.secondSuccess
          ]
        }
      }
    ];

    for (const testCase of cases) {
      const { fn } = stubFetch({ status: testCase.status, body: testCase.body });
      const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(
        omega.channels.recordEvents(fixture.channelId, fixture.request),
        testCase.name
      ).rejects.toBeInstanceOf(OmegaResponseValidationError);
    }
  });

  it("auto-generates record and replay idempotency headers when their optional body keys are absent", async () => {
    const fixture = channelCapabilitiesFixture();
    const { idempotencyKey: _recordKey, ...recordRequest } = fixture.recordRequest;
    const { idempotencyKey: _replayKey, ...replayRequest } = fixture.replayRequest;
    const { fn, calls } = scriptedFetch([
      { status: 201, body: fixture.recorded },
      { status: 202, body: fixture.createdReplay }
    ]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await omega.channels.recordEvent(fixture.channelId, recordRequest);
    await omega.channels.createReplay(fixture.channelId, replayRequest);

    for (const { init } of calls) {
      expect((init.headers as Record<string, string>)["idempotency-key"]).toBeTruthy();
      expect(JSON.parse(String(init.body))).not.toHaveProperty("idempotencyKey");
    }
  });

  it("gives explicit record and replay idempotency options header precedence without rewriting bodies", async () => {
    const fixture = channelCapabilitiesFixture();
    const mismatch = { code: "validation", message: "Body idempotencyKey must match the Idempotency-Key header." };
    const { fn, calls } = scriptedFetch([
      { status: 400, body: mismatch },
      { status: 400, body: mismatch }
    ]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await expect(
      omega.channels.recordEvent(fixture.channelId, fixture.recordRequest, { idempotencyKey: "record-option-key" })
    ).rejects.toMatchObject({ status: 400, body: mismatch });
    await expect(
      omega.channels.createReplay(fixture.channelId, fixture.replayRequest, { idempotencyKey: "replay-option-key" })
    ).rejects.toMatchObject({ status: 400, body: mismatch });

    expect(
      calls.map(({ init }) => ({
        body: (JSON.parse(String(init.body)) as { idempotencyKey: string }).idempotencyKey,
        header: (init.headers as Record<string, string>)["idempotency-key"]
      }))
    ).toEqual([
      { body: "record-body-key", header: "record-option-key" },
      { body: "replay-body-key", header: "replay-option-key" }
    ]);
  });

  it("rejects malformed or cross-linked channel event schema envelopes", async () => {
    const fixture = channelCapabilitiesFixture();
    const otherScope = { kind: "tenant", accountId: "acct/other" } as const;
    const cases: readonly {
      readonly name: string;
      readonly body: unknown;
      readonly call: (client: OmegaClient) => PromiseLike<unknown>;
    }[] = [
      {
        name: "unknown envelope field",
        body: { ...fixture.schemas, cursor: "next" },
        call: (client) => client.channels.listEventSchemas(fixture.channelId)
      },
      {
        name: "invalid optional request id",
        body: { ...fixture.schemas, request_id: "" },
        call: (client) => client.channels.listEventSchemas(fixture.channelId)
      },
      {
        name: "wrong envelope channel",
        body: { ...fixture.schemas, channelId: "other" },
        call: (client) => client.channels.listEventSchemas(fixture.channelId)
      },
      {
        name: "mismatched schema count",
        body: { ...fixture.schemas, total: 2 },
        call: (client) => client.channels.listEventSchemas(fixture.channelId)
      },
      {
        name: "cross-linked schema channel",
        body: { ...fixture.schemas, items: [{ ...fixture.eventSchema, channelId: "other" }] },
        call: (client) => client.channels.listEventSchemas(fixture.channelId)
      },
      {
        name: "cross-linked schema scopes",
        body: {
          ...fixture.schemas,
          total: 2,
          items: [fixture.eventSchema, { ...fixture.eventSchema, id: "schema/2", version: 3, scope: otherScope }]
        },
        call: (client) => client.channels.listEventSchemas(fixture.channelId)
      },
      {
        name: "unsupported schema dialect",
        body: { ...fixture.schema, eventSchema: { ...fixture.eventSchema, dialect: "http://json-schema.org/draft-07/schema#" } },
        call: (client) => client.channels.getEventSchema(fixture.channelId, fixture.eventType, 2)
      },
      {
        name: "malformed schema digest",
        body: { ...fixture.schema, eventSchema: { ...fixture.eventSchema, digest: "A".repeat(64) } },
        call: (client) => client.channels.getEventSchema(fixture.channelId, fixture.eventType, 2)
      },
      {
        name: "wrong path event type",
        body: { ...fixture.schema, eventSchema: { ...fixture.eventSchema, eventType: "customer.deleted" } },
        call: (client) => client.channels.getEventSchema(fixture.channelId, fixture.eventType, 2)
      },
      {
        name: "create response schema differs from request",
        body: {
          ...fixture.createdSchema,
          eventSchema: { ...fixture.eventSchema, schema: { ...fixture.eventSchema.schema, additionalProperties: true } }
        },
        call: (client) => client.channels.createEventSchema(fixture.channelId, fixture.schemaRequest)
      },
      {
        name: "create status disagrees with duplicate",
        body: { ...fixture.createdSchema, duplicate: true },
        call: (client) => client.channels.createEventSchema(fixture.channelId, fixture.schemaRequest)
      }
    ];

    for (const testCase of cases) {
      const { fn } = stubFetch({ body: testCase.body });
      const client = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(testCase.call(client), testCase.name).rejects.toBeInstanceOf(OmegaResponseValidationError);
    }
  });

  it("rejects malformed or cross-linked recorded-event envelopes", async () => {
    const fixture = channelCapabilitiesFixture();
    const otherScope = { kind: "tenant", accountId: "acct/other" } as const;
    const cases: readonly { readonly name: string; readonly body: unknown }[] = [
      { name: "unknown envelope field", body: { ...fixture.recorded, accepted: true } },
      { name: "invalid optional request id", body: { ...fixture.recorded, request_id: null } },
      { name: "wrong envelope channel", body: { ...fixture.recorded, channelId: "other" } },
      { name: "cross-linked event scope", body: { ...fixture.recorded, event: { ...fixture.recordedEvent, scope: otherScope } } },
      { name: "cross-linked event channel", body: { ...fixture.recorded, event: { ...fixture.recordedEvent, channelId: "other" } } },
      {
        name: "malformed schema digest binding",
        body: {
          ...fixture.recorded,
          event: {
            ...fixture.recordedEvent,
            metadata: {
              ...fixture.recordedEvent.metadata,
              omegaWebhook: { ...fixture.recordedEvent.metadata.omegaWebhook, schemaDigest: "bad" }
            }
          }
        }
      },
      {
        name: "cross-linked delivery scope",
        body: { ...fixture.recorded, deliveries: [{ ...fixture.recordedDelivery, scope: otherScope }] }
      },
      {
        name: "cross-linked delivery channel",
        body: { ...fixture.recorded, deliveries: [{ ...fixture.recordedDelivery, channelId: "other" }] }
      },
      {
        name: "delivery references another event",
        body: { ...fixture.recorded, deliveries: [{ ...fixture.recordedDelivery, triggerEventId: "event/other" }] }
      },
      { name: "delivery total mismatch", body: { ...fixture.recorded, total: 0 } },
      {
        name: "delivery status count mismatch",
        body: { ...fixture.recorded, counts: { pending: 1, delivered: 0, deadLetter: 0 } }
      },
      {
        name: "unknown attempt field",
        body: {
          ...fixture.recorded,
          deliveries: [
            {
              ...fixture.recordedDelivery,
              attemptHistory: [{ ...fixture.recordedDelivery.attemptHistory[0], durationMs: 1 }]
            }
          ]
        }
      }
    ];

    for (const testCase of cases) {
      const { fn } = stubFetch({ status: 201, body: testCase.body });
      const client = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(
        client.channels.recordEvent(fixture.channelId, fixture.recordRequest),
        testCase.name
      ).rejects.toBeInstanceOf(OmegaResponseValidationError);
    }
  });

  it("rejects malformed or cross-linked channel replay receipts and delivery envelopes", async () => {
    const fixture = channelCapabilitiesFixture();
    const otherScope = { kind: "tenant", accountId: "acct/other" } as const;
    const cases: readonly {
      readonly name: string;
      readonly body: unknown;
      readonly call: (client: OmegaClient) => PromiseLike<unknown>;
    }[] = [
      {
        name: "receipt selected count disagrees with arrays",
        body: { ...fixture.replays, items: [{ ...fixture.replayReceipt, selected: 2 }] },
        call: (client) => client.channels.listReplays(fixture.channelId)
      },
      {
        name: "receipt arrays contain duplicate ids",
        body: {
          ...fixture.replays,
          items: [
            {
              ...fixture.replayReceipt,
              selected: 2,
              sourceEventIds: [fixture.recordedEvent.id, fixture.recordedEvent.id],
              replayEventIds: ["replay-event/1", "replay-event/2"]
            }
          ]
        },
        call: (client) => client.channels.listReplays(fixture.channelId)
      },
      {
        name: "receipt channel crosses envelope",
        body: { ...fixture.replays, items: [{ ...fixture.replayReceipt, channelId: "other" }] },
        call: (client) => client.channels.listReplays(fixture.channelId)
      },
      {
        name: "list receipt scopes disagree",
        body: {
          ...fixture.replays,
          total: 2,
          items: [fixture.replayReceipt, { ...fixture.replayReceipt, id: "replay/2", scope: otherScope }]
        },
        call: (client) => client.channels.listReplays(fixture.channelId)
      },
      {
        name: "get receipt id crosses path",
        body: { ...fixture.replay, replay: { ...fixture.replayReceipt, id: "replay/other" } },
        call: (client) => client.channels.getReplay(fixture.channelId, fixture.replayReceipt.id)
      },
      {
        name: "create event count mismatch",
        body: { ...fixture.createdReplay, totalEvents: 0 },
        call: (client) => client.channels.createReplay(fixture.channelId, fixture.replayRequest)
      },
      {
        name: "create delivery count mismatch",
        body: { ...fixture.createdReplay, totalDeliveries: 0 },
        call: (client) => client.channels.createReplay(fixture.channelId, fixture.replayRequest)
      },
      {
        name: "create status counts disagree with delivery",
        body: { ...fixture.createdReplay, counts: { pending: 0, delivered: 0, deadLetter: 1 } },
        call: (client) => client.channels.createReplay(fixture.channelId, fixture.replayRequest)
      },
      {
        name: "replay event scope crosses receipt",
        body: { ...fixture.createdReplay, events: [{ ...fixture.replayEvent, scope: otherScope }] },
        call: (client) => client.channels.createReplay(fixture.channelId, fixture.replayRequest)
      },
      {
        name: "replay event id crosses receipt array",
        body: { ...fixture.createdReplay, events: [{ ...fixture.replayEvent, id: "replay-event/other" }] },
        call: (client) => client.channels.createReplay(fixture.channelId, fixture.replayRequest)
      },
      {
        name: "replay source crosses receipt array",
        body: {
          ...fixture.createdReplay,
          events: [
            {
              ...fixture.replayEvent,
              metadata: {
                ...fixture.replayEvent.metadata,
                omegaReplay: { ...fixture.replayEvent.metadata.omegaReplay, sourceEventId: "event/other" }
              }
            }
          ]
        },
        call: (client) => client.channels.createReplay(fixture.channelId, fixture.replayRequest)
      },
      {
        name: "replay delivery scope crosses receipt",
        body: { ...fixture.createdReplay, deliveries: [{ ...fixture.replayDelivery, scope: otherScope }] },
        call: (client) => client.channels.createReplay(fixture.channelId, fixture.replayRequest)
      },
      {
        name: "replay delivery references another event",
        body: { ...fixture.createdReplay, deliveries: [{ ...fixture.replayDelivery, triggerEventId: "replay-event/other" }] },
        call: (client) => client.channels.createReplay(fixture.channelId, fixture.replayRequest)
      },
      {
        name: "unknown create envelope field",
        body: { ...fixture.createdReplay, cursor: "next" },
        call: (client) => client.channels.createReplay(fixture.channelId, fixture.replayRequest)
      },
      {
        name: "invalid create request id",
        body: { ...fixture.createdReplay, request_id: "" },
        call: (client) => client.channels.createReplay(fixture.channelId, fixture.replayRequest)
      }
    ];

    for (const testCase of cases) {
      const { fn } = stubFetch({ status: 202, body: testCase.body });
      const client = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(testCase.call(client), testCase.name).rejects.toBeInstanceOf(OmegaResponseValidationError);
    }
  });

  it("omega.channels tests a subscription without a body and generates or forwards idempotency", async () => {
    const body = channelTestSubscriptionResponse();
    const { fn, calls } = stubFetch({ status: 201, body });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await expect(
      omega.channels.testSubscription("slack alerts", "sub/1", { idempotencyKey: "subscription-probe-key" })
    ).resolves.toEqual(body);
    await expect(omega.channels.testSubscription("slack alerts", "sub/1")).resolves.toEqual(body);

    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe("https://api.omega.test/os/channels/slack%20alerts/subscriptions/sub%2F1/test");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.body).toBeUndefined();
    expect((calls[0]!.init.headers as Record<string, string>)["content-type"]).toBeUndefined();
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("subscription-probe-key");
    expect(calls[1]!.init.body).toBeUndefined();
    expect((calls[1]!.init.headers as Record<string, string>)["idempotency-key"]).toBeTruthy();
  });

  it("rejects malformed subscription-test success bodies", async () => {
    const valid = channelTestSubscriptionResponse();
    const cases: readonly { readonly name: string; readonly body: unknown }[] = [
      { name: "unsupported schema", body: { ...valid, schemaVersion: "os-channels/v2" } },
      { name: "false success flag", body: { ...valid, ok: false } },
      { name: "missing subscription id", body: { ...valid, subscriptionId: undefined } },
      { name: "invalid request id", body: { ...valid, request_id: "" } },
      { name: "unknown envelope field", body: { ...valid, probe: true } },
      { name: "malformed event", body: { ...valid, event: { ...valid.event, seq: -1 } } },
      { name: "wrong probe agent", body: { ...valid, event: { ...valid.event, agentId: "managed-agent" } } },
      { name: "wrong probe payload", body: { ...valid, event: { ...valid.event, payload: { ...valid.event.payload, probeId: "other" } } } },
      { name: "wrong endpoint binding", body: { ...valid, event: { ...valid.event, metadata: { ...valid.event.metadata, subscriptionId: "other" } } } },
      { name: "malformed delivery", body: { ...valid, delivery: { ...valid.delivery, status: "unknown" } } },
      { name: "wrong delivery event key", body: { ...valid, delivery: { ...valid.delivery, eventKey: valid.event.id } } }
    ];

    for (const testCase of cases) {
      const { fn } = stubFetch({ status: 201, body: testCase.body });
      const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(omega.channels.testSubscription("slack alerts", "sub/1"), testCase.name).rejects.toMatchObject({
        name: "OmegaResponseValidationError",
        method: "POST",
        path: "/os/channels/slack%20alerts/subscriptions/sub%2F1/test"
      });
    }
  });

  it("omega.channels lists scoped channel summaries", async () => {
    const body = channelListResponse();
    const { fn, calls } = stubFetch({ body });
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await expect(omega.channels.list()).resolves.toEqual(body);
    expect(body.channels[0]!.declarations).toEqual({ total: 4, activeAgents: 3, deployedAgents: 2 });
    expect(body.channels[1]).not.toHaveProperty("declarations");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.omega.test/os/channels");
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it("rejects malformed channel-list success bodies", async () => {
    const valid = channelListResponse();
    const first = valid.channels[0]!;
    const declarations = first.declarations!;
    const replaceFirst = (channel: unknown): unknown => ({
      ...valid,
      channels: [channel, valid.channels[1]]
    });
    const cases: readonly { readonly name: string; readonly body: unknown }[] = [
      { name: "unsupported schema", body: { ...valid, schemaVersion: "os-channels/v2" } },
      { name: "invalid generatedAt", body: { ...valid, generatedAt: "not-a-timestamp" } },
      { name: "mismatched total", body: { ...valid, total: 1 } },
      { name: "unknown top-level field", body: { ...valid, cursor: "next" } },
      { name: "negative event count", body: replaceFirst({ ...first, events: -1 }) },
      {
        name: "invalid scope",
        body: replaceFirst({ ...first, scope: { kind: "tenant", deploymentId: "default" } })
      },
      {
        name: "inconsistent subscription counts",
        body: replaceFirst({ ...first, subscriptions: { ...first.subscriptions, total: 3 } })
      },
      {
        name: "inconsistent delivery counts",
        body: replaceFirst({ ...first, deliveries: { ...first.deliveries, total: 4 } })
      },
      { name: "invalid declarations object", body: replaceFirst({ ...first, declarations: null }) },
      {
        name: "missing declaration count",
        body: replaceFirst({ ...first, declarations: { total: 4, activeAgents: 3 } })
      },
      {
        name: "unknown declaration field",
        body: replaceFirst({ ...first, declarations: { ...declarations, inactiveAgents: 1 } })
      },
      {
        name: "non-integer declaration count",
        body: replaceFirst({ ...first, declarations: { ...declarations, total: 3.5 } })
      },
      {
        name: "negative declaration count",
        body: replaceFirst({ ...first, declarations: { ...declarations, activeAgents: -1 } })
      },
      {
        name: "active declarations exceed total",
        body: replaceFirst({ ...first, declarations: { total: 2, activeAgents: 3, deployedAgents: 2 } })
      },
      {
        name: "deployed declarations exceed active",
        body: replaceFirst({ ...first, declarations: { total: 4, activeAgents: 2, deployedAgents: 3 } })
      },
      { name: "invalid optional timestamp", body: replaceFirst({ ...first, lastDeliveryAt: null }) },
      { name: "unknown summary field", body: replaceFirst({ ...first, status: "active" }) }
    ];

    for (const testCase of cases) {
      const { fn } = stubFetch({ body: testCase.body });
      const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(omega.channels.list(), testCase.name).rejects.toMatchObject({
        name: "OmegaResponseValidationError",
        method: "GET",
        path: "/os/channels"
      });
    }
  });

  it("omega.channels exposes managed-run lifecycle webhook helpers over the reserved channel", async () => {
    const { fn, calls } = channelOmniFetch();
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    expect(OMEGA_MANAGED_RUNS_CHANNEL_ID).toBe("managed-runs");
    expect(OMEGA_MANAGED_RUN_EVENT_TYPES).toContain("run.started");
    expect(OMEGA_MANAGED_RUN_EVENT_TYPES).toContain("artifact.created");
    expect(OMEGA_MANAGED_RUN_EVENT_TYPES).toContain("run.completed");
    expect(OMEGA_MANAGED_RUN_EVENT_TYPES).not.toContain("task.event");
    expect(OMEGA_MANAGED_TASK_EVENTS_CHANNEL_ID).toBe("managed-task-events");
    expect(OMEGA_MANAGED_TASK_EVENT_TYPES).toEqual(["task.event"]);

    await omega.channels.createManagedRunSubscription({
      idempotencyKey: "managed-run-subscription-create",
      url: "https://hooks.example.test/runs",
      eventTypes: ["run.started", "artifact.created", "run.completed"],
      signingSecret: "omega-managed-run-secret"
    });
    expect(calls[0]!.url).toBe("https://api.omega.test/os/channels/managed-runs/subscriptions");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      idempotencyKey: "managed-run-subscription-create",
      url: "https://hooks.example.test/runs",
      eventTypes: ["run.started", "artifact.created", "run.completed"],
      signingSecret: "omega-managed-run-secret"
    });

    await omega.channels.listManagedRunSubscriptions();
    expect(calls[1]!.url).toBe("https://api.omega.test/os/channels/managed-runs/subscriptions");

    await omega.channels.listManagedRunEvents({ agentId: "researcher" });
    expect(calls[2]!.url).toBe("https://api.omega.test/os/channels/managed-runs/events?agentId=researcher&limit=100");

    await omega.channels.getManagedRunEvent("workspace:conv-1:task-1:1:run.started:run");
    expect(calls[3]!.url).toBe("https://api.omega.test/os/channels/managed-runs/events/workspace%3Aconv-1%3Atask-1%3A1%3Arun.started%3Arun");

    await omega.channels.emitManagedRunEvent("workspace:conv-1:task-1:1:run.started:run", { subscriptionId: "sub-1" });
    expect(calls[4]!.url).toBe("https://api.omega.test/os/channels/managed-runs/events/workspace%3Aconv-1%3Atask-1%3A1%3Arun.started%3Arun/emit");
    expect(calls[4]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[4]!.init.body))).toEqual({ subscriptionId: "sub-1" });

    await omega.channels.managedRunDeliveries("workspace:conv-1:task-1:1:run.started:run");
    expect(calls[5]!.url).toBe("https://api.omega.test/os/channels/managed-runs/events/workspace%3Aconv-1%3Atask-1%3A1%3Arun.started%3Arun/deliveries?limit=100");

    await omega.channels.redriveManagedRunDelivery("workspace:conv-1:task-1:1:run.started:run", "del-1");
    expect(calls[6]!.url).toBe("https://api.omega.test/os/channels/managed-runs/events/workspace%3Aconv-1%3Atask-1%3A1%3Arun.started%3Arun/deliveries/del-1/redrive");
    expect(calls[6]!.init.method).toBe("POST");
  });

  it("omega.channels exposes managed task event reads and re-emission over the reserved channel", async () => {
    const { fn, calls } = channelOmniFetch();
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await omega.channels.listManagedTaskEvents({ agentId: "researcher" });
    await omega.channels.exportManagedTaskEvents({ limit: 25 });
    await omega.channels.reemitManagedTaskEvent("task/event/1", { subscriptionId: "sub/1" });

    expect(calls[0]!.url).toBe(
      "https://api.omega.test/os/channels/managed-task-events/events?agentId=researcher&limit=100"
    );
    expect(calls[1]!.url).toBe(
      "https://api.omega.test/os/channels/managed-task-events/event-export?limit=25"
    );
    expect(calls[2]!.url).toBe(
      "https://api.omega.test/os/channels/managed-task-events/events/task%2Fevent%2F1/re-emit"
    );
    expect(calls[2]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ subscriptionId: "sub/1" });
  });

  it("accepts audit-shaped receipts on strict channel envelopes without confusing replay receipts", async () => {
    const auditReceipt = {
      auditEntryId: "audit-channel-1",
      hash: "channel-audit-hash",
      previousHash: "previous-channel-audit-hash",
      recordedAt: "2026-07-10T00:00:00.000Z"
    } as const;
    const capabilities = channelCapabilitiesFixture();
    const probe = channelTestSubscriptionResponse();
    const { fn } = scriptedFetch([
      { body: { ...channelListResponse(), receipt: auditReceipt } },
      { body: { ...capabilities.schemas, receipt: auditReceipt } },
      { status: 201, body: { ...probe, receipt: auditReceipt } },
      {
        body: {
          ...channelOmniResponse(),
          receipt: auditReceipt,
          page: { limit: 100, hasMore: true, nextCursor: "ocpc1.events-next" }
        }
      },
      {
        body: {
          ...channelOmniResponse(),
          receipt: auditReceipt,
          page: { limit: 100, hasMore: false }
        }
      },
      { status: 201, body: capabilities.createdReplay }
    ]);
    const client = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await expect(client.channels.list()).resolves.toMatchObject({ receipt: auditReceipt });
    await expect(client.channels.listEventSchemas(capabilities.channelId)).resolves.toMatchObject({
      receipt: auditReceipt
    });
    await expect(client.channels.testSubscription(probe.channelId, probe.subscriptionId)).resolves.toMatchObject({
      receipt: auditReceipt
    });
    await expect(client.channels.listEvents(probe.channelId)).resolves.toMatchObject({
      receipt: auditReceipt,
      page: { hasMore: true, nextCursor: "ocpc1.events-next" }
    });
    await expect(client.channels.listDeliveries(probe.channelId, probe.event.dedupeKey)).resolves.toMatchObject({
      receipt: auditReceipt,
      page: { hasMore: false }
    });
    await expect(client.channels.createReplay(capabilities.channelId, capabilities.replayRequest)).resolves.toMatchObject({
      receipt: { id: capabilities.replayReceipt.id }
    });
  });

  it("rejects malformed 2xx bodies from every generic channel route", async () => {
    const alerts = channelAlertsFixture("inbox");
    const operations: readonly ((client: OmegaClient) => PromiseLike<unknown>)[] = [
      (client) => client.channels.list(),
      (client) => client.channels.submitEvent("inbox", { agentId: "support", providerEventId: "evt-1" }),
      (client) => client.channels.listEvents("inbox"),
      (client) => client.channels.getEvent("inbox", "evt-1"),
      (client) => client.channels.listEventSchemas("inbox"),
      (client) => client.channels.createEventSchema("inbox", { eventType: "customer.updated", version: 1, schema: {} }),
      (client) => client.channels.getEventSchema("inbox", "customer.updated", 1),
      (client) => client.channels.recordEvent("inbox", { eventType: "customer.updated", schemaVersion: 1, payload: {} }),
      (client) => client.channels.recordEvents("inbox", {
        events: [{ idempotencyKey: "batch-item-1", eventType: "customer.updated", schemaVersion: 1, payload: {} }]
      }),
      (client) => client.channels.listReplays("inbox"),
      (client) => client.channels.createReplay("inbox", {
        from: "2026-07-09T00:00:00.000Z",
        to: "2026-07-09T01:00:00.000Z",
        subscriptionId: "sub-1"
      }),
      (client) => client.channels.getReplay("inbox", "replay-1"),
      (client) => client.channels.emitEvent("inbox", "evt-1"),
      (client) => client.channels.listDeliveries("inbox", "evt-1"),
      (client) => client.channels.redriveDelivery("inbox", "evt-1", "delivery-1"),
      (client) => client.channels.listAlertPolicies("inbox"),
      (client) => client.channels.createAlertPolicy("inbox", alerts.policyInput),
      (client) => client.channels.getAlertPolicy("inbox", alerts.policy.id),
      (client) => client.channels.disableAlertPolicy("inbox", alerts.policy.id),
      (client) => client.channels.listIncidents("inbox"),
      (client) => client.channels.getIncident("inbox", alerts.incident.id),
      (client) => client.channels.acknowledgeIncident("inbox", alerts.incident.id, {}),
      (client) => client.channels.resolveIncident("inbox", alerts.incident.id, { resolution: "fixed" }),
      (client) => client.channels.listIncidentNotifications("inbox", alerts.incident.id),
      (client) => client.channels.listSubscriptions("inbox"),
      (client) => client.channels.createSubscription("inbox", {
        idempotencyKey: "subscription-malformed-response",
        url: "https://hooks.example.test/inbox"
      }),
      (client) => client.channels.getSubscription("inbox", "sub-1"),
      (client) => client.channels.testSubscription("inbox", "sub-1"),
      (client) => client.channels.rotateSubscriptionSecret("inbox", "sub-1", { signingSecret: "omega-signing-secret" }),
      (client) => client.channels.deleteSubscription("inbox", "sub-1")
    ];

    for (const operation of operations) {
      const { fn } = stubFetch({ body: { schemaVersion: "os-channels/v1", ok: true } });
      const client = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(operation(client)).rejects.toBeInstanceOf(OmegaResponseValidationError);
    }
  });

  it("rejects a plaintext HTTP webhook subscription response", async () => {
    const body = channelOmniResponse();
    const { fn } = stubFetch({
      body: {
        ...body,
        subscription: { ...body.subscription, url: "http://hooks.example.test/inbox" }
      }
    });
    const client = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await expect(client.channels.getSubscription("inbox", "sub-1")).rejects.toMatchObject({
      name: "OmegaResponseValidationError",
      path: "/os/channels/inbox/subscriptions/sub-1"
    });
  });

  it("interpolates + encodes id segments and appends query strings", async () => {
    const { fn, calls } = stubFetch();
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    await omega.runs.get("conv/with space");
    expect(calls[0]!.url).toBe("https://api.omega.test/workspace/conversations/conv%2Fwith%20space");
    await omega.usage.list("acct_1", { period: "month" });
    expect(calls[1]!.url).toBe("https://api.omega.test/billing/accounts/acct_1/usage?period=month");
  });

  it("runs.stream preserves the legacy AbortSignal signature and returns the raw response", async () => {
    const { fn, calls } = stubFetch();
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    const controller = new AbortController();
    const res = await omega.runs.stream("conv_1", controller.signal);
    expect(res).toBeInstanceOf(Response);
    expect((calls[0]!.init.headers as Record<string, string>)["accept"]).toBe("text/event-stream");
    expect(calls[0]!.init.signal).toBe(controller.signal);
    expectTypeOf(omega.runs.stream("conv_1", controller.signal)).toEqualTypeOf<Promise<Response>>();
  });

  it("runs.stream sends the canonical Last-Event-ID header without leaking the cursor into the encoded URL", async () => {
    const { fn, calls } = stubFetch();
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    const options = { after: 42 } satisfies OmegaRunStreamOptions;
    await omega.runs.stream("conv/with space", options);

    expect(calls[0]!.url).toBe("https://api.omega.test/workspace/conversations/conv%2Fwith%20space/events");
    expect(calls[0]!.url).not.toContain("after");
    expect((calls[0]!.init.headers as Record<string, string>)["last-event-id"]).toBe("42");
    expectTypeOf(omega.runs.stream("conv_1", options)).toEqualTypeOf<Promise<Response>>();
  });

  it("runs.stream rejects invalid or obsolete cursors before fetch", () => {
    const fetch = vi.fn(async () => new Response()) as unknown as typeof globalThis.fetch;
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch });
    for (const after of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => omega.runs.stream("conv_1", { after })).toThrow(/safe non-negative integer/u);
    }
    expect(() =>
      omega.runs.stream("conv_1", { afterSeq: 1 } as unknown as OmegaRunStreamOptions)
    ).toThrow(/afterSeq/u);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("runs.streamEvents exposes the complete typed workspace event taxonomy and durable ids", async () => {
    const fixture = workspaceEventFixture();
    const body = fixture.events
      .map((event) =>
        workspaceSseFrame(
          event,
          event.type === "message_delta" || event.type === "activity_output" ? undefined : event.seq
        )
      )
      .join("");
    const { fn, calls } = streamingFetch(() => byteStreamResponse([body]));
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    const iterable = omega.runs.streamEvents(fixture.conversationId, { after: 0 });
    expectTypeOf(iterable).toEqualTypeOf<AsyncIterable<OmegaRunStreamFrame>>();
    type ExpectedType =
      | "message_delta"
      | "message_complete"
      | "activity"
      | "activity_output"
      | "receipt"
      | "artifact"
      | "memory_write"
      | "cost"
      | "approval_request"
      | "approval_resolved"
      | "status"
      | "error"
      | "done";
    expectTypeOf<WorkspaceEventType>().toEqualTypeOf<ExpectedType>();

    const frames = await collectRunStream(iterable);
    expect(frames.map(({ event }) => event.type)).toEqual(fixture.events.map(({ type }) => type));
    expect(frames[0]).toEqual({ event: fixture.events[0] });
    expect(frames[3]).toEqual({ event: fixture.events[3] });
    expect(frames[1]).toMatchObject({ id: 1, event: { type: "message_complete", seq: 1 } });
    expect(calls).toHaveLength(1);
    expect((calls[0]!.init.headers as Record<string, string>)["last-event-id"]).toBe("0");
  });

  it("parses split UTF-8 SSE frames across CRLF and LF chunk boundaries", async () => {
    const fixture = workspaceEventFixture();
    const event = { ...fixture.events[11], message: "reported caf\u00e9" } satisfies WorkspaceEvent;
    const encoded = new TextEncoder().encode(workspaceSseFrame(event, event.seq, "\r\n"));
    const chunks = [
      encoded.slice(0, 1),
      encoded.slice(1, 17),
      encoded.slice(17, encoded.length - 3),
      encoded.slice(encoded.length - 3, encoded.length - 1),
      encoded.slice(encoded.length - 1)
    ];
    const { fn } = streamingFetch(() => byteStreamResponse(chunks));
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await expect(collectRunStream(omega.runs.streamEvents(fixture.conversationId))).resolves.toEqual([
      { id: event.seq, event }
    ]);
  });

  it("joins multiline data fields before strict JSON validation", async () => {
    const fixture = workspaceEventFixture();
    const event = fixture.events[11];
    const data = JSON.stringify(event, null, 2)
      .split("\n")
      .map((line) => `data: ${line}`)
      .join("\r\n");
    const frame = `id: ${event.seq}\r\nevent: ${event.type}\r\n${data}\r\n\r\n`;
    const { fn } = streamingFetch(() => byteStreamResponse([frame]));
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await expect(collectRunStream(omega.runs.streamEvents(fixture.conversationId))).resolves.toEqual([
      { id: event.seq, event }
    ]);
  });

  it("rejects malformed JSON, schemas, frame names, and durable or ephemeral id violations", async () => {
    const fixture = workspaceEventFixture();
    const durable = fixture.events[11];
    const ephemeral = fixture.events[0];
    const cases: readonly { readonly name: string; readonly frame: string }[] = [
      { name: "invalid JSON", frame: `id: 11\nevent: done\ndata: {bad}\n\n` },
      {
        name: "unsupported schema",
        frame: workspaceSseFrame({ ...durable, schemaVersion: "omega-workspace/v2" } as unknown as WorkspaceEvent, durable.seq)
      },
      {
        name: "extra event field",
        frame: `id: ${durable.seq}\nevent: ${durable.type}\ndata: ${JSON.stringify({ ...durable, extra: true })}\n\n`
      },
      {
        name: "event name mismatch",
        frame: `id: ${durable.seq}\nevent: status\ndata: ${JSON.stringify(durable)}\n\n`
      },
      { name: "durable frame without id", frame: workspaceSseFrame(durable) },
      { name: "durable id mismatch", frame: workspaceSseFrame(durable, durable.seq + 1) },
      { name: "ephemeral frame with id", frame: workspaceSseFrame(ephemeral, ephemeral.seq) }
    ];

    for (const testCase of cases) {
      const { fn } = streamingFetch(() => byteStreamResponse([testCase.frame]));
      const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
      await expect(
        collectRunStream(omega.runs.streamEvents(fixture.conversationId)),
        testCase.name
      ).rejects.toBeInstanceOf(OmegaResponseValidationError);
    }
  });

  it("runs.streamEvents rejects one non-2xx response without retrying or parsing it as data", async () => {
    const { fn, calls } = streamingFetch(
      () => new Response(JSON.stringify({ message: "stream unavailable" }), { status: 503, headers: { "content-type": "application/json" } })
    );
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn, maxRetries: 4 });

    await expect(collectRunStream(omega.runs.streamEvents("conv_1"))).rejects.toMatchObject({
      name: "OmegaApiError",
      status: 503,
      message: "stream unavailable"
    });
    expect(calls).toHaveLength(1);
  });

  it("runs.streamEvents propagates abort and does not reconnect after a partial response", async () => {
    const fixture = workspaceEventFixture();
    const event = fixture.events[1];
    const { fn, calls } = streamingFetch(() =>
      byteStreamResponse([workspaceSseFrame(event, event.seq)], { close: false })
    );
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    const controller = new AbortController();
    const iterator = omega.runs.streamEvents(fixture.conversationId, { signal: controller.signal })[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toEqual({ done: false, value: { id: event.seq, event } });
    const pending = iterator.next();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toHaveLength(1);
  });

  it("omits the Authorization header when no key is configured", async () => {
    const { fn, calls } = stubFetch();
    const omega = new OmegaClient({ baseUrl: "https://api.omega.test", fetch: fn });
    await omega.agents.list();
    expect((calls[0]!.init.headers as Record<string, string>)["authorization"]).toBeUndefined();
  });

  it("throws a typed OmegaApiError on a non-2xx response", async () => {
    const { fn } = stubFetch({ status: 401, body: { code: "unauthorized", message: "API key required" } });
    const omega = new OmegaClient({ apiKey: "bad", baseUrl: "https://api.omega.test", fetch: fn });
    let caught: unknown;
    try {
      await omega.agents.list();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OmegaApiError);
    expect(isOmegaApiError(caught, 401)).toBe(true);
    expect(isOmegaApiError(caught, 500)).toBe(false);
    expect((caught as OmegaApiError).status).toBe(401);
    expect((caught as OmegaApiError).message).toBe("API key required");
    expect((caught as OmegaApiError).path).toBe("/os/agents");
    expect((caught as OmegaApiError).body).toEqual({ code: "unauthorized", message: "API key required" });
  });
});

describe("OmegaClient guest + auth surface (live calls against a stub fetch)", () => {
  it("guest.capabilities GETs /guest/capabilities without authorization", async () => {
    const { fn, calls } = stubFetch({
      body: {
        schemaVersion: "omega-guest-capabilities/v1",
        guestSessionsAvailable: false,
        accountAuthAvailable: true
      }
    });
    const omega = new OmegaClient({ apiKey: "configured-key", baseUrl: "https://api.omega.test", fetch: fn });

    await expect(omega.guest.capabilities()).resolves.toEqual({
      schemaVersion: "omega-guest-capabilities/v1",
      guestSessionsAvailable: false,
      accountAuthAvailable: true
    });
    expect(calls[0]!.url).toBe("https://api.omega.test/guest/capabilities");
    expect(calls[0]!.init.method).toBe("GET");
    expect((calls[0]!.init.headers as Record<string, string>)["authorization"]).toBeUndefined();
  });

  it("guest.session POSTs /guest/session and ADOPTS the minted guest token as the bearer", async () => {
    const { fn, calls } = stubFetch({
      status: 201,
      body: { guestToken: "omega_guest_abc", guestAccountId: "gacct_1", quota: { limit: 2, used: 0 }, expiresAt: "2099-01-01T00:00:00.000Z" }
    });
    const omega = new OmegaClient({ baseUrl: "https://api.omega.test", fetch: fn });
    const session = await omega.guest.session();
    expect(session.guestToken).toBe("omega_guest_abc");
    expect(calls[0]!.url).toBe("https://api.omega.test/guest/session");
    expect(calls[0]!.init.method).toBe("POST");
    // The minted token is now the client bearer — a subsequent run goes AS the guest.
    expect(omega.currentBearer()).toBe("omega_guest_abc");
    await omega.runs.create({ input: "hi" });
    expect((calls[1]!.init.headers as Record<string, string>)["authorization"]).toBe("Bearer omega_guest_abc");
  });

  it("guest.session({ adopt: false }) does NOT change the bearer", async () => {
    const { fn } = stubFetch({ status: 201, body: { guestToken: "omega_guest_x", guestAccountId: "gacct_9", quota: { limit: 2, used: 0 }, expiresAt: "z" } });
    const omega = new OmegaClient({ apiKey: "admin-key", baseUrl: "https://api.omega.test", fetch: fn });
    await omega.guest.session({ adopt: false });
    expect(omega.currentBearer()).toBe("admin-key");
  });

  it("guest.claim POSTs /guest/claim with the guestToken in the body", async () => {
    const { fn, calls } = stubFetch({ body: { claimed: 2, accountId: "acc_1" } });
    const omega = new OmegaClient({ apiKey: "sess", baseUrl: "https://api.omega.test", fetch: fn });
    const result = await omega.guest.claim({ guestToken: "omega_guest_abc" });
    expect(result).toEqual({ claimed: 2, accountId: "acc_1" });
    expect(calls[0]!.url).toBe("https://api.omega.test/guest/claim");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ guestToken: "omega_guest_abc" });
  });

  it("auth.start POSTs /auth/start unauthenticated and returns the dev code", async () => {
    const { fn, calls } = stubFetch({ body: { exists: false, next: "otp", devCode: "123456" } });
    const omega = new OmegaClient({ baseUrl: "https://api.omega.test", fetch: fn });
    const started = await omega.auth.start({ email: "dev@corp.co" });
    expect(started.devCode).toBe("123456");
    expect(calls[0]!.url).toBe("https://api.omega.test/auth/start");
    expect((calls[0]!.init.headers as Record<string, string>)["authorization"]).toBeUndefined();
  });

  it("auth.verifyEmailCode ADOPTS the returned session token as the bearer", async () => {
    const { fn } = stubFetch({ body: { account: { id: "acc_1", email: "dev@corp.co", createdAt: "z" }, session: { token: "sess_tok", accountId: "acc_1", createdAt: "z", expiresAt: "z" } } });
    const omega = new OmegaClient({ baseUrl: "https://api.omega.test", fetch: fn });
    await omega.auth.verifyEmailCode({ email: "dev@corp.co", code: "123456" });
    expect(omega.currentBearer()).toBe("sess_tok");
  });

  it("auth.providers GETs /auth/providers unauthenticated", async () => {
    const { fn, calls } = stubFetch({ body: { providers: [{ id: "google", label: "Google" }] } });
    const omega = new OmegaClient({ baseUrl: "https://api.omega.test", fetch: fn });
    const { providers } = await omega.auth.providers();
    expect(providers[0]!.id).toBe("google");
    expect((calls[0]!.init.headers as Record<string, string>)["authorization"]).toBeUndefined();
  });

  it("auth.oauthStartUrl builds the browser-navigable authorize URL (no request)", () => {
    const { fn, calls } = stubFetch();
    const omega = new OmegaClient({ baseUrl: "https://api.omega.test", fetch: fn });
    expect(omega.auth.oauthStartUrl("google")).toBe("https://api.omega.test/auth/oauth/google/start");
    expect(calls).toHaveLength(0); // pure URL builder — fires nothing
  });

  it("auth.logout clears the adopted bearer", async () => {
    const { fn } = stubFetch({ body: { ok: true } });
    const omega = new OmegaClient({ baseUrl: "https://api.omega.test", fetch: fn });
    omega.useBearer("sess_tok");
    await omega.auth.logout();
    expect(omega.currentBearer()).toBeUndefined();
  });

  it("auth.passkey.* is a typed stub that rejects with an honest 404 (no backend yet)", async () => {
    const { fn, calls } = stubFetch();
    const omega = new OmegaClient({ baseUrl: "https://api.omega.test", fetch: fn });
    let caught: unknown;
    try {
      await omega.auth.passkey.registerStart();
    } catch (err) {
      caught = err;
    }
    expect(isOmegaApiError(caught, 404)).toBe(true);
    await expect(omega.auth.passkey.authenticateStart()).rejects.toBeInstanceOf(OmegaApiError);
    expect(calls).toHaveLength(0); // it never hits the network — the route does not exist yet
  });
});

describe("the killer flow — lossless guest→account claim in ~4 lines (scripted server)", () => {
  /** A routing stub: maps `METHOD path` to a canned response, and records the bearer each call presented. */
  function scriptedServer() {
    const conversations: { id: string; owner: string }[] = [];
    const seen: { route: string; bearer: string | undefined }[] = [];
    let guestUsed = 0;
    const fn = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = (init?.method ?? "GET").toUpperCase();
      const route = `${method} ${u.pathname}`;
      const bearer = (init?.headers as Record<string, string> | undefined)?.["authorization"]?.replace(/^Bearer /, "");
      seen.push({ route, bearer });
      const ok = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      switch (route) {
        case "POST /guest/session":
          // Mint on first call; idempotent re-resolve (same used) if the guest bearer is presented.
          return ok(bearer === "omega_guest_TT" ? 200 : 201, {
            guestToken: "omega_guest_TT",
            guestAccountId: "gacct_T",
            quota: { limit: 2, used: guestUsed },
            expiresAt: "2099-01-01T00:00:00.000Z"
          });
        case "POST /workspace/conversations": {
          // A guest turn: stamp the conversation onto the guest account + count the free question.
          const id = `conv_${conversations.length + 1}`;
          conversations.push({ id, owner: bearer === "omega_guest_TT" ? "gacct_T" : "acc_R" });
          guestUsed += 1;
          return ok(201, { conversation: { id } });
        }
        case "POST /auth/start":
          return ok(200, { exists: false, next: "otp", devCode: "999111" });
        case "POST /auth/email/verify":
          return ok(200, { account: { id: "acc_R", email: "dev@corp.co", createdAt: "z" }, session: { token: "sess_R", accountId: "acc_R", createdAt: "z", expiresAt: "z" } });
        case "POST /guest/claim": {
          // Reparent every gacct_T conversation onto the real account resolved from the session bearer.
          let claimed = 0;
          for (const c of conversations) {
            if (c.owner === "gacct_T") { c.owner = "acc_R"; claimed += 1; }
          }
          return ok(200, { claimed, accountId: bearer === "sess_R" ? "acc_R" : "acc_?" });
        }
        case "GET /auth/me":
          return ok(200, {
            account: { id: "acc_R", email: "dev@corp.co", createdAt: "z" },
            orgs: [],
            consoleAccess: { canUseConsole: false },
            // Test-only projection so the assertion can see what the account now owns.
            conversations: conversations.filter((c) => c.owner === "acc_R").map((c) => c.id)
          });
        default:
          return ok(404, { message: `no stub for ${route}` });
      }
    });
    return { fn: fn as unknown as typeof fetch, seen };
  }

  it("mint guest → 2 turns → verify OTP → claim → the account owns both conversations", async () => {
    const { fn, seen } = scriptedServer();
    const omega = new OmegaClient({ baseUrl: "https://api.omega.test", fetch: fn });

    // ~4 lines: mint a guest, run two turns as the guest, upgrade in place, claim the chat.
    const { guestToken } = await omega.guest.session();
    await omega.runs.create({ input: "first question" });
    await omega.runs.create({ input: "second question" });
    const { devCode } = await omega.auth.start({ email: "dev@corp.co" });
    await omega.auth.verifyEmailCode({ email: "dev@corp.co", code: devCode! });
    const claim = await omega.guest.claim({ guestToken });

    expect(claim).toEqual({ claimed: 2, accountId: "acc_R" });

    // The two turns ran under the GUEST bearer; the claim ran under the ADOPTED account session.
    const turns = seen.filter((s) => s.route === "POST /workspace/conversations");
    expect(turns.map((t) => t.bearer)).toEqual(["omega_guest_TT", "omega_guest_TT"]);
    expect(seen.find((s) => s.route === "POST /guest/claim")!.bearer).toBe("sess_R");

    // auth.me now shows the account owns both conversations — "that chat followed you in".
    const me = await omega.auth.me<{ conversations: string[] }>();
    expect(me.conversations.sort()).toEqual(["conv_1", "conv_2"]);
  });
});

// ── The verifiable receipt spine (BET #5): request id + receipt + .withResponse() + retries + idempotency ──

/** A scripted fetch that returns queued responses in order (so a retry can see a different status). */
function scriptedFetch(responses: { status?: number; body?: unknown; headers?: Record<string, string> }[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  let index = 0;
  const fn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const spec = responses[Math.min(index, responses.length - 1)]!;
    index += 1;
    return new Response(spec.body === undefined ? JSON.stringify({ ok: true }) : JSON.stringify(spec.body), {
      status: spec.status ?? 200,
      headers: { "content-type": "application/json", ...(spec.headers ?? {}) }
    });
  });
  return { fn: fn as unknown as typeof fetch, calls, callCount: () => index };
}

describe("OmegaClient .withResponse() — request id + receipt tiered access", () => {
  it("exposes the X-Omega-Request-Id header and hash-chained receipt via .withResponse()", async () => {
    const { fn } = scriptedFetch([
      {
        status: 201,
        body: { conversation: { id: "conv_1" }, request_id: "req_body", receipt: { auditEntryId: "audit-000000000001-abc", hash: "deadbeef", previousHash: null, recordedAt: "2026-07-06T00:00:00.000Z" } },
        headers: { "x-omega-request-id": "req_header", "x-omega-receipt": "audit-000000000001-abc" }
      }
    ]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    const { data, requestId, receipt, response, replayed } = await omega.runs
      .create<{ conversation: { id: string } }>({ input: "hi" })
      .withResponse();
    expect(data.conversation.id).toBe("conv_1");
    expect(requestId).toBe("req_header"); // header wins over the body field
    expect(receipt).toEqual({ auditEntryId: "audit-000000000001-abc", hash: "deadbeef", previousHash: null, recordedAt: "2026-07-06T00:00:00.000Z" });
    expect(response).toBeInstanceOf(Response);
    expect(replayed).toBe(false);
  });

  it("awaiting the method directly still yields just the typed data (runs at most once)", async () => {
    const { fn, callCount } = scriptedFetch([{ body: { value: 42 } }]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    const promise = omega.runs.get<{ value: number }>("conv_1");
    const data = await promise;
    const envelope = await promise.withResponse(); // second access reuses the single underlying request
    expect(data.value).toBe(42);
    expect(envelope.data.value).toBe(42);
    expect(callCount()).toBe(1);
  });

  it("falls back to the request_id in the JSON envelope when no header is present", async () => {
    const { fn } = scriptedFetch([{ body: { ok: true, request_id: "req_from_body" } }]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    const { requestId } = await omega.agents.list().withResponse();
    expect(requestId).toBe("req_from_body");
  });

  it("carries the requestId + receipt on a typed OmegaApiError", async () => {
    const { fn } = scriptedFetch([
      {
        status: 403,
        body: { error: "forbidden", message: "denied", receipt: { auditEntryId: "audit-deny-1" } },
        headers: { "x-omega-request-id": "req_err", "x-omega-receipt": "audit-deny-1" }
      }
    ]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    let caught: unknown;
    try {
      await omega.agents.list();
    } catch (err) {
      caught = err;
    }
    expect(isOmegaApiError(caught, 403)).toBe(true);
    expect((caught as OmegaApiError).requestId).toBe("req_err");
    expect((caught as OmegaApiError).receipt).toEqual({ auditEntryId: "audit-deny-1" });
    expect((caught as OmegaApiError).message).toBe("denied");
  });
});

describe("OmegaClient auto-idempotency on mutations", () => {
  it("keeps the caller Idempotency-Key for workspace run reconciliation without retrying creation", async () => {
    const { fn, calls } = scriptedFetch([
      { status: 503, body: { error: "busy", message: "run creation outcome is unknown" } },
      { status: 201, body: { conversation: { id: "conv_duplicate" } } }
    ]);
    const omega = new OmegaClient({
      apiKey: "k",
      baseUrl: "https://api.omega.test",
      fetch: fn,
      maxRetries: 2
    });

    await expect(
      omega.runs.create({ input: "hi" }, { idempotencyKey: "workspace-run-key", maxRetries: 7 })
    ).rejects.toBeInstanceOf(OmegaApiError);

    expect(calls).toHaveLength(1);
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("workspace-run-key");
  });

  it("auto-generates an Idempotency-Key when a mutation caller omits one", async () => {
    const { fn, calls } = scriptedFetch([{ status: 201, body: { ok: true } }]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    await omega.runs.create({ input: "hi" });
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBeTruthy();
  });

  it("retries durable workspace steering with one stable key and body", async () => {
    const { fn, calls } = scriptedFetch([
      { status: 503, body: { error: "busy", message: "follow-up response unavailable" } },
      {
        status: 200,
        body: {
          message: {
            id: "msg_follow_up",
            conversationId: "conv_1",
            role: "user",
            text: "continue",
            at: "2026-07-14T00:00:00.000Z"
          },
          duplicate: true
        }
      }
    ]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn, maxRetries: 1 });

    await expect(omega.runs.steer("conv_1", { input: "continue" })).resolves.toMatchObject({ duplicate: true });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.init.body).toBe(calls[1]!.init.body);
    expect(calls.map(({ init }) => (init.headers as Record<string, string>)["idempotency-key"]))
      .toEqual([expect.any(String), expect.any(String)]);
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"])
      .toBe((calls[1]!.init.headers as Record<string, string>)["idempotency-key"]);
  });

  it("passes the per-message send mode through the steering body unchanged", async () => {
    const { fn, calls } = scriptedFetch([
      {
        status: 200,
        body: {
          message: { id: "msg_chat", conversationId: "conv_1", role: "user", text: "cheap", at: "2026-08-07T00:00:00.000Z" },
          duplicate: false
        }
      },
      {
        status: 200,
        body: {
          message: { id: "msg_team", conversationId: "conv_1", role: "user", text: "team", at: "2026-08-07T00:00:01.000Z" },
          duplicate: false
        }
      },
      {
        status: 200,
        body: {
          message: { id: "msg_default", conversationId: "conv_1", role: "user", text: "default", at: "2026-08-07T00:00:02.000Z" },
          duplicate: false
        }
      }
    ]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await omega.runs.steer("conv_1", { input: "answer cheaply", mode: "chat" });
    await omega.runs.steer("conv_1", { input: "fan this out across the three services", mode: "society" });
    await omega.runs.steer("conv_1", { input: "governed default" });

    // The wire field is `mode` on POST /workspace/conversations/{id}/messages, which accepts "chat" | "society".
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ input: "answer cheaply", mode: "chat" });
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ input: "fan this out across the three services", mode: "society" });
    // Omitted stays omitted: the server applies the governed agent-goal default, never a client-invented mode.
    const defaulted = JSON.parse(String(calls[2]!.init.body)) as Record<string, unknown>;
    expect(defaulted).toEqual({ input: "governed default" });
    expect("mode" in defaulted).toBe(false);
  });

  it("validates no send mode locally — an out-of-union value rides to the server's fail-closed refusal", async () => {
    const refusal = { error: { code: "validation", message: "unknown send mode" } };
    const { fn, calls } = scriptedFetch([{ status: 400, body: refusal }]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });

    await expect(omega.runs.steer("conv_1", { input: "hi", mode: "party" as "chat" })).rejects.toMatchObject({
      status: 400,
      body: refusal
    });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ input: "hi", mode: "party" });
  });

  it("does NOT attach an Idempotency-Key to a GET", async () => {
    const { fn, calls } = scriptedFetch([{ body: { agents: [] } }]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    await omega.agents.list();
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBeUndefined();
  });

  it("never sends generated or caller-smuggled idempotency keys for /auth/keys mutations", async () => {
    const { fn, calls } = scriptedFetch([{ body: { ok: true } }, { body: { ok: true } }, { body: { ok: true } }]);
    const unsafeOptions = {
      idempotencyKey: "wrong-option-key",
      maxRetries: 7,
      timeout: 1000,
      headers: {
        "Idempotency-Key": "wrong-header-key",
        "X-Request-Source": "keys-test"
      }
    } as const;
    const omega = new OmegaClient({
      apiKey: "k",
      baseUrl: "https://api.omega.test",
      fetch: fn,
      maxRetries: 7,
      headers: { "Idempotency-Key": "wrong-global-key" }
    });

    await omega.keys.create({ name: "console" }, unsafeOptions as unknown as OmegaKeysMutationOptions);
    await omega.keys.rotate("key_1", unsafeOptions as unknown as OmegaKeysMutationOptions);
    await omega.keys.remove("key_1", unsafeOptions as unknown as OmegaKeysMutationOptions);

    expect(calls).toHaveLength(3);
    expect(calls.map(({ init }) => (init.headers as Record<string, string>)["idempotency-key"])).toEqual([
      undefined,
      undefined,
      undefined
    ]);
    for (const { init } of calls) {
      expect((init.headers as Record<string, string>)["x-request-source"]).toBe("keys-test");
      expect(init.signal).toBeDefined();
    }
  });

  it("surfaces the server's idempotent-replay flag on .withResponse()", async () => {
    const { fn } = scriptedFetch([{ status: 201, body: { ok: true }, headers: { "x-omega-idempotent-replayed": "true" } }]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    const { replayed } = await omega.runs.create({ input: "hi" }).withResponse();
    expect(replayed).toBe(true);
  });
});

describe("OmegaClient automatic retries", () => {
  it("retries a 429 then succeeds, and honors a Retry-After of 0", async () => {
    const { fn, calls } = scriptedFetch([{ status: 429, headers: { "retry-after": "0" } }, { status: 200, body: { ok: true } }]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    const data = await omega.agents.list<{ ok: boolean }>();
    expect(data.ok).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("gives up after maxRetries and throws the last error", async () => {
    const { fn, calls } = scriptedFetch([{ status: 500, body: { error: "boom", message: "kaboom" } }]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn, maxRetries: 2 });
    await expect(omega.agents.list()).rejects.toBeInstanceOf(OmegaApiError);
    expect(calls).toHaveLength(3); // initial + 2 retries
  });

  it("does not retry a 4xx (non-429) client error", async () => {
    const { fn, calls } = scriptedFetch([{ status: 400, body: { error: "bad", message: "bad request" } }]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    await expect(omega.agents.list()).rejects.toBeInstanceOf(OmegaApiError);
    expect(calls).toHaveLength(1);
  });

  it("maxRetries: 0 disables retries", async () => {
    const { fn, calls } = scriptedFetch([{ status: 503, body: { error: "busy", message: "unavailable" } }]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn, maxRetries: 0 });
    await expect(omega.agents.list()).rejects.toBeInstanceOf(OmegaApiError);
    expect(calls).toHaveLength(1);
  });

  it("never retries /auth/keys create, rotate, or revoke on retriable failure or response loss", async () => {
    const unsafeOptions = { maxRetries: 7 } as unknown as OmegaKeysMutationOptions;
    const operations: readonly ((client: OmegaClient) => PromiseLike<unknown>)[] = [
      (client) => client.keys.create({ name: "console" }, unsafeOptions),
      (client) => client.keys.rotate("key_1", unsafeOptions),
      (client) => client.keys.remove("key_1", unsafeOptions)
    ];

    for (const operation of operations) {
      const { fn, calls } = scriptedFetch([
        { status: 503, body: { error: "busy", message: "key mutation outcome is unknown" } },
        { status: 200, body: { ok: true } }
      ]);
      const omega = new OmegaClient({
        apiKey: "k",
        baseUrl: "https://api.omega.test",
        fetch: fn,
        maxRetries: 7
      });

      await expect(operation(omega)).rejects.toBeInstanceOf(OmegaApiError);
      expect(calls).toHaveLength(1);
    }

    for (const operation of operations) {
      let calls = 0;
      const fetch = vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error("connection closed after auth key mutation");
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as unknown as typeof globalThis.fetch;
      const omega = new OmegaClient({
        apiKey: "k",
        baseUrl: "https://api.omega.test",
        fetch,
        maxRetries: 7
      });

      await expect(operation(omega)).rejects.toThrow("connection closed after auth key mutation");
      expect(calls).toBe(1);
    }
  });

  it("never retries agent-scoped run creation after a lost response", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      if (calls.length === 1) throw new Error("connection closed after run dispatch");
      return new Response(JSON.stringify({ run: { id: "run_duplicate" } }), {
        status: 201,
        headers: { "content-type": "application/json" }
      });
    }) as unknown as typeof globalThis.fetch;
    const omega = new OmegaClient({
      apiKey: "k",
      baseUrl: "https://api.omega.test",
      fetch,
      maxRetries: 2
    });

    await expect(
      omega.agents.createRun("support", { input: "hi" }, { idempotencyKey: "agent-run-key", maxRetries: 7 })
    ).rejects.toThrow("connection closed after run dispatch");

    expect(calls).toHaveLength(1);
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("agent-run-key");
  });

  it("retries schedule creation after response loss with one stable durable key and payload", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      if (calls.length === 1) throw new Error("connection closed after schedule create");
      return new Response(JSON.stringify({
        schemaVersion: "omega-schedules/v1",
        schedule: {
          id: "sched_retry_1",
          ownerAccountId: "acct-1",
          prompt: "Generate the daily brief",
          title: "Generate the daily brief",
          cadence: { kind: "cron", expr: "0 9 * * *" },
          enabled: true,
          createdAt: "2026-07-14T00:00:00.000Z",
          updatedAt: "2026-07-14T00:00:00.000Z",
          nextRunAt: "2026-07-14T09:00:00.000Z",
          runCount: 0
        },
        duplicate: true
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;
    const omega = new OmegaClient({
      apiKey: "k",
      baseUrl: "https://api.omega.test",
      fetch,
      maxRetries: 1
    });

    await expect(omega.schedules.create(
      { prompt: "Generate the daily brief", cadence: "daily" },
      { idempotencyKey: "schedule-create-retry", maxRetries: 1 }
    )).resolves.toMatchObject({ schedule: { id: "sched_retry_1" }, duplicate: true });
    expect(calls).toHaveLength(2);
    expect(calls.map(({ init }) => (init.headers as Record<string, string>)["idempotency-key"]))
      .toEqual(["schedule-create-retry", "schedule-create-retry"]);
    expect(calls[1]!.init.body).toBe(calls[0]!.init.body);
  });

  it("never replays non-idempotent managed-agent mutations after a lost response", async () => {
    const operations: readonly {
      readonly name: string;
      readonly call: (client: OmegaClient) => PromiseLike<unknown>;
    }[] = [
      {
        name: "create definition",
        call: (client) => client.agents.create({ markdown: "---\nname: support\n---\nhelp users" }, { maxRetries: 7 })
      },
      {
        name: "save definition",
        call: (client) => client.agents.save("support", { markdown: "---\nname: support\n---\nhelp users" }, { maxRetries: 7 })
      },
      {
        name: "undeploy",
        call: (client) => client.agents.undeploy("support", { maxRetries: 7 })
      },
      {
        name: "pause",
        call: (client) => client.agents.pause("support", undefined, { maxRetries: 7 })
      },
      {
        name: "resume",
        call: (client) => client.agents.resume("support", { maxRetries: 7 })
      },
      {
        name: "delete definition",
        call: (client) => client.agents.remove("support", { maxRetries: 7 })
      },
      {
        name: "update capabilities",
        call: (client) => client.agents.updateCapabilities(
          "support",
          { capabilityRestriction: { allow: [{ surface: "tools", grants: ["web_search"] }] } },
          { maxRetries: 7 }
        )
      },
      {
        name: "clear capabilities",
        call: (client) => client.agents.clearCapabilities("support", { maxRetries: 7 })
      },
      {
        name: "rollback definition revision",
        call: (client) => client.agents.rollback("support", 2, { maxRetries: 7 })
      },
      {
        name: "create agent run",
        call: (client) => client.agents.createRun("support", { input: "help" }, { maxRetries: 7 })
      }
    ];

    for (const operation of operations) {
      const calls: { url: string; init: RequestInit }[] = [];
      const message = `connection closed after ${operation.name}`;
      const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        if (calls.length === 1) throw new Error(message);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as unknown as typeof globalThis.fetch;
      const omega = new OmegaClient({
        apiKey: "k",
        baseUrl: "https://api.omega.test",
        fetch,
        maxRetries: 7
      });

      await expect(operation.call(omega)).rejects.toThrow(message);
      expect(calls, operation.name).toHaveLength(1);
    }
  });

  it("retries receipt-backed managed deployment rollback with one stable key after response loss", async () => {
    const requestedAt = "2026-07-10T00:00:00.000Z";
    const completedAt = "2026-07-10T00:00:01.000Z";
    const response: OmegaAgentDeploymentRollbackResponse = {
      schemaVersion: "omega-os-agents/v1",
      generatedAt: completedAt,
      agent: {
        name: "support",
        description: "Support",
        source: "api",
        status: "deployed",
        processStatus: "running"
      },
      rollback: {
        protocol: "omega-managed-deployment-rollback/v1",
        rollbackId: "rollback_retry_1",
        agentId: "support",
        status: "completed",
        source: { version: 3, processId: "process/3" },
        target: { version: 2, processId: "process/2-rollback" },
        actor: "account:acct-1",
        reason: "restore known-good behavior",
        requestedAt,
        completedAt
      }
    };
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      if (calls.length === 1) throw new Error("connection closed after deployment rollback");
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as unknown as typeof globalThis.fetch;
    const omega = new OmegaClient({
      apiKey: "k",
      baseUrl: "https://api.omega.test",
      fetch,
      maxRetries: 1
    });

    await expect(omega.agents.rollbackDeployment(
      "support",
      2,
      {
        expectedDeploymentVersion: 3,
        expectedProcessId: "process/3",
        reason: "restore known-good behavior"
      },
      { idempotencyKey: "rollback-support-v2", maxRetries: 1 }
    )).resolves.toMatchObject({ rollback: { rollbackId: "rollback_retry_1", status: "completed" } });

    expect(calls).toHaveLength(2);
    expect(calls.map(({ init }) => init.method)).toEqual(["POST", "POST"]);
    expect(calls.map(({ init }) => (init.headers as Record<string, string>)["idempotency-key"])).toEqual([
      "rollback-support-v2",
      "rollback-support-v2"
    ]);
    expect(calls[1]!.init.body).toBe(calls[0]!.init.body);
  });

  it("never retries canonical connector-data delete ambiguity or masks it with a later 404", async () => {
    for (const remove of [
      (client: OmegaClient) => client.connectors.removeRecord("warehouse/main", "record/1"),
      (client: OmegaClient) => client.connectors.removeSource("warehouse/main", "source/1")
    ]) {
      const first = {
        schemaVersion: "omega-os-connector-data/v1",
        generatedAt: "2026-07-10T00:00:00.000Z",
        ok: false,
        code: "outcome_unknown",
        message: "Canonical deletion may already have committed."
      };
      const { fn, calls } = scriptedFetch([
        { status: 503, body: first },
        { status: 404, body: { code: "not_found", message: "Not found." } }
      ]);
      const omega = new OmegaClient({
        apiKey: "k",
        baseUrl: "https://api.omega.test",
        fetch: fn,
        maxRetries: 2
      });

      await expect(remove(omega)).rejects.toMatchObject({ status: 503, body: first });
      expect(calls).toHaveLength(1);
    }
  });

  it("never automatically retries an outcome-ambiguous managed-agent undeploy", async () => {
    const { fn, calls } = scriptedFetch([
      { status: 503, body: { code: "agents_control_unavailable", message: "outcome may be ambiguous" } },
      {
        body: {
          schemaVersion: "omega-os-agents/v1",
          generatedAt: "2026-07-10T00:00:00.000Z",
          name: "support",
          description: "Support",
          source: "api",
          status: "paused",
          processStatus: "stopped"
        }
      }
    ]);
    const omega = new OmegaClient({
      apiKey: "k",
      baseUrl: "https://api.omega.test",
      fetch: fn,
      maxRetries: 2
    });

    await expect(omega.agents.undeploy("support", { maxRetries: 2 })).rejects.toBeInstanceOf(OmegaApiError);
    expect(calls).toHaveLength(1);
  });

  it("reconciles an ambiguous managed-agent deploy with one POST despite caller retries", async () => {
    const deployed: OmegaAgentActionResponse = {
      schemaVersion: "omega-os-agents/v1",
      generatedAt: "2026-07-10T00:00:00.000Z",
      name: "support",
      description: "Support",
      source: "api",
      status: "deployed",
      processStatus: "running"
    };
    const { fn, calls } = scriptedFetch([
      { status: 503, body: { code: "agents_control_unavailable", message: "deploy outcome unknown" } },
      { body: deployed }
    ]);
    const omega = new OmegaClient({
      apiKey: "k",
      baseUrl: "https://api.omega.test",
      fetch: fn,
      maxRetries: 2
    });

    const result = await omega.agents.deploy("support", undefined, { maxRetries: 2 });

    expect(result).toMatchObject({
      name: "support",
      status: "deployed",
      deployReconciled: true,
      reconciliationReason: "lost_response_reconciled"
    });
    expect(calls.map(({ init }) => init.method)).toEqual(["POST", "GET"]);
    expect(calls.map(({ url }) => new URL(url).pathname)).toEqual([
      "/os/agents/support/deploy",
      "/os/agents/support"
    ]);
  });

  it("does not reconcile an explicit managed-agent deploy conflict", async () => {
    const first = { code: "conflict", message: "agent is already deployed" };
    const { fn, calls } = scriptedFetch([
      { status: 409, body: first },
      {
        body: {
          schemaVersion: "omega-os-agents/v1",
          generatedAt: "2026-07-10T00:00:00.000Z",
          name: "support",
          description: "Support",
          source: "api",
          status: "deployed"
        }
      }
    ]);
    const omega = new OmegaClient({
      apiKey: "k",
      baseUrl: "https://api.omega.test",
      fetch: fn,
      maxRetries: 2
    });

    await expect(omega.agents.deploy("support", undefined, { maxRetries: 2 })).rejects.toMatchObject({
      status: 409,
      body: first
    });
    expect(calls).toHaveLength(1);
  });

  it("preserves the original deploy error when reconciliation truth is not deployed", async () => {
    const first = { code: "agents_control_unavailable", message: "deploy outcome unknown" };
    const { fn, calls } = scriptedFetch([
      { status: 503, body: first },
      {
        body: {
          schemaVersion: "omega-os-agents/v1",
          generatedAt: "2026-07-10T00:00:00.000Z",
          name: "support",
          description: "Support",
          source: "api",
          status: "registered"
        }
      }
    ]);
    const omega = new OmegaClient({
      apiKey: "k",
      baseUrl: "https://api.omega.test",
      fetch: fn,
      maxRetries: 2
    });

    await expect(omega.agents.deploy("support", undefined, { maxRetries: 2 })).rejects.toMatchObject({
      status: 503,
      body: first
    });
    expect(calls.map(({ init }) => init.method)).toEqual(["POST", "GET"]);
  });

  it("preserves the original deploy error when reconciliation GET fails", async () => {
    const first = { code: "agents_control_unavailable", message: "deploy outcome unknown" };
    const { fn, calls } = scriptedFetch([
      { status: 500, body: first },
      { status: 503, body: { code: "temporarily_unreadable", message: "try later" } }
    ]);
    const omega = new OmegaClient({
      apiKey: "k",
      baseUrl: "https://api.omega.test",
      fetch: fn,
      maxRetries: 2
    });

    await expect(omega.agents.deploy("support", undefined, { maxRetries: 2 })).rejects.toMatchObject({
      status: 500,
      body: first
    });
    expect(calls.map(({ init }) => init.method)).toEqual(["POST", "GET"]);
  });

  it("never automatically retries an outcome-ambiguous managed-agent resume", async () => {
    const { fn, calls } = scriptedFetch([
      { status: 503, body: { code: "agents_control_unavailable", message: "outcome may be ambiguous" } },
      {
        body: {
          schemaVersion: "omega-os-agents/v1",
          generatedAt: "2026-07-10T00:00:00.000Z",
          name: "support",
          description: "Support",
          source: "api",
          status: "deployed",
          processStatus: "running"
        }
      }
    ]);
    const omega = new OmegaClient({
      apiKey: "k",
      baseUrl: "https://api.omega.test",
      fetch: fn,
      maxRetries: 2
    });

    await expect(omega.agents.resume("support", { maxRetries: 7 })).rejects.toBeInstanceOf(OmegaApiError);
    expect(calls).toHaveLength(1);
  });

  it("never retries MCP connect or disconnect after an ambiguous HTTP response", async () => {
    const operations: readonly ((client: OmegaClient) => PromiseLike<unknown>)[] = [
      (client) => client.mcp.connect(
        { agentId: "support", allowlistId: "reference/server" },
        { maxRetries: 7 }
      ),
      (client) => client.mcp.disconnect(
        { agentId: "support", serverId: "reference/server" },
        { maxRetries: 7 }
      )
    ];

    for (const operation of operations) {
      const { fn, calls } = scriptedFetch([
        {
          status: 503,
          body: {
            schemaVersion: "omega-os-mcp/v1",
            ok: false,
            code: "mcp_control_unavailable",
            message: "mount state may already have changed"
          }
        },
        { body: mcpFixture().connected }
      ]);
      const client = new OmegaClient({
        apiKey: "operator",
        baseUrl: "https://api.omega.test",
        fetch: fn,
        maxRetries: 7
      });

      await expect(operation(client)).rejects.toBeInstanceOf(OmegaApiError);
      expect(calls).toHaveLength(1);
    }
  });

  it("never retries MCP connect or disconnect after a network-ambiguous upload", async () => {
    const operations: readonly ((client: OmegaClient) => PromiseLike<unknown>)[] = [
      (client) => client.mcp.connect({ agentId: "support", allowlistId: "reference/server" }),
      (client) => client.mcp.disconnect({ agentId: "support", serverId: "reference/server" })
    ];

    for (const operation of operations) {
      let calls = 0;
      const fetch = vi.fn(async () => {
        calls += 1;
        throw new Error("connection closed after MCP request upload");
      }) as unknown as typeof globalThis.fetch;
      const client = new OmegaClient({
        apiKey: "operator",
        baseUrl: "https://api.omega.test",
        fetch,
        maxRetries: 7
      });

      await expect(operation(client)).rejects.toThrow("connection closed after MCP request upload");
      expect(calls).toBe(1);
    }
  });

  it("never retries outcome-ambiguous OAuth or API-key mutations even when caller retries are enabled", async () => {
    const operations: readonly {
      readonly operation: (client: OmegaClient) => PromiseLike<unknown>;
      readonly generatedKey: boolean;
    }[] = [
      {
        operation: (client) =>
          client.connectors.startOAuth(
            "github",
            { target: { kind: "organization" } },
            { maxRetries: 2 }
          ),
        generatedKey: true
      },
      {
        operation: (client) => client.connectors.startOAuth("github", { bindingId: "oauth-binding" }, { maxRetries: 2 }),
        generatedKey: true
      },
      {
        operation: (client) => client.connectors.remountOAuth("github", { agentId: "researcher" }, { maxRetries: 2 }),
        generatedKey: true
      },
      {
        operation: (client) => client.connectors.disconnectOAuth("github", { bindingId: "oauth-binding" }, { maxRetries: 2 }),
        generatedKey: true
      },
      {
        operation: (client) =>
          client.connectors.connectApiKey(
            "stripe",
            { target: { kind: "organization" }, apiKey: "connect-once" },
            { maxRetries: 2 }
          ),
        generatedKey: false
      },
      {
        operation: (client) =>
          client.connectors.rotateApiKey(
            "stripe",
            { bindingId: "api-key-binding", apiKey: "rotate-once" },
            { maxRetries: 2 }
          ),
        generatedKey: false
      },
      {
        operation: (client) => client.connectors.remountApiKey("stripe", { bindingId: "api-key-binding" }, { maxRetries: 2 }),
        generatedKey: true
      },
      {
        operation: (client) => client.connectors.disconnectApiKey("stripe", { bindingId: "api-key-binding" }, { maxRetries: 2 }),
        generatedKey: true
      }
    ];

    for (const { operation, generatedKey } of operations) {
      const { fn, calls } = scriptedFetch([
        { status: 503, body: { code: "store_unavailable", message: "outcome may be ambiguous" } },
        { body: connectorApiKeyFixture("stripe", "billing").connected }
      ]);
      const client = new OmegaClient({
        apiKey: "operator",
        baseUrl: "https://api.omega.test",
        fetch: fn,
        maxRetries: 2
      });

      await expect(operation(client)).rejects.toBeInstanceOf(OmegaApiError);
      expect(calls).toHaveLength(1);
      const header = (calls[0]!.init.headers as Record<string, string>)["idempotency-key"];
      if (generatedKey) expect(header).toEqual(expect.any(String));
      else expect(header).toBeUndefined();
    }
  });

  it("keeps connector API-key connect un-retried and unkeyed unless OmegaRequestOptions supplies a key", async () => {
    const { fn, calls } = scriptedFetch([
      { status: 503, body: { code: "store_unavailable", message: "api-key connect outcome may be ambiguous" } },
      { body: connectorApiKeyFixture("stripe", "billing").connected }
    ]);
    const client = new OmegaClient({
      apiKey: "operator",
      baseUrl: "https://api.omega.test",
      fetch: fn,
      maxRetries: 2
    });

    await expect(
      client.connectors.connectApiKey(
        "stripe",
        { agentId: "billing", apiKey: "connect-once" },
        { maxRetries: 2 }
      )
    ).rejects.toBeInstanceOf(OmegaApiError);

    expect(calls).toHaveLength(1);
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBeUndefined();
  });

  it("rejects blank, ASCII-control, DEL, and oversized connector API-key idempotency options before transport", async () => {
    const { fn, calls } = scriptedFetch([{ body: connectorApiKeyFixture("stripe", "billing").connected }]);
    const client = new OmegaClient({ apiKey: "operator", baseUrl: "https://api.omega.test", fetch: fn });
    const invalidKeys = [" \t ", "key\tpart", "key\u007fpart", "\u00e9".repeat(129)];
    const message =
      "Omega request idempotencyKey must contain between 1 and 256 UTF-8 bytes without ASCII control characters or DEL";

    for (const idempotencyKey of invalidKeys) {
      expect(() =>
        client.connectors.rotateApiKey(
          "stripe",
          { agentId: "billing", apiKey: "replacement" },
          { idempotencyKey }
        )
      ).toThrow(message);
    }
    expect(calls).toHaveLength(0);
  });

  it("retries connector API-key connect with one valid option key and stable normalized payload", async () => {
    const fixture = connectorApiKeyFixture("stripe/hosted", "billing/agent");
    const { fn, calls } = scriptedFetch([
      { status: 503, body: { code: "store_unavailable", message: "retry durable connector API-key connect" } },
      { body: { ...fixture.connected, idempotent: true } }
    ]);
    const client = new OmegaClient({
      apiKey: "operator",
      baseUrl: "https://api.omega.test",
      fetch: fn,
      maxRetries: 1
    });
    const unsafeOptions = {
      idempotencyKey: "  connector-api-key-connect-1  ",
      maxRetries: 1,
      headers: {
        "Idempotency-Key": "smuggled-header-key",
        "X-Trace": "trace-1"
      },
      method: "DELETE",
      path: "/wrong",
      body: { apiKey: "wrong" }
    } as unknown as OmegaRequestOptions;

    await expect(
      client.connectors.connectApiKey(
        "stripe/hosted",
        { target: { kind: "agent", agentId: "billing/agent" }, apiKey: "connect-once" },
        unsafeOptions
      )
    ).resolves.toMatchObject({ idempotent: true, binding: { generation: fixture.binding.generation } });

    expect(calls).toHaveLength(2);
    expect(calls.map(({ url }) => new URL(url).pathname)).toEqual([
      "/os/connectors/stripe%2Fhosted/api-key/connect",
      "/os/connectors/stripe%2Fhosted/api-key/connect"
    ]);
    expect(calls.map(({ init }) => (init.headers as Record<string, string>)["idempotency-key"])).toEqual([
      "connector-api-key-connect-1",
      "connector-api-key-connect-1"
    ]);
    expect(calls.map(({ init }) => (init.headers as Record<string, string>)["x-trace"])).toEqual([
      "trace-1",
      "trace-1"
    ]);
    expect(calls[1]!.init.body).toBe(calls[0]!.init.body);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      target: { kind: "agent", agentId: "billing/agent" },
      apiKey: "connect-once"
    });
  });

  it("accepts exact connector API-key rotate replay with the original generation", async () => {
    const fixture = connectorApiKeyFixture("stripe", "billing");
    const replay = {
      ...fixture.connected,
      idempotent: true,
      rotated: true,
      binding: { ...fixture.binding, generation: 1 }
    };
    const { fn, calls } = scriptedFetch([
      { status: 503, body: { code: "store_unavailable", message: "retry durable connector API-key rotate" } },
      { body: replay }
    ]);
    const client = new OmegaClient({
      apiKey: "operator",
      baseUrl: "https://api.omega.test",
      fetch: fn,
      maxRetries: 1
    });

    await expect(
      client.connectors.rotateApiKey(
        "stripe",
        { agentId: "billing", apiKey: "replacement" },
        { idempotencyKey: "rotate-replay-key" }
      )
    ).resolves.toMatchObject({ idempotent: true, rotated: true, binding: { generation: 1 } });

    expect(calls).toHaveLength(2);
    expect(calls[1]!.init.body).toBe(calls[0]!.init.body);
    expect(calls.map(({ init }) => (init.headers as Record<string, string>)["idempotency-key"])).toEqual([
      "rotate-replay-key",
      "rotate-replay-key"
    ]);
  });

  it("sends changed connector API-key idempotency keys as distinct durable attempts", async () => {
    const fixture = connectorApiKeyFixture("stripe", "billing");
    const { fn, calls } = scriptedFetch([
      {
        body: {
          ...fixture.connected,
          idempotent: true,
          rotated: true,
          binding: { ...fixture.binding, generation: 4 }
        }
      },
      {
        body: {
          ...fixture.connected,
          idempotent: false,
          rotated: true,
          binding: { ...fixture.binding, generation: 5 }
        }
      }
    ]);
    const client = new OmegaClient({ apiKey: "operator", baseUrl: "https://api.omega.test", fetch: fn });
    const body = { agentId: "billing", apiKey: "replacement" };

    const first = await client.connectors.rotateApiKey("stripe", body, { idempotencyKey: "rotate-key-1" });
    const second = await client.connectors.rotateApiKey("stripe", body, { idempotencyKey: "rotate-key-2" });

    expect(first.binding.generation).toBe(4);
    expect(second.binding.generation).toBe(5);
    expect(calls.map(({ init }) => (init.headers as Record<string, string>)["idempotency-key"])).toEqual([
      "rotate-key-1",
      "rotate-key-2"
    ]);
    expect(calls[1]!.init.body).toBe(calls[0]!.init.body);
  });

  it("rejects connector API-key durable replay that crosses the requested connector or target", async () => {
    const fixture = connectorApiKeyFixture("stripe", "billing");
    const client = new OmegaClient({
      apiKey: "operator",
      baseUrl: "https://api.omega.test",
      fetch: scriptedFetch([
        {
          body: {
            ...fixture.connected,
            idempotent: true,
            binding: { ...fixture.binding, connectorId: "other", generation: 1 }
          }
        }
      ]).fn
    });

    await expect(
      client.connectors.connectApiKey(
        "stripe",
        { agentId: "billing", apiKey: "connect-once" },
        { idempotencyKey: "connect-replay-key" }
      )
    ).rejects.toBeInstanceOf(OmegaResponseValidationError);
  });

  it("retries durable connector record-webhook creation with one stable generated key", async () => {
    const fixture = connectorRecordWebhookFixture();
    const { fn, calls } = scriptedFetch([
      { status: 503, body: { code: "unavailable", message: "retry the durable create" } },
      { status: 200, body: { ...fixture.item, duplicate: true } }
    ]);
    const client = new OmegaClient({
      apiKey: "operator",
      baseUrl: "https://api.omega.test",
      fetch: fn,
      maxRetries: 1
    });

    await expect(client.connectors.createRecordWebhook("warehouse/main", {
      accountId: "acct/1",
      orgId: "org/1",
      url: "https://hooks.example.test/records"
    })).resolves.toMatchObject({ duplicate: true, subscription: { id: fixture.subscription.id } });

    expect(calls).toHaveLength(2);
    const keys = calls.map(({ init }) => (init.headers as Record<string, string>)["idempotency-key"]);
    expect(keys[0]).toEqual(expect.any(String));
    expect(keys[0]!.length).toBeGreaterThan(0);
    expect(keys[1]).toBe(keys[0]);
    expect(calls[1]!.init.body).toBe(calls[0]!.init.body);
  });

  it("retries durable channel subscription creation with one stable caller key", async () => {
    const request = {
      idempotencyKey: "  durable-subscription-sdk-key  ",
      url: "https://hooks.example.test/inbox"
    };
    const { fn, calls } = scriptedFetch([
      { status: 503, body: { code: "channels_unavailable", message: "retry the durable create" } },
      { status: 200, body: channelCreateSubscriptionResponse("inbox", true) }
    ]);
    const client = new OmegaClient({
      apiKey: "operator",
      baseUrl: "https://api.omega.test",
      fetch: fn,
      maxRetries: 1
    });

    await expect(client.channels.createSubscription("inbox", request)).resolves.toMatchObject({
      status: "deduplicated",
      duplicate: true
    });
    expect(calls).toHaveLength(2);
    expect(calls.map(({ init }) => (init.headers as Record<string, string>)["idempotency-key"])).toEqual([
      "durable-subscription-sdk-key",
      "durable-subscription-sdk-key"
    ]);
    expect(calls[1]!.init.body).toBe(calls[0]!.init.body);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      idempotencyKey: "durable-subscription-sdk-key",
      url: "https://hooks.example.test/inbox"
    });

    const networkCalls: Array<{ readonly body: BodyInit | null | undefined; readonly key: string | undefined }> = [];
    const networkFetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      networkCalls.push({
        body: init?.body,
        key: (init?.headers as Record<string, string> | undefined)?.["idempotency-key"]
      });
      if (networkCalls.length === 1) throw new Error("connection closed after durable subscription upload");
      return new Response(JSON.stringify(channelCreateSubscriptionResponse("inbox", true)), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as unknown as typeof globalThis.fetch;
    const networkClient = new OmegaClient({
      apiKey: "operator",
      baseUrl: "https://api.omega.test",
      fetch: networkFetch,
      maxRetries: 1
    });

    await expect(networkClient.channels.createSubscription("inbox", {
      idempotencyKey: "durable-subscription-network-key",
      url: "https://hooks.example.test/inbox"
    })).resolves.toMatchObject({ status: "deduplicated", duplicate: true });
    expect(networkCalls).toHaveLength(2);
    expect(networkCalls[1]).toEqual(networkCalls[0]);
  });

  it("never automatically retries outcome-ambiguous connector or channel mutations", async () => {
    for (const mutate of [
      (client: OmegaClient) => client.connectors.createSource(
        "warehouse/main",
        { grantId: "grant/1", providerAccountRef: "provider/1" },
        { maxRetries: 2 }
      ),
      (client: OmegaClient) => client.connectors.redriveRecordEmission(
        "warehouse/main",
        "record/1",
        "emission/1",
        {},
        { maxRetries: 2 }
      ),
      (client: OmegaClient) => client.connectors.deleteRecordWebhook("warehouse/main", "sub/1", {
        accountId: "acct/1",
        maxRetries: 2
      }),
      (client: OmegaClient) => client.connectors.rotateRecordWebhookSecret("warehouse/main", "sub/1", {
        accountId: "acct/1",
        signingSecret: "connector-record-signing-secret",
        maxRetries: 2
      }),
      (client: OmegaClient) => client.connectors.testRecordWebhook("warehouse/main", "sub/1", {
        accountId: "acct/1",
        maxRetries: 2
      }),
      (client: OmegaClient) => client.channels.rotateSubscriptionSecret(
        "inbox",
        "sub-1",
        { signingSecret: "omega-signing-secret" },
        { maxRetries: 2 }
      ),
      (client: OmegaClient) => client.channels.deleteSubscription("inbox", "sub-1", { maxRetries: 2 }),
      (client: OmegaClient) => client.channels.testSubscription("inbox", "sub-1", { maxRetries: 2 }),
      (client: OmegaClient) => client.channels.emitEvent("inbox", "evt-1", {}, { maxRetries: 2 }),
      (client: OmegaClient) => client.channels.redriveDelivery("inbox", "evt-1", "delivery-1", { maxRetries: 2 }),
      (client: OmegaClient) => client.channels.recordEvent(
        "inbox",
        { eventType: "customer.updated", schemaVersion: 1, payload: {} },
        { maxRetries: 2 }
      ),
      (client: OmegaClient) => client.channels.recordEvents(
        "inbox",
        {
          events: [
            { idempotencyKey: "batch-item-1", eventType: "customer.updated", schemaVersion: 1, payload: {} }
          ]
        },
        { maxRetries: 2 }
      ),
      (client: OmegaClient) => client.channels.createReplay(
        "inbox",
        {
          from: "2026-07-09T00:00:00.000Z",
          to: "2026-07-09T01:00:00.000Z",
          subscriptionId: "sub-1"
        },
        { maxRetries: 2 }
      )
    ]) {
      const { fn, calls } = scriptedFetch([
        { status: 503, body: { error: "unavailable", message: "outcome may be ambiguous" } },
        { status: 200, body: connectorDataOmniResponse() }
      ]);
      const omega = new OmegaClient({
        apiKey: "k",
        baseUrl: "https://api.omega.test",
        fetch: fn,
        maxRetries: 2
      });
      await expect(mutate(omega)).rejects.toBeInstanceOf(OmegaApiError);
      expect(calls).toHaveLength(1);
    }
  });

  it("does not retry network-ambiguous canonical deletes or channel side effects", async () => {
    const operations: readonly ((client: OmegaClient) => PromiseLike<unknown>)[] = [
      (client) => client.connectors.removeRecord("warehouse/main", "record/1"),
      (client) => client.connectors.deleteRecordWebhook("warehouse/main", "sub/1", { accountId: "acct/1" }),
      (client) => client.connectors.rotateRecordWebhookSecret("warehouse/main", "sub/1", {
        accountId: "acct/1",
        signingSecret: "connector-record-signing-secret"
      }),
      (client) => client.connectors.testRecordWebhook("warehouse/main", "sub/1", { accountId: "acct/1" }),
      (client) => client.channels.rotateSubscriptionSecret("inbox", "sub-1", { signingSecret: "omega-signing-secret" }),
      (client) => client.channels.deleteSubscription("inbox", "sub-1"),
      (client) => client.channels.testSubscription("inbox", "sub-1"),
      (client) => client.channels.emitEvent("inbox", "evt-1"),
      (client) => client.channels.redriveDelivery("inbox", "evt-1", "delivery-1"),
      (client) => client.channels.recordEvent("inbox", {
        eventType: "customer.updated",
        schemaVersion: 1,
        payload: {}
      }),
      (client) => client.channels.recordEvents("inbox", {
        events: [{ idempotencyKey: "batch-item-1", eventType: "customer.updated", schemaVersion: 1, payload: {} }]
      }),
      (client) => client.channels.createReplay("inbox", {
        from: "2026-07-09T00:00:00.000Z",
        to: "2026-07-09T01:00:00.000Z",
        subscriptionId: "sub-1"
      })
    ];

    for (const operation of operations) {
      let calls = 0;
      const fetch = vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error("connection closed after request upload");
        return new Response(JSON.stringify(channelOmniResponse()), { status: 200 });
      }) as unknown as typeof globalThis.fetch;
      const omega = new OmegaClient({
        apiKey: "k",
        baseUrl: "https://api.omega.test",
        fetch,
        maxRetries: 2
      });

      await expect(operation(omega)).rejects.toThrow("connection closed after request upload");
      expect(calls).toBe(1);
    }
  });
});

describe("OmegaClient workspace credentials", () => {
  const credential = {
    credentialId: "cred_1",
    name: "Production API",
    kind: "api_key",
    status: "active",
    version: 2,
    createdAt: "2026-07-15T00:00:00.000Z",
    updatedAt: "2026-07-15T00:01:00.000Z",
    bindingCount: 1
  } as const;
  const binding = {
    bindingId: "binding_1",
    credentialId: "cred_1",
    targetKind: "connector",
    targetId: "github",
    surface: "http",
    endpointOrigin: "https://api.github.com",
    httpMethods: ["GET", "POST"],
    createdAt: "2026-07-15T00:02:00.000Z"
  } as const;

  it("maps every credential operation, supplies idempotency for writes, and never retries secret submission", async () => {
    const { fn, calls } = scriptedFetch([
      { body: { schemaVersion: "omega-workspace-credentials/v1", credentials: [credential] } },
      { status: 201, body: { schemaVersion: "omega-workspace-credentials/v1", credential } },
      { body: { schemaVersion: "omega-workspace-credentials/v1", credential } },
      { body: { schemaVersion: "omega-workspace-credentials/v1", deleted: true, credentialId: "cred_1" } },
      { body: { schemaVersion: "omega-workspace-credentials/v1", credential: { ...credential, version: 3 } } },
      { body: { schemaVersion: "omega-workspace-credentials/v1", bindings: [binding] } },
      { status: 201, body: { schemaVersion: "omega-workspace-credentials/v1", binding } },
      { body: { schemaVersion: "omega-workspace-credentials/v1", deleted: true, credentialId: "cred_1", bindingId: "binding_1" } }
    ]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn, maxRetries: 7 });

    await omega.credentials.list();
    await omega.credentials.create({ name: credential.name, kind: credential.kind, secret: "create-secret" });
    await omega.credentials.get("cred/1");
    await omega.credentials.remove("cred/1");
    await omega.credentials.rotate("cred/1", { secret: "rotate-secret", expiresAt: "2027-01-01T00:00:00.000Z" });
    await omega.credentials.listBindings("cred/1");
    await omega.credentials.createBinding("cred/1", { targetKind: "connector", targetId: "github", surface: "http" });
    await omega.credentials.removeBinding("cred/1", "binding/1");

    expect(calls.map(({ url }) => new URL(url).pathname)).toEqual([
      "/workspace/credentials",
      "/workspace/credentials",
      "/workspace/credentials/cred%2F1",
      "/workspace/credentials/cred%2F1",
      "/workspace/credentials/cred%2F1/rotate",
      "/workspace/credentials/cred%2F1/bindings",
      "/workspace/credentials/cred%2F1/bindings",
      "/workspace/credentials/cred%2F1/bindings/binding%2F1"
    ]);
    expect(calls.map(({ init }) => init.method)).toEqual(["GET", "POST", "GET", "DELETE", "POST", "GET", "POST", "DELETE"]);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ name: credential.name, kind: "api_key", secret: "create-secret" });
    expect(JSON.parse(String(calls[4]!.init.body))).toEqual({ secret: "rotate-secret", expiresAt: "2027-01-01T00:00:00.000Z" });
    for (const index of [1, 3, 4, 6, 7]) {
      expect((calls[index]!.init.headers as Record<string, string>)["idempotency-key"]).toEqual(expect.any(String));
    }
    for (const index of [0, 2, 5]) {
      expect((calls[index]!.init.headers as Record<string, string>)["idempotency-key"]).toBeUndefined();
    }

    for (const operation of [
      (client: OmegaClient) => client.credentials.create({ name: "n", kind: "generic", secret: "do-not-retry" }),
      (client: OmegaClient) => client.credentials.rotate("cred_1", { secret: "do-not-retry" })
    ]) {
      const retry = scriptedFetch([{ status: 503, body: { error: "busy", message: "outcome unknown" } }, { body: { schemaVersion: "omega-workspace-credentials/v1", credential } }]);
      const client = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: retry.fn, maxRetries: 7 });
      await expect(operation(client)).rejects.toBeInstanceOf(OmegaApiError);
      expect(retry.calls).toHaveLength(1);
    }
  });

  it("rejects unknown and secret-bearing credential responses before projecting them", async () => {
    const { fn } = scriptedFetch([
      { body: { schemaVersion: "omega-workspace-credentials/v1", credential: { ...credential, secret: "leak" } } },
      { body: { schemaVersion: "omega-workspace-credentials/v1", credential: { ...credential, unknown: true } } }
    ]);
    const omega = new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch: fn });
    await expect(omega.credentials.get("cred_1")).rejects.toBeInstanceOf(OmegaResponseValidationError);
    await expect(omega.credentials.get("cred_1")).rejects.toBeInstanceOf(OmegaResponseValidationError);
  });
});
