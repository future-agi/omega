// LangGraph's assistants.create(graphId, { assistantId, ifExists, context }) and assistants.update(assistantId,
// { graphId, name, description, context }) are sent, not refused: the caller's id and conflict policy go on the create
// body, context goes into the version's config, and an update may rename, describe, move or set context without a
// config (the server keeps the latest one). A fake fetch records each request; the server's own answers (409, 404) are
// returned as they come.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";
import type { RemoteAssistant, RemoteFetch } from "./types.js";

const BASE = "https://agent.example/team";
const CREATE = `${BASE}/studio/v1/entries/support/presets`;
const VERSIONS = `${BASE}/studio/v1/presets/pro-support/versions`;
const ASSISTANT = {
  id: "pro-support", entryId: "support", name: "Pro", description: null, activeVersion: 1, latestVersion: 1, default: false,
  createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z",
  versions: [{ version: 1, config: {}, createdAt: "2026-11-01T00:00:00.000Z", note: null, name: "Pro", description: null, entryId: "support" }]
} as RemoteAssistant;

function setup(answer: { status: number; body: unknown } = { status: 201, body: ASSISTANT }) {
  const calls: Array<{ url: string; method: string | undefined; body: unknown }> = [];
  const fetch: RemoteFetch = async (url, init) => {
    calls.push({ url, method: init?.method, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  };
  return { calls, assistants: connect(BASE, { token: "tok_ids_names_0123456789", fetch }).assistants };
}

async function refusal(call: () => Promise<unknown>): Promise<RemoteAgentError> {
  try { await call(); } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

describe("assistants.create with LangGraph's assistantId, ifExists and context", () => {
  it("sends the caller's id as id with its conflict policy, and context as the version's config.context", async () => {
    const { calls, assistants } = setup();
    expect(await assistants.create("support", { assistantId: "pro-support", ifExists: "do_nothing", name: "Pro", context: { tier: "pro" } })).toEqual(ASSISTANT);
    await assistants.create("support", { assistantId: "pro-support", ifExists: "raise", context: { tier: "free" }, config: { configurable: { locale: "fr" } }, metadata: { a: 1 } });
    await assistants.create("support", { assistantId: "only-id" });
    expect(calls).toEqual([
      { url: CREATE, method: "POST", body: { id: "pro-support", ifExists: "do_nothing", name: "Pro", config: { context: { tier: "pro" } } } },
      { url: CREATE, method: "POST", body: {
        id: "pro-support", ifExists: "raise", name: "support", config: { configurable: { locale: "fr" }, metadata: { a: 1 }, context: { tier: "free" } }
      } },
      { url: CREATE, method: "POST", body: { id: "only-id", name: "support", config: {} } }
    ]);
  });

  it("an ifExists without an assistantId has nothing to clash with, so the server mints the id and ifExists is not sent", async () => {
    const { calls, assistants } = setup();
    await assistants.create("support", { ifExists: "raise" });
    expect(calls.map(call => call.body)).toEqual([{ name: "support", config: {} }]);
  });

  it("refuses a malformed assistantId, ifExists or context before any request", async () => {
    const { calls, assistants } = setup();
    for (const assistantId of ["", "-x", ".x", "a/b", "a b", "a".repeat(129), 7]) {
      const error = await refusal(() => assistants.create("support", { assistantId } as never));
      expect([error.code, error.message], String(assistantId)).toEqual(["invalid_request", "assistantId must be 1–128 ASCII id characters, without a leading dot or dash."]);
    }
    for (const ifExists of ["ignore", "", 1]) {
      const error = await refusal(() => assistants.create("support", { assistantId: "ok", ifExists } as never));
      expect(error.message).toBe("ifExists is raise or do_nothing.");
    }
    for (const context of [[], "x", 1]) {
      expect((await refusal(() => assistants.create("support", { context } as never))).message).toBe("context is an object.");
    }
    expect(calls).toEqual([]);
  });

  it("returns the assistant as the server answers it: 201 for a new id, 200 for do_nothing on an id this entry holds", async () => {
    for (const status of [201, 200]) {
      const { calls, assistants } = setup({ status, body: ASSISTANT });
      const made = await assistants.create("support", { assistantId: "pro-support", ifExists: "do_nothing" });
      expect(made).toEqual(ASSISTANT);
      expect(calls).toHaveLength(1);
    }
  });

  it("returns the 409 do_nothing gets under serve with authorization functions as the same preset_exists, naming only the id field", async () => {
    const { calls, assistants } = setup({ status: 409, body: { error: { code: "preset_exists", message: "A preset already has this id", details: { field: "id" } } } });
    const error = await refusal(() => assistants.create("support", { assistantId: "pro-support", ifExists: "do_nothing" }));
    expect([error.status, error.code, error.details]).toEqual([409, "preset_exists", { field: "id" }]);
    expect(calls).toHaveLength(1);
  });

  it("returns the server's 409 for a taken id as a RemoteAgentError with its code, and does not retry", async () => {
    const { calls, assistants } = setup({ status: 409, body: { error: { code: "preset_exists", message: "The preset id is unavailable", details: { field: "id" } } } });
    const error = await refusal(() => assistants.create("support", { assistantId: "pro-support", ifExists: "raise" }));
    expect([error.status, error.code]).toEqual([409, "preset_exists"]);
    expect(calls).toHaveLength(1);
  });
});

describe("assistants.update with LangGraph's graphId, name, description and context", () => {
  it("sends each as the next version's own field; without config the server keeps the latest configuration", async () => {
    const { calls, assistants } = setup();
    await assistants.update("pro-support", { name: "Renamed" });
    await assistants.update("pro-support", { description: "Now described" });
    await assistants.update("pro-support", { graphId: "router" });
    await assistants.update("pro-support", { context: { tier: "pro" } });
    await assistants.update("pro-support", { config: { configurable: { instructions: "Be brief" } }, context: { tier: "free" }, name: "N", description: "D", graphId: "router", metadata: { v: 2 } });
    expect(calls.map(call => [call.url, call.method])).toEqual(Array(5).fill([VERSIONS, "POST"]));
    expect(calls.map(call => call.body)).toEqual([
      { name: "Renamed" }, { description: "Now described" }, { entryId: "router" }, { context: { tier: "pro" } },
      { config: { instructions: "Be brief", metadata: { v: 2 } }, context: { tier: "free" }, name: "N", description: "D", entryId: "router" }
    ]);
  });

  it("refuses a malformed graphId, name, description or context before any request", async () => {
    const { calls, assistants } = setup();
    for (const graphId of ["", "-x", "a/b", "a".repeat(65), 1]) {
      const error = await refusal(() => assistants.update("pro-support", { graphId } as never));
      expect(error.message, String(graphId)).toBe("graphId is the entry id: 1–64 ASCII letters, digits, _, . or -, starting with a letter or digit.");
    }
    for (const name of ["", 1]) expect((await refusal(() => assistants.update("pro-support", { name } as never))).message).toBe("name is a non-empty string.");
    expect((await refusal(() => assistants.update("pro-support", { description: 1 } as never))).message).toBe("description is a string.");
    expect((await refusal(() => assistants.update("pro-support", { context: [] } as never))).message).toBe("context is an object.");
    expect(calls).toEqual([]);
  });

  it("returns the server's 404 for an entry the deployment lacks as a RemoteAgentError", async () => {
    const { assistants } = setup({ status: 404, body: { error: { code: "entry_not_found", message: "No entry has the id \"router\"", details: { entryId: "router" } } } });
    const error = await refusal(() => assistants.update("pro-support", { graphId: "router" }));
    expect([error.status, error.code]).toEqual([404, "entry_not_found"]);
  });
});
