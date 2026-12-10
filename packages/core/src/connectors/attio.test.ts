import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as AttioModule from "./attio.js";
import type { AttioFetch, AttioToolName, AttioToolsOptions } from "./attio.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let attio: typeof AttioModule;
beforeEach(async () => {
  attio ??= await import("./attio.js");
});

const TOKEN = "fixture-attio-token";
const BASE = "https://api.attio.com/v2";
const RECORD = "5c7e3f10-2a4b-4c8d-9e1f-0a1b2c3d4e5f";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly redirect: string | undefined;
  readonly signal: AbortSignal;
}

function fakeFetch(reply: (request: Recorded) => { status?: number; json?: unknown; text?: string } = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: AttioFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      redirect: init.redirect,
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<AttioToolsOptions> & { fetch: AttioFetch }): Map<string, ToolDefinition> {
  return new Map(attio.createAttioTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: AttioToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: AttioToolName[] = ["attio_list_objects", "attio_query_records", "attio_get_record", "attio_list_notes"];
const WRITE_TOOLS: AttioToolName[] = ["attio_create_record", "attio_update_record", "attio_create_note"];
const DELETE_TOOLS: AttioToolName[] = ["attio_delete_record"];

function record(id: string, name: string) {
  return {
    id: { workspace_id: "w", object_id: "o", record_id: id },
    created_at: "2026-11-01T00:00:00.000Z",
    values: {
      name: [{ attribute_type: "text", value: name, active_from: "x", created_by_actor: { type: "user", id: "u" } }],
      domains: [{ attribute_type: "domain", domain: "acme.com", root_domain: "acme.com" }]
    }
  };
}

describe("createAttioTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    const names = (options: Partial<AttioToolsOptions> = {}) => attio.createAttioTools({ token: TOKEN, fetch, ...options }).map((tool) => tool.name);
    expect(names()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    expect(names({ allowDelete: false })).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect(names({ readOnly: true })).toEqual(READ_TOOLS);
    expect(names({ readOnly: true, allowDelete: true })).toEqual(READ_TOOLS);
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    const { fetch } = fakeFetch();
    expect(() => attio.createAttioTools({ fetch } as AttioToolsOptions)).toThrow(TypeError);
    expect(() => attio.createAttioTools({ fetch, token: TOKEN, getToken: () => TOKEN })).toThrow(TypeError);
    expect(() => attio.createAttioTools({ fetch, token: "has space" })).toThrow(TypeError);
    expect(() => attio.createAttioTools({ fetch, token: "" })).toThrow(TypeError);
    expect(() => attio.createAttioTools({ fetch, getToken: "nope" as never })).toThrow(TypeError);
    expect(() => attio.createAttioTools(null as never)).toThrow(TypeError);
    expect(() => attio.createAttioTools({ fetch, token: "bad token\n" })).toThrow(expect.objectContaining({ message: expect.not.stringContaining("bad token") }));
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const { fetch } = fakeFetch();
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const bad of ["false", "true", 0, 1, null, "no"]) {
        expect(() => attio.createAttioTools({ fetch, token: TOKEN, [key]: bad } as never), `${key}=${String(bad)}`).toThrow(TypeError);
      }
      expect(() => attio.createAttioTools({ fetch, token: TOKEN, [key]: true })).not.toThrow();
      expect(() => attio.createAttioTools({ fetch, token: TOKEN, [key]: false })).not.toThrow();
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, "100", null]) {
      expect(() => attio.createAttioTools({ fetch, token: TOKEN, timeoutMs: bad } as never), `timeoutMs=${String(bad)}`).toThrow(TypeError);
    }
    expect(() => attio.createAttioTools({ fetch, token: TOKEN, timeoutMs: 2_147_483_647 })).not.toThrow();
    for (const bad of [0, 1.5, -2, "5", null]) {
      expect(() => attio.createAttioTools({ fetch, token: TOKEN, maxResults: bad } as never), `maxResults=${String(bad)}`).toThrow(TypeError);
    }
    expect(attio.ATTIO_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(attio.ATTIO_MAX_RESULTS).toBeGreaterThanOrEqual(25);
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations, name).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(map.get(name)!.annotations?.auth?.length, name).toBeGreaterThan(0);
      expect(map.get(name)!.annotations?.dataClasses?.length, name).toBeGreaterThan(0);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true });
      expect(["high", "critical"], name).toContain(annotations.risk);
      expect(annotations.approval?.mode, name).not.toBe("never");
    }
    expect(map.get("attio_delete_record")!.annotations).toMatchObject({ risk: "critical" });
  });

  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "POST" && request.url.pathname === "/v2/notes"
      ? { json: { data: { id: { note_id: "n1" } } } }
      : { json: { data: [] } });
    const map = tools({ fetch });
    await run(map, "attio_list_objects");
    await run(map, "attio_list_notes", { parentObject: "people", parentRecordId: RECORD });
    await run(map, "attio_query_records", { object: "companies" });
    await run(map, "attio_create_note", { parentObject: "people", parentRecordId: RECORD, title: "T", content: "C" });
    expect(requests).toHaveLength(4);
    for (const request of requests) {
      expect(request.url.origin + request.url.pathname.slice(0, 3)).toBe("https://api.attio.com/v2");
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.url.href).not.toContain(TOKEN);
      expect(JSON.stringify(request.body ?? null)).not.toContain(TOKEN);
      expect(request.redirect).toBe("manual");
      expect(Object.entries(request.headers).filter(([key]) => key !== "Authorization").map(([, value]) => value).join(" ")).not.toContain(TOKEN);
    }
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    // Attio pages query bodies with limit and offset; a page shorter than the limit is the last one.
    const reply = (request: Recorded) => {
      const body = request.body as { limit: number; offset?: number };
      const offset = body.offset ?? 0;
      const total = 9;
      const count = Math.max(0, Math.min(body.limit, total - offset));
      return { json: { data: Array.from({ length: count }, (_, i) => record(`id-${offset + i}`, `Co ${offset + i}`)) } };
    };
    let fake = fakeFetch(reply);
    let out = await run(tools({ fetch: fake.fetch, maxResults: 5 }), "attio_query_records", { object: "companies" }) as { records: unknown[]; truncated: boolean };
    expect(out.records).toHaveLength(5);
    expect(out.truncated).toBe(true);

    fake = fakeFetch(reply);
    out = await run(tools({ fetch: fake.fetch, maxResults: 100, maxPages: 2 }), "attio_query_records", { object: "companies", limit: 4 }) as typeof out;
    expect(out.records).toHaveLength(8);
    expect(out.truncated).toBe(true);
    expect(fake.requests).toHaveLength(2);
    expect((fake.requests[1]!.body as { offset: number }).offset).toBe(4);

    fake = fakeFetch(reply);
    out = await run(tools({ fetch: fake.fetch, maxResults: 100 }), "attio_query_records", { object: "companies", limit: 4 }) as typeof out;
    expect(out.records).toHaveLength(9);
    expect(out.truncated).toBe(false);
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch(() => ({
      json: { data: [record("a", "A")], pagination: { next_page: "https://evil.example/v2/objects/companies/records/query", next_cursor: "https://evil.example/x" } }
    }));
    const out = await run(tools({ fetch }), "attio_query_records", { object: "companies" }) as { records: unknown[]; truncated: boolean };
    expect(out.records).toHaveLength(1);
    expect(requests.every((request) => request.url.origin === "https://api.attio.com")).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it("read tools project compact JSON", async () => {
    const { fetch } = fakeFetch((request) => {
      if (request.url.pathname === "/v2/objects") return { json: { data: [{ id: { object_id: "o1", workspace_id: "w" }, api_slug: "people", singular_noun: "Person", plural_noun: "People", created_at: "x" }] } };
      if (request.url.pathname === `/v2/objects/people/records/${RECORD}`) return { json: { data: record(RECORD, "Ada") } };
      if (request.url.pathname === "/v2/notes") return { json: { data: [{ id: { workspace_id: "w", note_id: "n1" }, parent_object: "people", parent_record_id: RECORD, title: "Call", content_plaintext: "Talked.", content_markdown: "Talked.", created_at: "2026-11-02T00:00:00Z", created_by_actor: { type: "user", id: "u" }, tags: [] }] } };
      return { json: { data: [record("r1", "Acme")] } };
    });
    const map = tools({ fetch });
    expect(await run(map, "attio_list_objects")).toEqual({ objects: [{ apiSlug: "people", singularNoun: "Person", pluralNoun: "People" }], truncated: false });
    const one = await run(map, "attio_get_record", { object: "people", recordId: RECORD });
    expect(one).toEqual({ id: RECORD, createdAt: "2026-11-01T00:00:00.000Z", values: { name: "Ada", domains: "acme.com" } });
    expect(JSON.stringify(one)).not.toContain("active_from");
    expect(JSON.stringify(one)).not.toContain("created_by_actor");
    const many = await run(map, "attio_query_records", { object: "companies" }) as { records: Array<{ id: string; values: Record<string, unknown> }> };
    expect(many.records[0]).toMatchObject({ id: "r1", values: { name: "Acme" } });
    const notes = await run(map, "attio_list_notes", { parentObject: "people", parentRecordId: RECORD });
    expect(notes).toEqual({ notes: [{ id: "n1", parentObject: "people", parentRecordId: RECORD, title: "Call", content: "Talked.", createdAt: "2026-11-02T00:00:00Z" }], truncated: false });
  });

  it("query_records is a read tool sent as POST with a capped filter", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [] } }));
    const map = tools({ fetch, readOnly: true });
    expect(map.get("attio_query_records")!.annotations).toMatchObject({ readOnly: true, idempotent: true, risk: "low" });
    const filter = { domains: { domain: { $eq: "acme.com" } } };
    await run(map, "attio_query_records", { object: "companies", filter, sorts: [{ attribute: "name", direction: "asc" }], limit: 7 });
    expect(requests[0]).toMatchObject({ method: "POST" });
    expect(requests[0]!.url.pathname).toBe("/v2/objects/companies/records/query");
    expect(requests[0]!.body).toEqual({ filter, sorts: [{ direction: "asc", attribute: "name" }], limit: 7, offset: 0 });

    let deep: JsonObject = { v: 1 };
    for (let i = 0; i < 20; i++) deep = { a: deep };
    const wide: JsonObject = {};
    for (let i = 0; i < 400; i++) wide[`k${i}`] = i;
    const before = requests.length;
    for (const bad of [deep, wide, { s: "x".repeat(5000) }, [1] as never, "text" as never]) {
      await expect(run(map, "attio_query_records", { object: "companies", filter: bad as JsonObject })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "attio_query_records", { object: "companies", sorts: [{ attribute: "name", direction: "up" }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "attio_query_records", { object: "companies", limit: 0 })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(before);
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "DELETE" ? { json: {} } : { json: { data: record(RECORD, "Acme") } });
    const map = tools({ fetch });
    const created = await run(map, "attio_create_record", { object: "companies", values: { name: "Acme", domains: ["acme.com"] } });
    expect(requests[0]).toMatchObject({ method: "POST", headers: expect.objectContaining({ "Content-Type": "application/json" }) });
    expect(requests[0]!.url.pathname).toBe("/v2/objects/companies/records");
    expect(requests[0]!.body).toEqual({ data: { values: { name: "Acme", domains: ["acme.com"] } } });
    expect(created).toMatchObject({ id: RECORD });

    await run(map, "attio_update_record", { object: "companies", recordId: RECORD, values: { name: "Acme Inc" } });
    expect(requests[1]).toMatchObject({ method: "PATCH" });
    expect(requests[1]!.url.pathname).toBe(`/v2/objects/companies/records/${RECORD}`);
    expect(requests[1]!.body).toEqual({ data: { values: { name: "Acme Inc" } } });

    await run(map, "attio_create_note", { parentObject: "companies", parentRecordId: RECORD, title: "Call", content: "Talked." });
    expect(requests[2]).toMatchObject({ method: "POST" });
    expect(requests[2]!.url.pathname).toBe("/v2/notes");
    expect(requests[2]!.body).toEqual({ data: { parent_object: "companies", parent_record_id: RECORD, title: "Call", format: "plaintext", content: "Talked." } });

    const deleted = await run(map, "attio_delete_record", { object: "companies", recordId: RECORD });
    expect(requests[3]).toMatchObject({ method: "DELETE", body: undefined });
    expect(requests[3]!.url.pathname).toBe(`/v2/objects/companies/records/${RECORD}`);
    expect(deleted).toEqual({ deleted: true, object: "companies", recordId: RECORD });

    const bad: Array<[AttioToolName, JsonObject]> = [
      ["attio_create_record", { object: "companies", values: "x" as never }],
      ["attio_create_record", { object: "companies", values: [] as never }],
      ["attio_create_record", { object: "companies", values: { "Bad Slug": 1 } }],
      ["attio_create_note", { parentObject: "companies", parentRecordId: RECORD, title: "t".repeat(500), content: "c" }],
      ["attio_create_note", { parentObject: "companies", parentRecordId: RECORD, title: "t", content: "c".repeat(20_000) }]
    ];
    for (const [name, input] of bad) await expect(run(map, name, input), name).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(4);
  });

  it("refuses an id or name that could change the request path, without calling Attio", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const badSlugs = ["", "People", "../x", "a/b", "a?b", "a#b", "a b", "a%2fb", "x".repeat(10_000), "x".repeat(65), "a-b", "é", "a\n"];
    for (const slug of badSlugs) {
      await expect(run(map, "attio_query_records", { object: slug }), JSON.stringify(slug.slice(0, 10))).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "attio_get_record", { object: slug, recordId: RECORD })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "attio_delete_record", { object: slug, recordId: RECORD })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "attio_list_notes", { parentObject: slug, parentRecordId: RECORD })).rejects.toMatchObject({ code: "invalid_input" });
    }
    const badIds = ["", "1001", RECORD + "/x", `${RECORD}?a=1`, "../" + RECORD, RECORD.toUpperCase().slice(0, 35), "x".repeat(10_000), "zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz", `${RECORD}\n`];
    for (const id of badIds) {
      await expect(run(map, "attio_get_record", { object: "people", recordId: id }), JSON.stringify(id.slice(0, 12))).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "attio_update_record", { object: "people", recordId: id, values: { name: "x" } })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "attio_delete_record", { object: "people", recordId: id })).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const input of [{ object: 5 }, { object: null }, {}, { object: ["people"] }]) {
      await expect(run(map, "attio_query_records", input as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const cases: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: { status_code: status, type: "x", code: "unknown_thing", message: `leaked ${TOKEN} ada@example.com` } }));
      let caught: unknown;
      try {
        await run(tools({ fetch }), "attio_get_record", { object: "people", recordId: RECORD });
      } catch (error) {
        caught = error;
      }
      expect(caught, String(status)).toBeInstanceOf(attio.AttioToolError);
      const error = caught as InstanceType<typeof attio.AttioToolError>;
      expect(error.code).toBe(code);
      expect(error.status).toBe(status);
      expect(error.vendorCode).toBe("unknown_thing");
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain(TOKEN);
      expect(error.message).not.toContain("ada@example.com");
      expect(error.message).not.toContain(RECORD);
    }
    const hostile = fakeFetch(() => ({ status: 400, json: { code: `bad code ${TOKEN}` } }));
    const hostileError = await run(tools({ fetch: hostile.fetch }), "attio_get_record", { object: "people", recordId: RECORD }).catch((e: Error) => e) as InstanceType<typeof attio.AttioToolError>;
    expect(hostileError.message).not.toContain(TOKEN);
    expect(hostileError.vendorCode).toBeUndefined();
    const notJson = fakeFetch(() => ({ text: "<html>" }));
    await expect(run(tools({ fetch: notJson.fetch }), "attio_list_objects")).rejects.toMatchObject({ code: "invalid_response" });
    const broken = (async () => { throw new Error(`connect failed with ${TOKEN}`); }) as AttioFetch;
    const failure = await run(tools({ fetch: broken }), "attio_list_objects").catch((e: Error) => e);
    expect((failure as Error).message).not.toContain(TOKEN);
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [] } }));
    let n = 0;
    const getToken = vi.fn(async () => `fixture-token-${++n}`);
    const map = new Map(attio.createAttioTools({ getToken, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "attio_list_objects");
    await run(map, "attio_list_objects");
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(requests.map((request) => request.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);

    const failing = new Map(attio.createAttioTools({ getToken: async () => { throw new Error("vault says secret-detail"); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "attio_list_objects").catch((e: Error) => e) as InstanceType<typeof attio.AttioToolError>;
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("secret-detail");
    const bad = new Map(attio.createAttioTools({ getToken: async () => "has a space", fetch }).map((tool) => [tool.name, tool]));
    await expect(run(bad, "attio_list_objects")).rejects.toMatchObject({ code: "credential_unavailable" });
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: { data: request.url.pathname.endsWith("/query") ? [] : {} } }));
    expect(() => attio.createAttioTools(Object.create({ token: TOKEN, fetch }) as AttioToolsOptions)).toThrow(TypeError);
    const inherited = Object.create({ readOnly: true, allowDelete: "false", timeoutMs: -5, maxResults: 0 }) as AttioToolsOptions;
    Object.assign(inherited, { token: TOKEN, fetch });
    expect(attio.createAttioTools(inherited).map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);

    const map = tools({ fetch });
    await expect(run(map, "attio_query_records", Object.create({ object: "people" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    const withBase = Object.create({ limit: 1, filter: { x: 1 } }) as JsonObject;
    withBase.object = "people";
    await run(map, "attio_query_records", withBase);
    expect(requests[0]!.body).toMatchObject({ offset: 0 });
    expect(requests[0]!.body).not.toHaveProperty("filter");
    const values = Object.create({ inherited: 1 }) as JsonObject;
    values.name = "x";
    await run(map, "attio_create_record", { object: "people", values });
    expect(requests[1]!.body).toEqual({ data: { values: { name: "x" } } });
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const controller = new AbortController();
    controller.abort();
    await expect(run(tools({ fetch }), "attio_list_objects", {}, { signal: controller.signal } as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);

    const hang = (() => new Promise(() => {})) as unknown as AttioFetch;
    const live = new AbortController();
    const pending = run(tools({ fetch: hang }), "attio_list_objects", {}, { signal: live.signal } as ToolExecutionContext);
    live.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    await expect(run(tools({ fetch: hang, timeoutMs: 20 }), "attio_list_objects")).rejects.toMatchObject({ code: "timeout" });
  });

  function noteModel() {
    return scriptedModel({ id: "attio-note-model", turns: [
      { toolCalls: [{ id: "call-1", name: "attio_create_note", arguments: { parentObject: "companies", parentRecordId: RECORD, title: "Call", content: "Talked." } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Attio is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: { id: { note_id: "n1" }, title: "Call" } } }));
    const note = (extra: Record<string, unknown>) => {
      const model = noteModel();
      return runAgent({ name: "Crm", model: model.id, tools: attio.createAttioTools({ token: TOKEN, fetch }) }, "Add a note.", {
        providers: [model], autoTracing: false, ...extra
      });
    };
    const output = await note({});
    expect(output.toolResults[0]).toMatchObject({ name: "attio_create_note", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);

    const refused = vi.fn(() => ({ approved: false, reason: "no" }));
    const denied = await note({ approveTool: refused });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "attio_create_note", risk: "high" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    const approved = await note({ approveTool: () => ({ approved: true }) });
    expect(approved.toolResults[0]).toMatchObject({ ok: true });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });

  it("list_notes asks for at most 50 notes a page, Attio's limit for notes, and pages on to maxResults", async () => {
    // Like Attio, the stand-in serves at most 50 notes a page whatever limit is asked for.
    const total = 120;
    const { fetch, requests } = fakeFetch((request) => {
      const limit = Number(request.url.searchParams.get("limit"));
      const offset = Number(request.url.searchParams.get("offset"));
      const count = Math.max(0, Math.min(limit, 50, total - offset));
      return { json: { data: Array.from({ length: count }, (_, i) => ({ id: { note_id: `n${offset + i}` }, title: "t" })) } };
    });
    const out = await run(tools({ fetch, maxResults: 100 }), "attio_list_notes", { parentObject: "people", parentRecordId: RECORD }) as { notes: unknown[]; truncated: boolean };
    for (const request of requests) expect(Number(request.url.searchParams.get("limit"))).toBeLessThanOrEqual(50);
    expect(requests.map((request) => request.url.searchParams.get("offset"))).toEqual(["0", "50"]);
    expect(out.notes).toHaveLength(100);
    expect(out.truncated).toBe(true);
  });

  function bigRecord(id: string) {
    const values: Record<string, unknown[]> = {};
    for (let a = 0; a < 50; a++) values[`attr_${a}`] = Array.from({ length: 10 }, () => ({ attribute_type: "text", value: "é".repeat(500) }));
    return { id: { record_id: id }, created_at: "2026-11-01T00:00:00.000Z", values };
  }
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

  it("a single record result keeps to the result byte cap and marks truncated", async () => {
    const { fetch } = fakeFetch(() => ({ json: { data: bigRecord(RECORD) } }));
    const one = await run(tools({ fetch }), "attio_get_record", { object: "people", recordId: RECORD }) as { id: string; truncated?: boolean; values: Record<string, unknown> };
    expect(bytes(one)).toBeLessThanOrEqual(attio.ATTIO_MAX_RESULT_BYTES);
    expect(one.truncated).toBe(true);
    expect(one.id).toBe(RECORD);
    expect(Object.keys(one.values).length).toBeGreaterThan(0);
  });

  it("a query keeps a record that alone is near the byte cap instead of dropping every record", async () => {
    const { fetch } = fakeFetch(() => ({ json: { data: [bigRecord("big"), record("small", "Small")] } }));
    const out = await run(tools({ fetch }), "attio_query_records", { object: "companies" }) as { records: Array<{ id: string; truncated?: boolean }>; truncated: boolean };
    expect(out.records.length).toBeGreaterThanOrEqual(1);
    expect(out.records[0]!.id).toBe("big");
    expect(out.records[0]!.truncated).toBe(true);
    expect(bytes(out)).toBeLessThanOrEqual(attio.ATTIO_MAX_RESULT_BYTES);
  });

  it("a record that leaves out attributes, entries or values with no plain form is marked truncated", async () => {
    let next: unknown;
    const { fetch } = fakeFetch(() => ({ json: { data: next } }));
    const map = tools({ fetch });
    const get = () => run(map, "attio_get_record", { object: "people", recordId: RECORD }) as Promise<{ truncated?: boolean; values: Record<string, unknown> }>;

    const many: Record<string, unknown[]> = {};
    for (let a = 0; a < 60; a++) many[`attr_${a}`] = [{ attribute_type: "text", value: `v${a}` }];
    next = { id: { record_id: RECORD }, values: many };
    const wide = await get();
    expect(Object.keys(wide.values)).toHaveLength(50);
    expect(wide.truncated).toBe(true);

    next = { id: { record_id: RECORD }, values: { tags: Array.from({ length: 12 }, (_, i) => ({ attribute_type: "text", value: `t${i}` })) } };
    const long = await get();
    expect(long.values.tags).toHaveLength(10);
    expect(long.truncated).toBe(true);

    next = { id: { record_id: RECORD }, values: { name: [{ attribute_type: "text", value: "Ada" }], primary_location: [{ attribute_type: "location", line_1: "1 Main St" }] } };
    const mixed = await get();
    expect(mixed.values).toEqual({ name: "Ada" });
    expect(mixed.truncated).toBe(true);

    next = record(RECORD, "Ada");
    expect(await get()).not.toHaveProperty("truncated");
  });
});
