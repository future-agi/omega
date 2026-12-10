import { describe, expect, it } from "vitest";
import { restRequest, restResponse, restStreamFrame } from "./a2a-rest.js";
import { handlePushConfig, MemoryPushConfigStore } from "./a2a-push.js";

const request = (method: string, path: string, query = "", body?: unknown) =>
  restRequest(method, path, new URLSearchParams(query), body);
const invalid = { error: { status: 400, code: "INVALID_ARGUMENT", message: expect.any(String) } };
const message = { message: { messageId: "m1", role: "ROLE_USER", parts: [{ text: "Hello" }] },
  configuration: { returnImmediately: true, historyLength: 0 } };

describe("HTTP+JSON request translation", () => {
  it("maps SendMessage without adding a JSON-RPC envelope or mutating its body", () => {
    const body = Object.freeze(message);
    const translated = request("POST", "/message:send", "", body);
    expect(translated).toEqual({ rpcMethod: "SendMessage", params: message });
    if ("params" in translated) expect(translated.params).toBe(body);
  });
  it.each([undefined, null, [], "hello", 1])("rejects non-object SendMessage body %j", (body) => {
    expect(request("POST", "/message:send", "", body)).toEqual(invalid);
  });
  it("maps GetTask, decoding the identifier exactly once and converting historyLength", () => {
    expect(request("GET", "/tasks/run%3A1", "historyLength=0")).toEqual({
      rpcMethod: "GetTask", params: { id: "run:1", historyLength: 0 }
    });
    expect(request("GET", "/tasks/run-1")).toEqual({ rpcMethod: "GetTask", params: { id: "run-1" } });
  });
  it.each([undefined, {}])("maps a bodyless or empty CancelTask request %j", (body) => {
    expect(request("POST", "/tasks/run%3A1:cancel", "", body)).toEqual({
      rpcMethod: "CancelTask", params: { id: "run:1" }
    });
  });
  it("passes cancellation metadata to semantic validation without letting the body replace the path id", () => {
    expect(request("POST", "/tasks/run-1:cancel", "", { metadata: { reason: "stop" } })).toEqual({
      rpcMethod: "CancelTask", params: { metadata: { reason: "stop" }, id: "run-1" }
    });
    expect(request("POST", "/tasks/run-1:cancel", "", { id: "another" })).toEqual(invalid);
  });
  it.each([null, [], false, ""]) ("rejects malformed cancellation body %j", (body) => {
    expect(request("POST", "/tasks/run-1:cancel", "", body)).toEqual(invalid);
  });
  it("maps ListTasks with every camelCase filter and URL-decodes string values", () => {
    const query = new URLSearchParams({ contextId: "ctx/a+b", status: "TASK_STATE_WORKING", pageSize: "100",
      pageToken: "cursor+/=", historyLength: "12", statusTimestampAfter: "2026-11-09T10:30:00.123456789Z",
      includeArtifacts: "true" });
    expect(restRequest("GET", "/tasks", query, undefined)).toEqual({ rpcMethod: "ListTasks", params: {
      contextId: "ctx/a+b", status: "TASK_STATE_WORKING", pageSize: 100, pageToken: "cursor+/=", historyLength: 12,
      statusTimestampAfter: "2026-11-09T10:30:00.123456789Z", includeArtifacts: true
    } });
    expect(query.get("pageSize")).toBe("100");
  });
  it("leaves defaults to the RPC core and preserves false and empty pagination values", () => {
    expect(request("GET", "/tasks")).toEqual({ rpcMethod: "ListTasks", params: {} });
    expect(request("GET", "/tasks", "includeArtifacts=false&pageToken=&pageSize=1")).toEqual({
      rpcMethod: "ListTasks", params: { includeArtifacts: false, pageToken: "", pageSize: 1 }
    });
  });
  it("preserves timestamp and enum strings for the RPC core's semantic validation", () => {
    expect(request("GET", "/tasks", "status=not-a-state&statusTimestampAfter=not-a-time")).toEqual({
      rpcMethod: "ListTasks", params: { status: "not-a-state", statusTimestampAfter: "not-a-time" }
    });
  });
  it("maps GetExtendedAgentCard even though core capability validation may refuse it", () => {
    expect(request("GET", "/extendedAgentCard")).toEqual({ rpcMethod: "GetExtendedAgentCard", params: {} });
  });
  it("HTTP+JSON routes ignore unknown query parameters but refuse a repeated or malformed known one", () => {
    expect(request("GET", "/tasks", "pageSize=1&futureField=x&futureField=y&page_size=10")).toEqual({
      rpcMethod: "ListTasks", params: { pageSize: 1 }
    });
    expect(request("GET", "/tasks/run-1", "historyLength=0&futureField=x&id=other")).toEqual({
      rpcMethod: "GetTask", params: { id: "run-1", historyLength: 0 }
    });
    expect(request("POST", "/message:send", "futureField=x", message)).toEqual({ rpcMethod: "SendMessage", params: message });
    expect(request("POST", "/message:stream", "futureField=x", message)).toEqual({
      rpcMethod: "SendStreamingMessage", params: message, streaming: true
    });
    expect(request("POST", "/tasks/run-1:cancel", "futureField=x")).toEqual({ rpcMethod: "CancelTask", params: { id: "run-1" } });
    expect(request("GET", "/extendedAgentCard", "futureField=x")).toEqual({ rpcMethod: "GetExtendedAgentCard", params: {} });
    // An ignored key never becomes a params field, including an inherited name.
    const inherited = request("GET", "/tasks", "__proto__=x&constructor=y&toString=z");
    expect(inherited).toEqual({ rpcMethod: "ListTasks", params: {} });
    if ("params" in inherited) expect(Object.keys(inherited.params as object)).toEqual([]);
    for (const query of ["pageSize=1&pageSize=2&futureField=x", "pageSize=0&futureField=x", "historyLength=-1&futureField=x",
      "includeArtifacts=1&futureField=x", "status=a&status=b&futureField=x"]) {
      expect(request("GET", "/tasks", query)).toEqual(invalid);
    }
    for (const query of ["historyLength=1&historyLength=2&futureField=x", "historyLength=x&futureField=x"]) {
      expect(request("GET", "/tasks/run-1", query)).toEqual(invalid);
    }
  });
  it.each(["pageSize=0", "pageSize=101", "pageSize=-1", "pageSize=1.5", "pageSize=1e2", "pageSize=0x10",
    "pageSize=", "pageSize=%20", "pageSize=%2B1", "pageSize=Infinity", "historyLength=-1",
    "historyLength=9007199254740992", "historyLength=1x", "includeArtifacts=TRUE", "includeArtifacts=1",
    "includeArtifacts=", "pageSize=1&pageSize=2", "status=a&status=b",
    "contextId=a&contextId=b", "statusTimestampAfter=a&statusTimestampAfter=b"]) (
    "rejects malformed or duplicate query parameters: %s", (query) => {
      expect(request("GET", "/tasks", query)).toEqual(invalid);
    }
  );
  it.each(["historyLength=-1", "historyLength=2.5", "historyLength=", "historyLength=1&historyLength=2"])(
    "restricts GetTask query fields: %s", (query) => {
    expect(request("GET", "/tasks/run-1", query)).toEqual(invalid);
  });
  it.each([["POST", "/message:send"], ["POST", "/tasks/run-1:cancel"], ["GET", "/extendedAgentCard"]])(
    "ignores a query field %s %s does not define", (method, path) => {
      expect(request(method, path, "historyLength=1", {})).toEqual(request(method, path, "", {}));
      expect(request(method, path, "historyLength=1", {})).not.toEqual(invalid);
    }
  );
  it.each(["", "/", "/nope", "/tasks/", "/tasks/r1/extra", "/tasks/r1:unknown", "/message:other",
    "/extendedAgentCard/", "/tasks/r1/pushNotificationConfigs/"]) ("returns 404 for %s", (path) => {
    expect(request("GET", path)).toEqual({ error: { status: 404, code: "NOT_FOUND", message: expect.any(String) } });
  });
  it.each([["GET", "/message:send"], ["POST", "/tasks"], ["POST", "/tasks/r1"],
    ["GET", "/tasks/r1:cancel"], ["POST", "/extendedAgentCard"], ["GET", "/message:stream"],
    ["GET", "/tasks/r1:subscribe"], ["DELETE", "/tasks/r1"]])("returns 405 for %s %s", (method, path) => {
    expect(request(method, path)).toEqual({ error: { status: 405, code: "METHOD_NOT_ALLOWED", message: expect.any(String) } });
  });
  // B2 replaces only B1's two deferred-501 expectations; the route cases remain covered.
  it.each([
    ["/message:stream", "SendStreamingMessage", message, message],
    ["/tasks/r1:subscribe", "SubscribeToTask", undefined, { id: "r1" }]
  ] as const)("enables the formerly deferred streaming route %s", (path, rpcMethod, body, params) => {
    expect(request("POST", path, "", body)).toEqual({ rpcMethod, params, streaming: true });
  });
  it.each(["/tasks/%", "/tasks/%FF", "/tasks/a%2Fb", "/tasks/a%00b", "/tasks/%252F", "/tasks/%20",
    `/tasks/${"a".repeat(257)}`]) ("rejects malformed or unsupported task identifiers: %s", (path) => {
    expect(request("GET", path)).toEqual(invalid);
  });
});

describe("HTTP+JSON response translation", () => {
  it.each([
    ["SendMessage", { task: { id: "r1", status: { state: "TASK_STATE_WORKING" } } }],
    ["SendMessage", { message: { role: "ROLE_AGENT", parts: [{ text: "Done" }] } }],
    ["GetTask", { id: "r1", status: { state: "TASK_STATE_COMPLETED" } }],
    ["CancelTask", { id: "r1", status: { state: "TASK_STATE_CANCELED" } }],
    ["ListTasks", { tasks: [], pageSize: 50, totalSize: 0, nextPageToken: "" }],
    ["GetExtendedAgentCard", { name: "Example", version: "1" }]
  ])("returns %s results directly, without RPC wrapping", (method, result) => {
    const response = restResponse(method as string, result);
    expect(response).toEqual({ status: 200, body: result });
    expect(response.body).toBe(result);
  });
  it.each([
    [-32700, 400, "INVALID_ARGUMENT", undefined], [-32600, 400, "INVALID_ARGUMENT", undefined],
    [-32601, 501, "UNIMPLEMENTED", undefined], [-32602, 400, "INVALID_ARGUMENT", undefined],
    [-32603, 500, "INTERNAL", undefined], [-32001, 404, "NOT_FOUND", "TASK_NOT_FOUND"],
    [-32002, 400, "FAILED_PRECONDITION", "TASK_NOT_CANCELABLE"],
    [-32003, 400, "FAILED_PRECONDITION", "PUSH_NOTIFICATION_NOT_SUPPORTED"],
    [-32004, 400, "FAILED_PRECONDITION", "UNSUPPORTED_OPERATION"],
    [-32005, 400, "INVALID_ARGUMENT", "CONTENT_TYPE_NOT_SUPPORTED"],
    [-32006, 500, "INTERNAL", "INVALID_AGENT_RESPONSE"],
    [-32007, 400, "FAILED_PRECONDITION", "EXTENDED_AGENT_CARD_NOT_CONFIGURED"],
    [-32008, 400, "FAILED_PRECONDITION", "EXTENSION_SUPPORT_REQUIRED"],
    [-32009, 400, "FAILED_PRECONDITION", "VERSION_NOT_SUPPORTED"],
    [-32000, 500, "INTERNAL", undefined], [-39999, 500, "INTERNAL", undefined]
  ] as const)("maps RPC fault %s to HTTP %s / %s with canonical ErrorInfo", (code, status, name, reason) => {
    expect(restResponse("GetTask", { code, message: "Failure" })).toEqual({ status, body: { error: {
      code: status, status: name, message: "Failure",
      ...(reason ? { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "a2a-protocol.org" }] } : {})
    } } });
  });
  it("does not mistake a task's application metadata for a top-level RPC error", () => {
    const result = { id: "r1", metadata: { code: -32001, message: "User supplied" } };
    expect(restResponse("GetTask", result)).toEqual({ status: 200, body: result });
  });
  it("does not read inherited fault fields", () => {
    const inherited = Object.create({ code: -32001, message: "Not an own fault" });
    expect(restResponse("GetTask", inherited)).toEqual({ status: 200, body: inherited });
    const partial = Object.assign(Object.create({ message: "Inherited" }), { code: -32001 });
    expect(restResponse("GetTask", partial)).toEqual({ status: 200, body: partial });
  });
});

describe("HTTP+JSON streaming requests", () => {
  it("preserves the send body identity and configuration while marking streaming", () => {
    const body = Object.freeze(message);
    const translated = request("POST", "/message:stream", "", body);
    expect(translated).toEqual({ rpcMethod: "SendStreamingMessage", params: body, streaming: true });
    if ("params" in translated) expect(translated.params).toBe(body);
  });
  it.each([undefined, null, [], "hello", 1, false])("rejects non-object streaming body %j", (body) => {
    expect(request("POST", "/message:stream", "", body)).toEqual(invalid);
  });
  it.each([undefined, {}])("maps a bodyless or empty subscription %j", (body) => {
    expect(request("POST", "/tasks/run%3A1:subscribe", "", body)).toEqual({
      rpcMethod: "SubscribeToTask", params: { id: "run:1" }, streaming: true
    });
  });
  it("passes subscription fields to semantic validation without replacing the path id", () => {
    const body = Object.freeze({ tenant: "" });
    expect(request("POST", "/tasks/r1:subscribe", "", body)).toEqual({
      rpcMethod: "SubscribeToTask", params: { tenant: "", id: "r1" }, streaming: true
    });
    expect(body).toEqual({ tenant: "" });
    expect(request("POST", "/tasks/r1:subscribe", "", { id: "r2" })).toEqual(invalid);
    expect(request("POST", "/tasks/r1:subscribe", "", { id: "r1" })).toEqual(invalid);
  });
  it("does not copy inherited subscription fields", () => {
    const body = Object.assign(Object.create({ id: "wrong", tenant: "other" }), { metadata: {} });
    expect(request("POST", "/tasks/r1:subscribe", "", body)).toEqual({
      rpcMethod: "SubscribeToTask", params: { metadata: {}, id: "r1" }, streaming: true
    });
  });
  it.each([null, [], false, "", 1])("rejects malformed subscription body %j", (body) => {
    expect(request("POST", "/tasks/r1:subscribe", "", body)).toEqual(invalid);
  });
  it.each(["%", "%FF", "a%2Fb", "a%00b", "%252F", "%20", "a".repeat(257)])(
    "rejects malformed subscription identifier %s", (id) => {
      expect(request("POST", `/tasks/${id}:subscribe`)).toEqual(invalid);
    }
  );
  it.each(["/message:stream", "/tasks/r1:subscribe"])("ignores query fields %s does not define (A2A 1.0 §5.7)", (path) => {
    for (const query of ["historyLength=1", "id=other", "unknown=x", "id=a&id=b"]) {
      expect(request("POST", path, query, message)).toEqual(request("POST", path, "", message));
      expect(request("POST", path, query, message)).not.toEqual(invalid);
    }
  });
  it.each(["GET", "PUT", "DELETE"])("requires POST for both streaming routes, not %s", (method) => {
    for (const path of ["/message:stream", "/tasks/r1:subscribe"]) {
      expect(request(method, path, "", message)).toEqual({
        error: { status: 405, code: "METHOD_NOT_ALLOWED", message: "Use POST" }
      });
    }
  });
});

describe("HTTP+JSON SSE frame translation", () => {
  const envelope = (result: unknown) => ({ jsonrpc: "2.0", id: "rpc-1", result });
  const task = { id: "r1", contextId: "ctx", status: { state: "TASK_STATE_WORKING" } };
  it.each([
    { task: { id: "r1", status: { state: "TASK_STATE_WORKING" } } },
    { message: { messageId: "m1", role: "ROLE_AGENT", parts: [{ text: "Done\n\nnext" }] } },
    { statusUpdate: { taskId: "r1", status: { state: "TASK_STATE_COMPLETED" } } },
    { artifactUpdate: { taskId: "r1", artifact: { parts: [{ text: "output" }] }, lastChunk: true } }
  ])("emits the StreamResponse only for %j", (result) => {
    const frame = Object.freeze(envelope(Object.freeze(result)));
    expect(restStreamFrame(frame)).toBe(`data: ${JSON.stringify(result)}\n\n`);
  });
  it("keeps task, artifact and terminal status frame order", () => {
    const results = [{ task }, { artifactUpdate: { taskId: "r1", artifact: { parts: [{ text: "ok" }] } } },
      { statusUpdate: { taskId: "r1", status: { state: "TASK_STATE_COMPLETED" } } }];
    expect(results.map((result) => restStreamFrame(envelope(result))).join(""))
      .toBe(results.map((result) => `data: ${JSON.stringify(result)}\n\n`).join(""));
  });
  it.each([
    [-32602, 400, "INVALID_ARGUMENT", undefined],
    [-32001, 404, "NOT_FOUND", "TASK_NOT_FOUND"],
    [-32004, 400, "FAILED_PRECONDITION", "UNSUPPORTED_OPERATION"],
    [-32603, 500, "INTERNAL", undefined],
    [-39999, 500, "INTERNAL", undefined]
  ] as const)("maps streaming fault %s to the section 11.6 body", (code, status, name, reason) => {
    const body = { error: { code: status, status: name, message: "Failed\nretry",
      ...(reason ? { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "a2a-protocol.org" }] } : {})
    } };
    expect(restStreamFrame({ jsonrpc: "2.0", id: null, error: { code, message: "Failed\nretry" } }))
      .toBe(`data: ${JSON.stringify(body)}\n\n`);
  });
  it.each([undefined, null, [], "data: {}\n\n", 1, {},
    { jsonrpc: "1.0", id: 1, result: { task: {} } },
    { jsonrpc: "2.0", result: { task: {} } },
    { jsonrpc: "2.0", id: {}, result: { task: {} } },
    { jsonrpc: "2.0", id: Infinity, result: { task: {} } },
    { jsonrpc: "2.0", id: 1 },
    { jsonrpc: "2.0", id: 1, result: { task: {} }, error: { code: -32603, message: "Both" } }
  ])("ignores malformed envelopes %j", (frame) => {
    expect(restStreamFrame(frame)).toBeUndefined();
  });
  it.each([undefined, null, [], "task", {}, { task: null }, { task: [] },
    { task: {}, message: {} }, { kind: "task", id: "r1" }])("ignores non-StreamResponse results %j", (result) => {
    expect(restStreamFrame(envelope(result))).toBeUndefined();
  });
  it.each([undefined, null, [], {}, { code: "-32001", message: "bad" }, { code: -32001 },
    { code: -32001, message: 1 }, { code: Infinity, message: "bad" }])("ignores malformed faults %j", (error) => {
    expect(restStreamFrame({ jsonrpc: "2.0", id: 1, error })).toBeUndefined();
  });
  it("accepts a numeric correlation id but never emits it", () => {
    expect(restStreamFrame({ jsonrpc: "2.0", id: 0, result: { task } }))
      .toBe(`data: ${JSON.stringify({ task })}\n\n`);
  });
  it("uses own envelope, union and fault fields only", () => {
    expect(restStreamFrame(Object.create(envelope({ task })))).toBeUndefined();
    expect(restStreamFrame(Object.assign(Object.create({ result: { task } }), { jsonrpc: "2.0", id: 1 })))
      .toBeUndefined();
    expect(restStreamFrame(envelope(Object.create({ task })))).toBeUndefined();
    const fault = Object.create({ code: -32001, message: "Inherited" });
    expect(restStreamFrame({ jsonrpc: "2.0", id: 1, error: fault })).toBeUndefined();
    const partial = Object.assign(Object.create({ message: "Inherited" }), { code: -32001 });
    expect(restStreamFrame({ jsonrpc: "2.0", id: 1, error: partial })).toBeUndefined();
    const valid = Object.assign(Object.create({ error: { code: -32603, message: "Ignore" } }), envelope({ task }));
    expect(restStreamFrame(valid)).toBe(`data: ${JSON.stringify({ task })}\n\n`);
  });
  it("ignores unserializable results rather than emitting partial SSE", () => {
    const result: Record<string, unknown> = { task: {} };
    result.self = result;
    expect(restStreamFrame(envelope(result))).toBeUndefined();
  });
});


describe("HTTP+JSON push config requests", () => {
  const collection = "/tasks/run%3A1/pushNotificationConfigs";
  const item = `${collection}/cfg%3A1`;
  const config = { id: "cfg:1", url: "https://hooks.example.test/callback", token: "fixture-only",
    authentication: { scheme: "Bearer", credentials: "fixture-only" } };
  it("maps flat create fields to the modern handler without changing the body", () => {
    const body = Object.freeze({ ...config, tenant: "" });
    expect(request("POST", collection, "", body)).toEqual({
      rpcMethod: "CreateTaskPushNotificationConfig", params: { ...body, taskId: "run:1" }
    });
    expect(body).toEqual({ ...config, tenant: "" });
    expect(request("POST", collection, "", { url: config.url })).toEqual({
      rpcMethod: "CreateTaskPushNotificationConfig", params: { url: config.url, taskId: "run:1" }
    });
  });
  it("accepts a matching body taskId but rejects an attempted path override", () => {
    expect(request("POST", collection, "", { ...config, taskId: "run:1" })).toEqual({
      rpcMethod: "CreateTaskPushNotificationConfig", params: { ...config, taskId: "run:1" }
    });
    for (const taskId of ["other", null, 1, ""]) {
      expect(request("POST", collection, "", { ...config, taskId })).toEqual(invalid);
    }
  });
  it("does not copy inherited config fields or let inherited taskId replace the path", () => {
    const body = Object.assign(Object.create({ taskId: "other", id: "inherited", token: "inherited",
      authentication: {}, url: "https://ignored.example.test" }), { url: config.url });
    expect(request("POST", collection, "", body)).toEqual({
      rpcMethod: "CreateTaskPushNotificationConfig", params: { url: config.url, taskId: "run:1" }
    });
  });
  it.each([undefined, null, [], "config", 1, false])("requires an object create body: %j", (body) => {
    expect(request("POST", collection, "", body)).toEqual(invalid);
  });
  it.each(["GET", "DELETE"])("maps %s on an item with independent task and config identifiers", (method) => {
    expect(request(method, item)).toEqual({
      rpcMethod: method === "GET" ? "GetTaskPushNotificationConfig" : "DeleteTaskPushNotificationConfig",
      params: { taskId: "run:1", id: "cfg:1" }
    });
    expect(request(method, item, "tenant=")).toEqual({
      rpcMethod: method === "GET" ? "GetTaskPushNotificationConfig" : "DeleteTaskPushNotificationConfig",
      params: { taskId: "run:1", id: "cfg:1", tenant: "" }
    });
  });
  it("maps list with defaults delegated to the core and only its own pagination fields", () => {
    expect(request("GET", collection)).toEqual({ rpcMethod: "ListTaskPushNotificationConfigs", params: { taskId: "run:1" } });
    expect(request("GET", collection, "pageSize=100&pageToken=cfg%3A1&tenant=")).toEqual({
      rpcMethod: "ListTaskPushNotificationConfigs", params: { taskId: "run:1", pageSize: 100, pageToken: "cfg:1", tenant: "" }
    });
    expect(request("GET", collection, "pageSize=1&pageToken=")).toEqual({
      rpcMethod: "ListTaskPushNotificationConfigs", params: { taskId: "run:1", pageSize: 1, pageToken: "" }
    });
    // Token/tenant semantics, including unsupported tenant names, belong to handlePushConfig.
    expect(request("GET", collection, "pageToken=opaque%2B%2F%3D&tenant=other")).toEqual({
      rpcMethod: "ListTaskPushNotificationConfigs", params: { taskId: "run:1", pageToken: "opaque+/=", tenant: "other" }
    });
  });
  it.each(["pageSize=0", "pageSize=101", "pageSize=-1", "pageSize=1.5", "pageSize=1e2", "pageSize=0x10",
    "pageSize=", "pageSize=%20", "pageSize=%2B1", "pageSize=Infinity", "pageSize=9007199254740992",
    "pageSize=1&pageSize=2", "pageToken=a&pageToken=b", "tenant=&tenant=other", "page_size=1",
    "id=other", "taskId=other", "pushNotificationConfigId=other", "historyLength=0", "status=x",
    "includeArtifacts=true", "contextId=x", "unknown=x", "__proto__=x"])("rejects invalid list query %s", (query) => {
    expect(request("GET", collection, query)).toEqual(invalid);
  });
  it.each(["pageSize=1", "pageToken=cfg", "id=other", "taskId=other", "unknown=x", "tenant=&tenant=x"])(
    "rejects unsupported or duplicate item query %s", (query) => {
      for (const method of ["GET", "DELETE"]) expect(request(method, item, query)).toEqual(invalid);
    }
  );
  it.each(["pageSize=1", "pageToken=cfg", "taskId=other", "tenant=", "unknown=x"])(
    "rejects create query fields %s", (query) => {
      expect(request("POST", collection, query, config)).toEqual(invalid);
    }
  );
  it.each([{}, null, [], "body", false])("accepts bodies only on create, not %j", (body) => {
    expect(request("GET", collection, "", body)).toEqual(invalid);
    expect(request("GET", item, "", body)).toEqual(invalid);
    expect(request("DELETE", item, "", body)).toEqual(invalid);
  });
  it.each(["PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])("returns 405 on the collection for %s", (method) => {
    expect(request(method, collection, "", config)).toEqual({
      error: { status: 405, code: "METHOD_NOT_ALLOWED", message: expect.any(String) }
    });
  });
  it.each(["POST", "PUT", "PATCH", "HEAD", "OPTIONS"])("returns 405 on an item for %s", (method) => {
    expect(request(method, item, "", config)).toEqual({
      error: { status: 405, code: "METHOD_NOT_ALLOWED", message: expect.any(String) }
    });
  });
  it.each(["%", "%FF", "a%2Fb", "a%00b", "%252F", "%20", "_bad", "a".repeat(257)])(
    "rejects invalid path identifiers %s on all config operations", (id) => {
      const path = `/tasks/${id}/pushNotificationConfigs`;
      expect(request("POST", path, "", config)).toEqual(invalid);
      expect(request("GET", path)).toEqual(invalid);
      for (const method of ["GET", "DELETE"]) {
        expect(request(method, `${path}/cfg`)).toEqual(invalid);
        expect(request(method, `${collection}/${id}`)).toEqual(invalid);
      }
    }
  );
  it.each(["", "bad/id", "%3A", "_bad", "a".repeat(257), null, 1])("rejects invalid create config id %j", (id) => {
    expect(request("POST", collection, "", { ...config, id })).toEqual(invalid);
  });
  it("accepts maximum-length identifiers and decodes only path fields", () => {
    const id = "a".repeat(256);
    expect(request("GET", `/tasks/${id}/pushNotificationConfigs/${id}`)).toEqual({
      rpcMethod: "GetTaskPushNotificationConfig", params: { taskId: id, id }
    });
    expect(request("POST", collection, "", { ...config, id })).toEqual({
      rpcMethod: "CreateTaskPushNotificationConfig", params: { ...config, id, taskId: "run:1" }
    });
  });
  it.each(["/tasks//pushNotificationConfigs", "/tasks/r1/pushNotificationConfigs/",
    "/tasks/r1/pushNotificationConfigs/cfg/extra", "/tasks/r1/pushNotificationConfigs/cfg/",
    "/tasks/r1/pushNotificationConfigs//cfg", "/tasks/r1/pushNotificationConfig/cfg",
    "/tasks/r1/pushNotificationConfigs:unknown"])("returns 404 for unknown config sub-path %s", (path) => {
    for (const method of ["GET", "POST", "DELETE"]) expect(request(method, path, "", config)).toEqual({
      error: { status: 404, code: "NOT_FOUND", message: expect.any(String) }
    });
  });
});

describe("HTTP+JSON push config responses", () => {
  it.each([
    ["CreateTaskPushNotificationConfig", { taskId: "r1", id: "cfg", url: "https://hooks.example.test/callback" }],
    ["GetTaskPushNotificationConfig", { taskId: "r1", id: "cfg", url: "https://hooks.example.test/callback" }],
    ["ListTaskPushNotificationConfigs", { configs: [], nextPageToken: "" }]
  ] as const)("preserves %s result shape and identity", (method, result) => {
    expect(restResponse(method, result)).toEqual({ status: 200, body: result });
    expect(restResponse(method, result).body).toBe(result);
  });
  it("maps the modern empty delete result to 204 with no body", () => {
    expect(restResponse("DeleteTaskPushNotificationConfig", {})).toEqual({ status: 204, body: undefined });
    expect(restResponse("GetTask", {})).toEqual({ status: 200, body: {} });
  });
  it.each(["CreateTaskPushNotificationConfig", "GetTaskPushNotificationConfig",
    "ListTaskPushNotificationConfigs", "DeleteTaskPushNotificationConfig"])("does not swallow faults from %s", (method) => {
    for (const code of [-32602, -32001, -32003, -32603]) {
      const fault = { code, message: "Failure" };
      expect(restResponse(method, fault)).toEqual(restResponse("GetTask", fault));
    }
  });
  it("ignores inherited delete fault fields", () => {
    expect(restResponse("DeleteTaskPushNotificationConfig", Object.create({ code: -32001, message: "Inherited" })))
      .toEqual({ status: 204, body: undefined });
  });
  it("round-trips translated CRUD through the actual modern handler including pagination and idempotent delete", async () => {
    const store = new MemoryPushConfigStore();
    const path = "/tasks/r1/pushNotificationConfigs";
    const url = "https://hooks.example.test/callback";
    const call = async (method: string, route: string, query = "", body?: unknown) => {
      const translated = request(method, route, query, body);
      if ("error" in translated) throw new Error(translated.error.message);
      const result = await handlePushConfig(translated.rpcMethod, translated.params, {
        store, taskVisible: async (id) => id === "r1"
      });
      return restResponse(translated.rpcMethod, result);
    };
    const first = { taskId: "r1", id: "cfg:1", url }, second = { taskId: "r1", id: "cfg:2", url };
    expect(await call("POST", path, "", { id: "cfg:1", url })).toEqual({ status: 200, body: first });
    expect(await call("POST", path, "", { id: "cfg:2", url })).toEqual({ status: 200, body: second });
    expect(await call("GET", `${path}/cfg%3A1`)).toEqual({ status: 200, body: first });
    expect(await call("GET", path, "pageSize=1")).toEqual({ status: 200, body: { configs: [first], nextPageToken: "cfg:1" } });
    expect(await call("GET", path, "pageSize=1&pageToken=cfg%3A1")).toEqual({ status: 200, body: { configs: [second], nextPageToken: "" } });
    expect(await call("DELETE", `${path}/cfg%3A1`)).toEqual({ status: 204, body: undefined });
    expect(await call("DELETE", `${path}/cfg%3A1`)).toEqual({ status: 204, body: undefined });
    expect(await call("GET", path)).toEqual({ status: 200, body: { configs: [second], nextPageToken: "" } });
  });
});
