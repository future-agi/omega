// LangGraph's assistants.update creates and activates a version with the exact createVersion request.
// A fake fetch records the complete request; no deployment or external API is used.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";
import type { RemoteAssistant, RemoteAssistants, RemoteAssistantVersionCreate, RemoteFetch, RemoteSignalOptions } from "./types.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const ID = "as 1/a?#";
const URL = `${BASE}/studio/v1/presets/as%201%2Fa%3F%23/versions`;
const BODY: RemoteAssistantVersionCreate = {
  config: {
    model: "model-2", instructions: "Answer briefly, café included.", tools: [],
    metadata: { team: "support", flags: [true, false], previous: null },
    context: { locale: "fr" }, nodes: { reply: { temperature: 0 } }
  },
  note: "Replace the configuration"
};
const ASSISTANT: RemoteAssistant = {
  id: ID, entryId: "support", name: "Support", description: null, activeVersion: 2, latestVersion: 2, default: false,
  createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z",
  versions: [
    { version: 1, config: { instructions: "Previous instructions", metadata: { old: true } }, note: null, createdAt: "2026-11-01T00:00:00.000Z" },
    { version: 2, config: BODY.config, note: BODY.note!, createdAt: "2026-11-02T00:00:00.000Z" }
  ]
};

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function recorder(answer: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch: RemoteFetch = async (url, init) => {
    calls.push({ url, init });
    return answer();
  };
  return { calls, fetch };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// The local type view lets these behavioral contracts compile before update is implemented.
type AssistantsWithUpdate = RemoteAssistants & {
  update(assistantId: string, body: RemoteAssistantVersionCreate, options?: RemoteSignalOptions): Promise<RemoteAssistant>;
};
const assistantsWith = (fetch: RemoteFetch): AssistantsWithUpdate =>
  connect(BASE, { token: TOKEN, fetch }).assistants as AssistantsWithUpdate;

async function refusal(call: () => Promise<unknown>): Promise<RemoteAgentError> {
  try { await call(); } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

function expectRequest(call: Call, body: unknown): void {
  expect(call.url).toBe(URL);
  expect(call.init?.method).toBe("POST");
  expect(call.init?.body).toBe(JSON.stringify(body));
  expect(Object.fromEntries(new Headers(call.init?.headers))).toEqual({
    accept: "application/json", authorization: `Bearer ${TOKEN}`, "content-type": "application/json"
  });
  expect(call.init?.credentials).toBe("omit");
  expect(call.init?.redirect).toBe("manual");
  expect(call.url).not.toContain(TOKEN);
}

const methods = ["update", "createVersion"] as const;

describe("assistants.update: LangGraph's name for creating and activating a version", () => {
  it("exposes update on the connected assistants resource without making a request", () => {
    const { calls, fetch } = recorder(() => json(201, ASSISTANT));
    expect(assistantsWith(fetch).update).toBeTypeOf("function");
    expect(calls).toHaveLength(0);
  });

  it("sends the exact createVersion request and returns the entire assistant answer", async () => {
    const answer = { ...ASSISTANT, serverNote: "retained" };
    const { calls, fetch } = recorder(() => json(201, answer));
    const assistants = assistantsWith(fetch);
    const before = JSON.stringify(BODY);
    expect(await assistants.update(ID, BODY)).toEqual(answer);
    expect(await assistants.createVersion(ID, BODY)).toEqual(answer);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expectRequest(call, BODY);
      expect(call.init?.signal).toBeUndefined();
    }
    expect(calls[0]).toEqual(calls[1]);
    expect(JSON.stringify(BODY)).toBe(before);
  });

  it("sends only the supplied configuration without reading or merging an existing version or activating separately", async () => {
    const { calls, fetch } = recorder(() => json(201, ASSISTANT));
    const body = Object.freeze({ config: Object.freeze({ instructions: "Replacement only" }) });
    await assistantsWith(fetch).update(ID, body);
    expect(calls).toHaveLength(1);
    expectRequest(calls[0]!, { config: { instructions: "Replacement only" } });
  });

  it("leaves configuration validation to the server and accepts empty objects", async () => {
    const { calls, fetch } = recorder(() => json(201, ASSISTANT));
    const assistants = assistantsWith(fetch);
    for (const method of methods) {
      await assistants[method](ID, { config: {} });
      await assistants[method](ID, {} as RemoteAssistantVersionCreate);
    }
    expect(calls).toHaveLength(4);
    for (const index of [0, 2]) expectRequest(calls[index]!, { config: {} });
    for (const index of [1, 3]) expectRequest(calls[index]!, {});
  });

  it("passes update's optional signal to its single POST without changing the body or headers", async () => {
    const controller = new AbortController();
    const { calls, fetch } = recorder(() => json(201, ASSISTANT));
    const assistants = assistantsWith(fetch);
    expect(await assistants.update(ID, BODY, { signal: controller.signal })).toEqual(ASSISTANT);
    await assistants.update(ID, BODY, {});
    expect(calls).toHaveLength(2);
    for (const call of calls) expectRequest(call, BODY);
    expect(calls[0]!.init?.signal).toBe(controller.signal);
    expect(calls[1]!.init?.signal).toBeUndefined();
  });

  const invalidBodies: Array<[string, unknown]> = [
    ["undefined", undefined], ["null", null], ["false", false], ["true", true],
    ["zero", 0], ["a number", 3], ["NaN", NaN], ["an empty string", ""],
    ["a string", "marker-body"], ["an empty array", []], ["an array", [{ config: {} }]],
    ["a function", () => ({ config: {} })], ["a symbol", Symbol("marker-body")]
  ];

  it.each(invalidBodies)("both names refuse %s before any request", async (_label, body) => {
    for (const method of methods) {
      const { calls, fetch } = recorder(() => json(201, ASSISTANT));
      const error = await refusal(() => assistantsWith(fetch)[method](ID, body as RemoteAssistantVersionCreate));
      expect([error.status, error.code, error.details]).toEqual([null, "invalid_request", undefined]);
      expect(error.message).toMatch(/body.*object/i);
      expect(error.message).not.toContain("marker-body");
      expect(calls).toHaveLength(0);
    }
  });

  it.each(methods)("%s preserves the server's refusal status, code and details", async (method) => {
    for (const [status, code] of [[404, "preset_not_found"], [422, "invalid_config"]] as const) {
      const error = { code, message: "The assistant configuration was refused.", details: { field: "config" } };
      const { calls, fetch } = recorder(() => json(status, { error }));
      const refused = await refusal(() => assistantsWith(fetch)[method](ID, BODY));
      expect([refused.status, refused.code, refused.details]).toEqual([status, code, error.details]);
      expect(refused.message).toContain(error.message);
      expect(calls).toHaveLength(1);
      expectRequest(calls[0]!, BODY);
    }
  });

  it.each(methods)("%s does not retry a 503, with or without a JSON error", async (method) => {
    for (const structured of [false, true]) {
      const { calls, fetch } = recorder(() => structured
        ? json(503, { error: { code: "service_unavailable", message: "Try later." } })
        : new Response("<html>Service unavailable</html>", { status: 503 }));
      const error = await refusal(() => assistantsWith(fetch)[method](ID, BODY));
      expect([error.status, error.code]).toEqual([503, structured ? "service_unavailable" : "http_503"]);
      expect(calls).toHaveLength(1);
      expectRequest(calls[0]!, BODY);
    }
  });

  it.each(methods)("%s does not retry an uncertain dispatch", async (method) => {
    const { calls, fetch } = recorder(() => { throw new TypeError("fetch failed"); });
    const error = await refusal(() => assistantsWith(fetch)[method](ID, BODY));
    expect([error.status, error.code]).toEqual([null, "network_error"]);
    expect(calls).toHaveLength(1);
  });
});
