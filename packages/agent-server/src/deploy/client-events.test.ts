import { describe, expect, it } from "vitest";
import { DeploymentClient, DeploymentClientError } from "./client.js";

// DeploymentClient.events: GET {base}/workspace/deployments/{id}/events (listWorkspaceDeploymentEvents), a single page.
// Deterministic fixtures only: a fake fetch. No network.
const BASE = "https://cp.example/omega";
const TOKEN = "test-token-for-the-control-plane";
const ID = "dep-0123456789abcdef";
const HASH = "a".repeat(64), PREVIOUS = "b".repeat(64), BUNDLE = "c".repeat(64);

interface Call { readonly url: string; readonly init: RequestInit }

function recorder(answer: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer(url, init); };
  return { calls, client: new DeploymentClient({ baseUrl: BASE, token: TOKEN, fetch }) };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

async function failure(promise: Promise<unknown>): Promise<DeploymentClientError> {
  const caught = await promise.then(() => undefined, (error: unknown) => error);
  expect(caught).toBeInstanceOf(DeploymentClientError);
  return caught as DeploymentClientError;
}

type Events = { events(id: string): Promise<unknown> };
const events = (client: DeploymentClient, id = ID) => (client as unknown as Events).events(id);

function auditEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `${ID}:2`, seq: 2, at: "2026-11-18T10:05:00Z", recordedAt: "2026-11-18T10:05:01.250Z", actor: "user_123",
    actorDisplayName: "Ada", action: "deployment.revision_live", outcome: "succeeded", operation: "deploy",
    revision: 2, previousRevision: 1, bundleSha256: BUNDLE, requestId: "omega-deploy-key-2", operationId: null,
    message: "second revision", previousHash: PREVIOUS, hash: HASH,
    changes: { env: { added: ["FEATURE_FLAG"], removed: [], replaced: ["LOG_LEVEL"] }, secretRefs: null, size: { from: "small", to: "medium" } },
    ...overrides
  };
}

function eventsPage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: "omega-workspace-deployments/v1", request_id: `req_${"0".repeat(32)}`,
    receipt: { auditEntryId: "audit-1", recordedAt: "2026-11-18T11:00:00Z" },
    deploymentId: ID, name: "sample", deleted: null,
    events: [
      auditEvent({ id: `${ID}:1`, seq: 1, action: "deployment.created", operation: "create", revision: 1, previousRevision: null, previousHash: null, hash: PREVIOUS, changes: null, message: null }),
      auditEvent()
    ],
    integrity: { count: 2, headHash: HASH, verified: true, firstBreak: null, matchesTombstone: null },
    ...overrides
  };
}

describe("DeploymentClient.events", () => {
  it("sends one authenticated GET to the events route, with no query, body or Idempotency-Key", async () => {
    const { calls, client } = recorder(() => json(eventsPage()));
    await events(client);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${BASE}/workspace/deployments/${ID}/events`);
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.redirect).toBe("error");
    expect(calls[0]!.init.body).toBeUndefined();
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(headers.get("idempotency-key")).toBeNull();
  });

  it("returns the typed page, oldest first as sent, and keeps only the contract's fields", async () => {
    const page = eventsPage({ unknownTopLevel: "ignored" });
    (page.events as Record<string, unknown>[])[1]!.futureField = { nested: true };
    const { client } = recorder(() => json(page));
    const result = await events(client) as Record<string, unknown>;
    expect(result.deploymentId).toBe(ID);
    expect(result.name).toBe("sample");
    expect(result.deleted).toBeNull();
    expect(result.integrity).toEqual({ count: 2, headHash: HASH, verified: true, firstBreak: null, matchesTombstone: null });
    expect(Object.hasOwn(result, "unknownTopLevel")).toBe(false);
    const listed = result.events as Record<string, unknown>[];
    expect(listed.map((item) => item.seq)).toEqual([1, 2]);
    expect(listed[1]).toEqual(auditEvent());
    expect(Object.hasOwn(listed[1]!, "futureField")).toBe(false);
    expect(listed[0]!.changes).toBeNull();
  });

  it("reads a deleted deployment's tombstone and a domain certificate event", async () => {
    const deleted = { at: "2026-11-18T12:00:00Z", by: "user_9", operationId: "del-0123456789abcdef", quarantined: false };
    const certificate = auditEvent({
      id: `${ID}:3`, seq: 3, action: "domain.certificate_expiring", operation: "domain", revision: null, previousRevision: null,
      bundleSha256: null, requestId: null, message: null, hostname: "agents.example.com", certificate: "active", certificateExpiresAt: "2026-12-01T00:00:00Z"
    });
    const { client } = recorder(() => json(eventsPage({ name: null, deleted, events: [certificate],
      integrity: { count: 1, headHash: HASH, verified: false, firstBreak: { seq: 1, reason: "hash mismatch" }, matchesTombstone: true } })));
    const result = await events(client) as Record<string, unknown>;
    expect(result.name).toBeNull();
    expect(result.deleted).toEqual(deleted);
    expect((result.integrity as Record<string, unknown>).firstBreak).toEqual({ seq: 1, reason: "hash mismatch" });
    const [item] = result.events as Record<string, unknown>[];
    expect(item).toMatchObject({ hostname: "agents.example.com", certificate: "active", certificateExpiresAt: "2026-12-01T00:00:00Z" });
  });

  it("accepts the empty strings and long change names the contract allows", async () => {
    const long = "S".repeat(400);
    const item = auditEvent({ actor: "", actorDisplayName: "", requestId: "", changes: { env: null, secretRefs: { added: [long], removed: [] }, size: null } });
    const { client } = recorder(() => json(eventsPage({ name: "", events: [item] })));
    const result = await events(client) as { name: string; events: Record<string, unknown>[] };
    expect(result.name).toBe("");
    expect(result.events[0]).toMatchObject({ actor: "", actorDisplayName: "", requestId: "" });
    expect((result.events[0]!.changes as { secretRefs: { added: string[] } }).secretRefs.added).toEqual([long]);
  });

  it("an empty event list is a valid page", async () => {
    const { client } = recorder(() => json(eventsPage({ events: [], integrity: { count: 0, headHash: null, verified: true, firstBreak: null, matchesTombstone: null } })));
    expect((await events(client) as { events: unknown[] }).events).toEqual([]);
  });

  const broken: readonly [string, () => unknown][] = [
    ["not an object", () => [1, 2]],
    ["a missing events list", () => { const page = eventsPage(); delete page.events; return page; }],
    ["events that are not a list", () => eventsPage({ events: {} })],
    ["a missing integrity block", () => { const page = eventsPage(); delete page.integrity; return page; }],
    ["another deployment's id", () => eventsPage({ deploymentId: "dep-ffffffffffffffff" })],
    ["another schema version", () => eventsPage({ schemaVersion: "omega-workspace-deployments/v2" })],
    ["a missing name", () => { const page = eventsPage(); delete page.name; return page; }],
    ["a missing deleted field", () => { const page = eventsPage(); delete page.deleted; return page; }],
    ["an event without a required field (actor)", () => { const item = auditEvent(); delete item.actor; return eventsPage({ events: [item] }); }],
    ["an event without a nullable required field (message)", () => { const item = auditEvent(); delete item.message; return eventsPage({ events: [item] }); }],
    ["an event with a non-integer seq", () => eventsPage({ events: [auditEvent({ seq: 1.5 })] })],
    ["an event with a bad timestamp", () => eventsPage({ events: [auditEvent({ at: "yesterday" })] })],
    ["an event with a bad hash", () => eventsPage({ events: [auditEvent({ hash: "not-hex" })] })],
    ["an event with a revision of 0", () => eventsPage({ events: [auditEvent({ revision: 0 })] })],
    ["an event with malformed changes", () => eventsPage({ events: [auditEvent({ changes: { env: { added: "FLAG" }, secretRefs: null, size: null } })] })],
    ["an integrity block with a string count", () => eventsPage({ integrity: { count: "2", headHash: HASH, verified: true, firstBreak: null, matchesTombstone: null } })],
    ["a malformed tombstone", () => eventsPage({ deleted: { at: "2026-11-18T12:00:00Z", by: "user_9" } })]
  ];
  it.each(broken.map(([label, body]) => ({ label, body })))("refuses $label as an invalid response", async ({ body }) => {
    const { client } = recorder(() => json(body()));
    const error = await failure(events(client));
    expect(error.code).toBe("invalid_response");
    expect(error.message).toContain("invalid");
  });

  it("refuses an id that is not one safe path segment before any request", async () => {
    const { calls, client } = recorder(() => json(eventsPage()));
    const error = await failure(events(client, "../other"));
    expect(error.code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });

  it("maps a 404 to not_found without retrying", async () => {
    const { calls, client } = recorder(() => json({ code: "not_found", message: "Unknown deployment" }, 404));
    const error = await failure(events(client));
    expect(error.code).toBe("not_found");
    expect(calls).toHaveLength(1);
  });

  it("sends a 503 once: no retry", async () => {
    const { calls, client } = recorder(() => json({ code: "unavailable" }, 503));
    await failure(events(client));
    expect(calls).toHaveLength(1);
  });
});
