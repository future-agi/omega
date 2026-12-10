// LangGraph's keyword form of assistants.create and assistants.update. A fake fetch records each request;
// no deployment or external API is used.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";
import type { RemoteAssistant, RemoteFetch } from "./types.js";

const BASE = "https://agent.example/team";
const CREATE = `${BASE}/studio/v1/entries/support%2Fdesk/presets`;
const VERSIONS = `${BASE}/studio/v1/presets/as%201/versions`;
const ASSISTANT = {
  id: "as 1", entryId: "support/desk", name: "Support", description: null, activeVersion: 1, latestVersion: 1, default: false,
  createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z", versions: []
} as RemoteAssistant;

function setup() {
  const calls: Array<{ url: string; method: string | undefined; body: unknown }> = [];
  const fetch: RemoteFetch = async (url, init) => {
    calls.push({ url, method: init?.method, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(ASSISTANT), { status: 201, headers: { "content-type": "application/json" } });
  };
  return { calls, assistants: connect(BASE, { token: "t", fetch }).assistants };
}

async function refusal(call: () => Promise<unknown>): Promise<RemoteAgentError> {
  try { await call(); } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

describe("assistants.create in LangGraph's keyword form", () => {
  it("sends a plain body as given", async () => {
    const { calls, assistants } = setup();
    const body = { name: "Support", config: { model: "m", configurable: { a: 1 } }, note: "n", default: true };
    expect(await assistants.create("support/desk", body)).toEqual(ASSISTANT);
    expect(calls).toEqual([{ url: CREATE, method: "POST", body }]);
  });

  it("maps name, description, metadata and config.configurable onto the preset body", async () => {
    const { calls, assistants } = setup();
    await assistants.create("support/desk", {
      name: "Support", description: "Answers questions", metadata: { team: "a" },
      config: { configurable: { model: "m1", instructions: "Be brief", tools: ["search"], nodes: { reply: { temperature: 0 } }, locale: "fr" } }
    });
    expect(calls).toEqual([{ url: CREATE, method: "POST", body: {
      name: "Support", description: "Answers questions",
      config: { model: "m1", instructions: "Be brief", tools: ["search"], nodes: { reply: { temperature: 0 } }, configurable: { locale: "fr" }, metadata: { team: "a" } }
    } }]);
  });

  it("uses the graph id as the name when none is given, and an empty configuration", async () => {
    const { calls, assistants } = setup();
    await assistants.create("support/desk", { metadata: { a: 1 } });
    await assistants.create("support/desk", { name: "Plain" });
    expect(calls.map(call => call.body)).toEqual([
      { name: "support/desk", config: { metadata: { a: 1 } } }, { name: "Plain", config: {} }
    ]);
  });

  it("refuses config keys other than configurable and malformed values by name before any request", async () => {
    const { calls, assistants } = setup();
    for (const key of ["tags", "recursion_limit"]) {
      const error = await refusal(() => assistants.create("support/desk", { metadata: {}, config: { [key]: 1 } } as never));
      expect(error.message).toContain(`config.${key}`);
    }
    for (const request of [{ metadata: [] }, { name: 3 }, { name: "" }, { description: 3 }, { config: { configurable: [] } }]) {
      expect((await refusal(() => assistants.create("support/desk", { metadata: {}, ...request } as never))).code).toBe("invalid_request");
    }
    expect(calls).toEqual([]);
  });
});

describe("assistants.update in LangGraph's keyword form", () => {
  it("replaces the whole configuration from config.configurable and metadata", async () => {
    const { calls, assistants } = setup();
    await assistants.update("as 1", { config: { configurable: { instructions: "New", locale: "de" } }, metadata: { v: 2 } });
    expect(calls).toEqual([{ url: VERSIONS, method: "POST", body: {
      config: { instructions: "New", configurable: { locale: "de" }, metadata: { v: 2 } }
    } }]);
  });

  it("sends a plain body as given", async () => {
    const { calls, assistants } = setup();
    const body = { config: { instructions: "Only" }, note: "n" };
    await assistants.update("as 1", body);
    expect(calls).toEqual([{ url: VERSIONS, method: "POST", body }]);
  });

  it("sends metadata without config as the version's metadata, on top of the latest configuration", async () => {
    const { calls, assistants } = setup();
    await assistants.update("as 1", { metadata: { a: 1 } } as never);
    expect(calls).toEqual([{ url: VERSIONS, method: "POST", body: { metadata: { a: 1 } } }]);
  });

  it("refuses config keys other than configurable by name before any request", async () => {
    const { calls, assistants } = setup();
    expect((await refusal(() => assistants.update("as 1", { metadata: {}, config: { tags: [] } } as never))).message).toContain("config.tags");
    expect(calls).toEqual([]);
  });
});

describe("which requests are the keyword form", () => {
  it("lifts model, instructions, tools and nodes when config holds only configurable, on create and on update", async () => {
    const { calls, assistants } = setup();
    await assistants.create("support/desk", { name: "n", config: { configurable: { model: "m", instructions: "i", locale: "fr" } } } as never);
    await assistants.update("as 1", { config: { configurable: { model: "m2", tools: ["search"] } } } as never);
    expect(calls.map(call => call.body)).toEqual([
      { name: "n", config: { model: "m", instructions: "i", configurable: { locale: "fr" } } },
      { config: { model: "m2", tools: ["search"] } }
    ]);
  });

  it("sends a config with any other key as the plain body, whatever else it holds", async () => {
    const { calls, assistants } = setup();
    const create = { name: "n", config: { instructions: "x", configurable: { model: "kept flat" } } };
    const update = { config: { model: "m", configurable: { a: 1 } }, note: "n" };
    await assistants.create("support/desk", create as never);
    await assistants.update("as 1", update as never);
    expect(calls.map(call => call.body)).toEqual([create, update]);
  });
});

describe("unknown options in the keyword form", () => {
  it("are refused by name before any request, not dropped", async () => {
    const { calls, assistants } = setup();
    const creates: Array<[string, Record<string, unknown>]> = [
      ["note", { name: "n", note: "x" }], ["default", { name: "n", default: true }],
      ["metdata", { name: "n", metdata: { a: 1 } }], ["bogus", { metadata: {}, bogus: 1 }]
    ];
    for (const [key, request] of creates) {
      const error = await refusal(() => assistants.create("support/desk", request as never));
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain(`${key} is not an option of assistants.create`);
    }
    const updates: Array<[string, Record<string, unknown>]> = [
      ["bogus", { config: {}, metadata: {}, bogus: 1 }], ["note", { config: { configurable: {} }, note: "x" }]
    ];
    for (const [key, request] of updates) {
      const error = await refusal(() => assistants.update("as 1", request as never));
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain(`${key} is not an option of assistants.update`);
    }
    expect(calls).toEqual([]);
  });
});

describe("null and inherited values in the keyword form", () => {
  it("treat null as not given, as undefined and Python's None are", async () => {
    const { calls, assistants } = setup();
    await assistants.create("support/desk", { name: null, metadata: null, context: null, description: null, config: { configurable: { instructions: "i" } } } as never);
    await assistants.update("as 1", { config: { configurable: { instructions: "j" } }, name: null, graphId: null, metadata: null } as never);
    await assistants.update("as 1", { config: null, metadata: { a: 1 } } as never);
    expect(calls.map(call => call.body)).toEqual([
      { name: "support/desk", config: { instructions: "i" } }, { config: { instructions: "j" } }, { metadata: { a: 1 } }
    ]);
  });

  it("read only the request's own fields", async () => {
    const { calls, assistants } = setup();
    const inherited = { name: "inherited name", description: "inherited", metadata: { a: 1 }, context: { c: 1 }, config: { instructions: "inherited" } };
    await assistants.create("support/desk", Object.assign(Object.create(inherited), { config: { configurable: { instructions: "own" } } }));
    await assistants.update("as 1", Object.assign(Object.create(inherited), { config: { configurable: { instructions: "own" } } }));
    expect(calls.map(call => call.body)).toEqual([{ name: "support/desk", config: { instructions: "own" } }, { config: { instructions: "own" } }]);
  });
});
