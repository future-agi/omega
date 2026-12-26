import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryMemoryStore, InMemoryTraceSink, inputStep, outputStep, tool, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { checkResponse, exerciseMemoryWrite, STUDIO_RECEIPT_HEADER, StudioClient, studioAuthorization, studioOpenApiDocument,
  type StudioReceiptList, type StudioShapeCall } from "@omega/studio-protocol";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(withAgent = false) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-memory-write-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const memory = new InMemoryMemoryStore();
  const remember = tool({
    name: "remember", description: "Remember a conversation preference.", inputSchema: {},
    execute: async (_input, context) => {
      const saved = await context.remember({ scope: "session", sessionId: context.sessionId,
        ...(context.userId === undefined ? {} : { ownerId: context.userId }),
        ...(context.workspaceId === undefined ? {} : { workspaceId: context.workspaceId }),
        content: "Prefers concise answers", tags: ["preference"], importance: 0.8 });
      return { saved: saved.id };
    }
  });
  const model = functionModel({ id: "memory-delete-scripted", respond: async (request) =>
    request.messages.some((message) => message.role === "tool") ? "Remembered." :
      { content: "", toolCalls: [{ id: "remember-call", name: "remember", arguments: {} }] }
  });
  const helper = agent({ id: "memory-helper", name: "Helper", model: model.id, instructions: "Remember.", tools: [remember], memory: false });
  const definition = defineWorkflow({ id: "memory-workflow", name: "Memory", steps: [inputStep("input"), agentStep("remember", helper), outputStep("output")],
    edges: [workflowEdge("input", "remember"), workflowEdge("remember", "output")] });
  const app = createOmega({ providers: [model], memory, trace: new InMemoryTraceSink() });
  // Studio entries carry normalized AgentSpecs, not the authoring wrapper returned by agent().
  const entries: StudioProjectEntry[] = [true, false].map((exposeMemory) => ({
    id: exposeMemory ? "native" : "opaque", kind: "workflow", label: "Memory", source: { module: "./memory.ts", export: "workflow" },
    body: { workflow: definition.workflow, agents: withAgent ? [helper.spec] : [], tools: [], ...(withAgent ? { agent: helper.spec } : {}), fixture: { workflow: definition.workflow, definition: definition as never,
      app: (exposeMemory ? app : { runWorkflow: app.runWorkflow.bind(app), resumeWorkflow: app.resumeWorkflow.bind(app) }) as never } }
  }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project: { name: "memory-write-test", root: dir, source: "manifest", secretValues: [], entries }, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const call: StudioShapeCall = async (method, url, init = {}) => {
    const response = await fetch(server.url + url, { method, headers: {
      ...(init.token === false ? {} : { authorization: studioAuthorization(server.token) }),
      ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...init.headers
    }, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
    const text = await response.text();
    const checked = checkResponse(studioOpenApiDocument(), method.toLowerCase() as "delete" | "patch" | "post", url, response.status, response.headers.get("content-type") ?? "", text);
    expect(checked.violations, `${method} ${url}: ${response.status}`).toEqual([]);
    return { status: response.status, body: JSON.parse(text) as unknown, text, headers: response.headers };
  };
  return { memory, client, call, devStore };
}

async function run(client: StudioClient, sessionId?: string, entryId = "native") {
  const thread = await client.createThread({ entryId });
  const result = await client.runOnThread(thread.id, { input: "Remember my preference", userId: "reader", workspaceId: "workspace",
    ...(sessionId === undefined ? {} : { sessionId }) });
  expect(result.status).toBe("succeeded");
  const visible = await client.getRunMemory(result.id);
  return { id: result.id, threadId: thread.id, records: visible.available ? visible.records : [] };
}
const memoryPath = (runId: string, recordId: string) => `/studio/v1/runs/${encodeURIComponent(runId)}/memory/${encodeURIComponent(recordId)}`;

describe("POST run memory through the in-process Studio server", () => {
  it.each([undefined, "explicit-session"])("creates trimmed memory for the run session %s and no other session", async (sessionId) => {
    const { client, memory } = await start();
    const selected = await run(client, sessionId), other = await run(client);
    const put = vi.spyOn(memory, "put");
    const { record } = await client.createRunMemory(selected.id, { content: "  A new preference  ", tags: ["manual"] });
    expect(record).toMatchObject({ scope: "session", content: "A new preference", tags: ["manual"] });
    expect(put).toHaveBeenCalledTimes(1);
    const stored = (await memory.list()).find((item) => item.id === record.id);
    expect(stored).toMatchObject({ sessionId: sessionId ?? selected.threadId, ownerId: "reader", workspaceId: "workspace" });
    // A carried workflow agent does not bind the whole run to that agent's memory scope.
    expect(stored?.agentId).toBeUndefined();
    const own = await client.getRunMemory(selected.id), foreign = await client.getRunMemory(other.id);
    expect(own).toMatchObject({ writableScopes: ["session", "user", "workspace"] });
    expect(own.available && own.records).toContainEqual({ ...record, changeable: true, shared: false });
    expect(foreign.available && foreign.records.some((item) => item.id === record.id)).toBe(false);
  });

  it("offers only bound scopes and preserves the run org and agent on create", async () => {
    const { client, memory, devStore } = await start(true);
    const selected = await run(client, "shared-session"), other = await run(client, "shared-session");
    const get = devStore.index.get.bind(devStore.index);
    vi.spyOn(devStore.index, "get").mockImplementation((id) => {
      const indexed = get(id);
      return id === selected.id && indexed?.input !== undefined ? { ...indexed, input: { ...indexed.input, orgId: "own-org" } } : indexed;
    });
    const listed = await client.getRunMemory(selected.id);
    expect(listed).toMatchObject({ writableScopes: ["session", "user", "workspace", "agent", "org"] });
    for (const scope of ["session", "user", "workspace", "agent", "org"] as const) {
      const { record } = await client.createRunMemory(selected.id, { content: "Organization fact", scope });
      expect((await memory.list()).find((item) => item.id === record.id)).toMatchObject({ orgId: "own-org", agentId: "memory-helper", scope });
      expect((await client.getRunMemory(selected.id))).toMatchObject({ records: expect.arrayContaining([{ ...record, changeable: true, shared: false }]) });
      const foreign = await client.getRunMemory(other.id);
      expect(foreign.available && foreign.records.some((item) => item.id === record.id)).toBe(false);
    }
  });

  it("keeps what is added for the user, the workspace or the agent for later conversations, and only the conversation's own in it", async () => {
    const { client, memory } = await start(true);
    const first = await run(client), later = await run(client);
    const added = new Map<string, string>();
    for (const scope of ["session", "user", "workspace", "agent"] as const) {
      const { record } = await client.createRunMemory(first.id, { content: `Known at scope ${scope}`, scope });
      added.set(scope, record.id);
      expect((await memory.list()).find((item) => item.id === record.id)?.sessionId, scope).toBe(scope === "session" ? first.threadId : undefined);
    }
    const listed = async (id: string) => {
      const answer = await client.getRunMemory(id);
      return [...added].filter(([, recordId]) => answer.available && answer.records.some((item) => item.id === recordId)).map(([scope]) => scope);
    };
    expect(await listed(first.id)).toEqual(["session", "user", "workspace", "agent"]);
    expect(await listed(later.id)).toEqual(["user", "workspace", "agent"]);
    // Whoever added one can still change and delete it, also from the later conversation.
    const changed = await client.updateRunMemory(later.id, added.get("agent")!, { content: "Known to the agent" });
    expect(changed.record.content).toBe("Known to the agent");
    await expect(client.deleteRunMemory(later.id, added.get("user")!)).resolves.toBeDefined();
  });

  it("replays creation once with one receipt and refuses a conflicting key", async () => {
    const { client, call, memory } = await start();
    const selected = await run(client), url = `/studio/v1/runs/${selected.id}/memory`;
    const init = { body: { content: "Added once" }, headers: { "idempotency-key": "create-memory-once" } };
    const response = await call("POST", url, init), replay = await call("POST", url, init);
    expect(response.status).toBe(201); expect(replay.status).toBe(201); expect(replay.body).toEqual(response.body);
    expect(response.headers.get(STUDIO_RECEIPT_HEADER)).toBeTruthy();
    expect(replay.headers.get(STUDIO_RECEIPT_HEADER)).toBe(response.headers.get(STUDIO_RECEIPT_HEADER));
    expect((await call("POST", url, { ...init, body: { content: "Different" } })).status).toBe(422);
    const receipts = await client.send<StudioReceiptList>("GET", `/studio/v1/receipts?runId=${selected.id}`);
    expect(receipts.receipts.filter((receipt) => receipt.operationId === "createRunMemory")).toMatchObject([{ summary: "Added a memory", runId: selected.id, threadId: selected.threadId }]);
    expect(await memory.list()).toHaveLength(2);
  });

  it.each([
    {}, null, [], { content: "" }, { content: " \n " }, { content: 1 }, { content: "x".repeat(10001) },
    { content: "x", tags: "tag" }, { content: "x", tags: [1] }, { content: "x", tags: Array(21).fill("tag") }, { content: "x", tags: ["x".repeat(65)] },
    { content: "x", scope: "global" }, { content: "x", scope: "org" }, { content: "x", scope: "agent" },
    ...["sessionId", "ownerId", "workspaceId", "orgId", "agentId", "id"].map((field) => ({ content: "x", [field]: "foreign" }))
  ].map((body) => ({ body })))("rejects invalid create body $body without writing or a receipt", async ({ body }) => {
    const { client, call, memory } = await start();
    const selected = await run(client), put = vi.spyOn(memory, "put");
    const response = await call("POST", `/studio/v1/runs/${selected.id}/memory`, { body });
    expect(response.status).toBe(400); expect(response.body).toMatchObject({ error: { code: "invalid_request" } });
    expect(response.headers.get(STUDIO_RECEIPT_HEADER)).toBeNull(); expect(put).not.toHaveBeenCalled();
  });

  it("exercises every declared POST status through the shape-suite memory pass", async () => {
    const { client, call } = await start();
    const selected = await run(client), opaque = await run(client, undefined, "opaque"), statuses = new Set<number>();
    await exerciseMemoryWrite(async (...args) => { const response = await call(...args); if (args[0] === "POST") statuses.add(response.status); return response; }, {
      runId: selected.id, recordId: selected.records[0]!.id, unavailableRunId: opaque.id
    });
    expect([...statuses].sort()).toEqual([201, 400, 401, 403, 404, 409, 422]);
  });
});

describe("PATCH run memory through the in-process Studio server", () => {
  it.each([undefined, "explicit-session"])("supersedes in scope using session %s with a new id, preserving identities and never deleting", async (sessionId) => {
    const { client, call, memory } = await start();
    const selected = await run(client, sessionId);
    const [before] = await memory.list();
    expect(before).toBeDefined();
    const put = vi.spyOn(memory, "put"), deletion = vi.spyOn(memory, "delete");
    const patch = { content: "Prefers detailed answers", tags: ["preference", "updated"] };
    const response = await call("PATCH", memoryPath(selected.id, before!.id), { body: patch });
    expect(response.status).toBe(200);
    expect(put).toHaveBeenCalledTimes(1); expect(deletion).not.toHaveBeenCalled();
    const stored = await memory.list(), edited = stored.find((item) => item.id !== before!.id)!;
    expect(stored).toHaveLength(2);
    expect(stored.find((item) => item.id === before!.id)).toEqual(before);
    expect(edited).toEqual({ ...before, ...patch, id: expect.any(String), createdAt: expect.any(String), updatedAt: expect.any(String),
      metadata: { ...before!.metadata, supersedes: [before!.id] } });
    const publicRecord = { ...selected.records[0], ...patch, id: edited.id, createdAt: edited.createdAt, metadata: edited.metadata };
    const { changeable, shared, ...mutationRecord } = publicRecord;
    expect({ changeable, shared }).toEqual({ changeable: true, shared: false });
    expect(response.body).toEqual({ record: mutationRecord });
    expect(await client.getRunMemory(selected.id)).toEqual({ available: true, writableScopes: ["session", "user", "workspace"], records: [publicRecord] });
  });

  it.each([
    { name: "minimum content", patch: { content: "x" } },
    { name: "maximum content", patch: { content: "x".repeat(10_000) } },
    { name: "empty tags", patch: { tags: [] } },
    { name: "maximum tags and tag length", patch: { tags: Array.from({ length: 20 }, (_, index) => `${index}`.padEnd(64, "x")) } }
  ])("accepts a partial edit at the limits and preserves omitted fields: $name", async ({ patch }) => {
    const { client, call, memory } = await start();
    const selected = await run(client);
    const [before] = await memory.list();
    const response = await call("PATCH", memoryPath(selected.id, before!.id), { body: patch });
    expect(response.status).toBe(200);
    const stored = await memory.list(), edited = stored.find((item) => item.id !== before!.id)!;
    expect(stored).toHaveLength(2);
    expect(edited).toEqual({ ...before, ...patch, id: expect.any(String), createdAt: expect.any(String), updatedAt: expect.any(String),
      metadata: { ...before!.metadata, supersedes: [before!.id] } });
    const publicRecord = { ...selected.records[0], ...patch, id: edited.id, createdAt: edited.createdAt, metadata: edited.metadata };
    const { changeable, shared, ...mutationRecord } = publicRecord;
    expect({ changeable, shared }).toEqual({ changeable: true, shared: false });
    expect(response.body).toEqual({ record: mutationRecord });
    expect(await client.getRunMemory(selected.id)).toEqual({ available: true, writableScopes: ["session", "user", "workspace"], records: [publicRecord] });
  });

  it("edits through the typed client, preserving metadata across a supersession chain", async () => {
    const { client, memory } = await start();
    const selected = await run(client);
    const original = await memory.put({ scope: "session", sessionId: selected.threadId, ownerId: "reader", workspaceId: "workspace",
      content: "Original", tags: ["keep"], importance: 0.7, metadata: { source: "manual" } });
    const first = await client.updateRunMemory(selected.id, original.id, { content: "First edit" });
    const second = await client.updateRunMemory(selected.id, first.record.id, { content: "Second edit" });
    expect(first.record.id).not.toBe(original.id); expect(second.record.id).not.toBe(first.record.id);
    expect(second.record.metadata).toEqual({ source: "manual", supersedes: [first.record.id] });
    const listed = await client.getRunMemory(selected.id);
    expect(listed.available && listed.records.map((item) => item.id).sort()).toEqual([selected.records[0]!.id, second.record.id].sort());
    expect(await memory.list()).toHaveLength(4);
  });

  it("replays a keyed edit without creating a second superseding copy", async () => {
    const { client, call, memory } = await start();
    const selected = await run(client), url = memoryPath(selected.id, selected.records[0]!.id);
    const init = { body: { content: "Updated once" }, headers: { "idempotency-key": "edit-memory-once" } };
    const response = await call("PATCH", url, init), replay = await call("PATCH", url, init);
    expect(response.status).toBe(200); expect(replay.status).toBe(200);
    expect(replay.body).toEqual(response.body);
    expect(response.headers.get(STUDIO_RECEIPT_HEADER)).toBeTruthy();
    expect(replay.headers.get(STUDIO_RECEIPT_HEADER)).toBe(response.headers.get(STUDIO_RECEIPT_HEADER));
    const receipts = await client.send<StudioReceiptList>("GET", `/studio/v1/receipts?runId=${selected.id}`);
    const writes = receipts.receipts.filter((receipt) => receipt.operationId === "updateRunMemory");
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ summary: "Edited a memory", runId: selected.id, threadId: selected.threadId });
    expect(await memory.list()).toHaveLength(2);
  });

  it("returns 404 without updating another session's record", async () => {
    const { client, call, memory } = await start();
    const selected = await run(client), other = await run(client);
    const before = await memory.list();
    const put = vi.spyOn(memory, "put"), deletion = vi.spyOn(memory, "delete");
    const response = await call("PATCH", memoryPath(selected.id, other.records[0]!.id), { body: { content: "Not mine" } });
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: "not_found" } });
    expect(response.headers.get(STUDIO_RECEIPT_HEADER)).toBeNull();
    expect(put).not.toHaveBeenCalled(); expect(deletion).not.toHaveBeenCalled();
    expect(await memory.list()).toEqual(before);
  });

  it("returns 404 without updating another org's record in the same session", async () => {
    const { client, call, memory } = await start();
    const selected = await run(client);
    const foreign = await memory.put({ scope: "session", sessionId: selected.threadId, ownerId: "reader", workspaceId: "workspace", orgId: "other-org",
      content: "Another org's fact", tags: [], importance: 0.5 });
    const before = await memory.list();
    const put = vi.spyOn(memory, "put"), deletion = vi.spyOn(memory, "delete");
    const response = await call("PATCH", memoryPath(selected.id, foreign.id), { body: { tags: ["not-mine"] } });
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: { code: "not_found" } });
    expect(response.headers.get(STUDIO_RECEIPT_HEADER)).toBeNull();
    expect(put).not.toHaveBeenCalled(); expect(deletion).not.toHaveBeenCalled();
    expect(await memory.list()).toEqual(before);
  });

  it("returns 404 when the tenant view refuses superseding a readable shared record", async () => {
    const { client, call, memory } = await start();
    const selected = await run(client);
    const shared = await memory.put({ scope: "global", content: "Shared policy", tags: [], importance: 0.7 });
    const before = await memory.list(), put = vi.spyOn(memory, "put"), deletion = vi.spyOn(memory, "delete");
    const response = await call("PATCH", memoryPath(selected.id, shared.id), { body: { content: "Not my policy" } });
    expect(response.status).toBe(404);
    expect(put).not.toHaveBeenCalled(); expect(deletion).not.toHaveBeenCalled();
    expect(await memory.list()).toEqual(before);
  });

  it("returns 409 memory_unavailable for an opaque entry without updating its store", async () => {
    const { client, call, memory } = await start();
    const selected = await run(client, undefined, "opaque");
    const before = await memory.list();
    const put = vi.spyOn(memory, "put"), deletion = vi.spyOn(memory, "delete");
    const response = await call("PATCH", memoryPath(selected.id, "any-record"), { body: { content: "Changed" } });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: "memory_unavailable" } });
    expect(response.headers.get(STUDIO_RECEIPT_HEADER)).toBeNull();
    expect(put).not.toHaveBeenCalled(); expect(deletion).not.toHaveBeenCalled();
    expect(await memory.list()).toEqual(before);
  });

  it.each([
    { name: "empty object", body: {} }, { name: "null", body: null }, { name: "array", body: [] }, { name: "string", body: "text" },
    { name: "empty content", body: { content: "" } }, { name: "long content", body: { content: "x".repeat(10_001) } },
    { name: "non-string content", body: { content: 1 } }, { name: "non-array tags", body: { tags: "tag" } },
    { name: "non-string tag", body: { tags: [1] } }, { name: "long tag", body: { tags: ["x".repeat(65)] } },
    { name: "too many tags", body: { tags: Array(21).fill("tag") } }, { name: "id change", body: { content: "valid", id: "replacement" } },
    { name: "scope change", body: { content: "valid", scope: "global" } }, { name: "org change", body: { content: "valid", orgId: "other-org" } },
    { name: "unknown field", body: { content: "valid", unknown: true } }
  ])("returns 400 for an invalid edit body without changing the store: $name", async ({ body }) => {
    const { client, call, memory } = await start();
    const selected = await run(client);
    const before = await memory.list();
    const put = vi.spyOn(memory, "put"), deletion = vi.spyOn(memory, "delete");
    const response = await call("PATCH", memoryPath(selected.id, selected.records[0]!.id), { body });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: { code: "invalid_request" } });
    expect(response.headers.get(STUDIO_RECEIPT_HEADER)).toBeNull();
    expect(put).not.toHaveBeenCalled(); expect(deletion).not.toHaveBeenCalled();
    expect(await memory.list()).toEqual(before);
  });

  it("returns 404 for an edit of a missing run or record", async () => {
    const { client, call } = await start();
    const selected = await run(client);
    const init = { body: { content: "Changed" } };
    expect((await call("PATCH", memoryPath("missing-run", "missing-record"), init)).status).toBe(404);
    expect((await call("PATCH", memoryPath(selected.id, "missing-record"), init)).status).toBe(404);
  });

  it("exercises every declared PATCH status through the shape-suite memory pass", async () => {
    const { client, call } = await start();
    const selected = await run(client), opaque = await run(client, undefined, "opaque");
    const statuses = new Set<number>();
    await exerciseMemoryWrite(async (...args) => {
      const response = await call(...args);
      if (args[0] === "PATCH") statuses.add(response.status);
      return response;
    }, { runId: selected.id, recordId: selected.records[0]!.id, unavailableRunId: opaque.id });
    expect([...statuses].sort()).toEqual([200, 400, 401, 403, 404, 409, 422]);
  });
});

describe("DELETE run memory through the in-process Studio server", () => {
  it.each([undefined, "explicit-session"])("deletes in scope using session %s and writes exactly one calm receipt", async (sessionId) => {
    const { client, call } = await start();
    const selected = await run(client, sessionId);
    const url = memoryPath(selected.id, selected.records[0]!.id);
    const response = await call("DELETE", url, { headers: { "idempotency-key": "delete-memory-once" } });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ deleted: true });
    expect(response.headers.get(STUDIO_RECEIPT_HEADER)).toBeTruthy();
    const replay = await call("DELETE", url, { headers: { "idempotency-key": "delete-memory-once" } });
    expect(replay.status).toBe(200);
    expect(replay.headers.get(STUDIO_RECEIPT_HEADER)).toBe(response.headers.get(STUDIO_RECEIPT_HEADER));
    expect(await client.getRunMemory(selected.id)).toEqual({ available: true, writableScopes: ["session", "user", "workspace"], records: [] });
    const receipts = await client.send<StudioReceiptList>("GET", `/studio/v1/receipts?runId=${selected.id}`);
    const writes = receipts.receipts.filter((receipt) => receipt.operationId === "deleteRunMemory");
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ id: response.headers.get(STUDIO_RECEIPT_HEADER), summary: "Deleted a memory", runId: selected.id, threadId: selected.threadId });
  });

  it("returns 404 without deleting another session's record or leaving a write receipt", async () => {
    const { client, call, memory } = await start();
    const selected = await run(client);
    const other = await run(client);
    const deletion = vi.spyOn(memory, "delete");
    const response = await call("DELETE", memoryPath(selected.id, other.records[0]!.id));
    expect(response.status).toBe(404);
    expect(response.headers.get(STUDIO_RECEIPT_HEADER)).toBeNull();
    expect(deletion).not.toHaveBeenCalled();
    expect((await client.getRunMemory(other.id))).toMatchObject({ available: true, records: other.records });
    const receipts = await client.send<StudioReceiptList>("GET", `/studio/v1/receipts?runId=${selected.id}`);
    expect(receipts.receipts.filter((receipt) => receipt.operationId === "deleteRunMemory")).toEqual([]);
  });

  it("returns 404 without deleting another org's record visible to the same session and owner", async () => {
    const { client, call, memory } = await start();
    const selected = await run(client);
    const foreign = await memory.put({ scope: "session", sessionId: selected.threadId, ownerId: "reader", workspaceId: "workspace", orgId: "other-org",
      content: "Another org's fact", tags: [], importance: 0.5 });
    const deletion = vi.spyOn(memory, "delete");
    const response = await call("DELETE", memoryPath(selected.id, foreign.id));
    expect(response.status).toBe(404);
    expect(response.headers.get(STUDIO_RECEIPT_HEADER)).toBeNull();
    expect(deletion).not.toHaveBeenCalled();
  });

  it("returns 409 memory_unavailable for an opaque entry without touching its store", async () => {
    const { client, call, memory } = await start();
    const selected = await run(client, undefined, "opaque");
    const deletion = vi.spyOn(memory, "delete");
    const response = await call("DELETE", memoryPath(selected.id, "any-record"));
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: "memory_unavailable" } });
    expect(response.headers.get(STUDIO_RECEIPT_HEADER)).toBeNull();
    expect(deletion).not.toHaveBeenCalled();
  });

  it("deletes through the typed client and reports an already deleted record as 404", async () => {
    const { client } = await start();
    const selected = await run(client);
    const recordId = selected.records[0]!.id;
    expect(await client.deleteRunMemory(selected.id, recordId)).toEqual({ deleted: true });
    await expect(client.deleteRunMemory(selected.id, recordId)).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("returns 404 for a missing run and for a missing record", async () => {
    const { client, call } = await start();
    const selected = await run(client);
    expect((await call("DELETE", memoryPath("missing-run", "missing-record"))).status).toBe(404);
    expect((await call("DELETE", memoryPath(selected.id, "missing-record"))).status).toBe(404);
  });

  it("exercises every declared delete status through the shape-suite memory pass", async () => {
    const { client, call } = await start();
    const selected = await run(client);
    const opaque = await run(client, undefined, "opaque");
    const statuses = new Set<number>();
    await exerciseMemoryWrite(async (...args) => { const response = await call(...args); if (args[0] === "DELETE") statuses.add(response.status); return response; }, {
      runId: selected.id, recordId: selected.records[0]!.id, unavailableRunId: opaque.id
    });
    expect([...statuses].sort()).toEqual([200, 400, 401, 403, 404, 409, 422]);
  });
});
