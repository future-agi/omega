import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as TypeformModule from "./typeform.js";
import type { TypeformFetch, TypeformToolName, TypeformToolsOptions } from "./typeform.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let typeform: typeof TypeformModule;
beforeEach(async () => {
  typeform ??= await import("./typeform.js");
});

const TOKEN = "fixture-typeform-token";
const API = "https://api.typeform.com";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal;
  readonly redirect: string | undefined;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
}

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: TypeformFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      signal: init.signal,
      redirect: init.redirect
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? (answer.json === undefined && status === 204 ? "" : JSON.stringify(answer.json ?? {}));
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<TypeformToolsOptions> & { fetch: TypeformFetch }): Map<string, ToolDefinition> {
  return new Map(typeform.createTypeformTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: TypeformToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: TypeformToolName[] = ["typeform_list_forms", "typeform_get_form", "typeform_list_responses"];
const WRITE_TOOLS: TypeformToolName[] = ["typeform_create_form"];
const DELETE_TOOLS: TypeformToolName[] = ["typeform_delete_responses"];

describe("createTypeformTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => typeform.createTypeformTools({})).toThrow(TypeError);
    expect(() => typeform.createTypeformTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => typeform.createTypeformTools({ token: "" })).toThrow(TypeError);
    expect(() => typeform.createTypeformTools(null as unknown as TypeformToolsOptions)).toThrow(TypeError);
    for (const token of [`${TOKEN} x`, `${TOKEN}\u0000`, `${TOKEN}é`]) {
      try {
        typeform.createTypeformTools({ token });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(TOKEN);
      }
    }
    try {
      typeform.createTypeformTools({ token: TOKEN, maxResults: 100000 });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(TOKEN);
    }
    for (const region of ["asia", "", 1, null]) {
      expect(() => typeform.createTypeformTools({ token: TOKEN, region: region as unknown as "eu" }), `region ${String(region)}`).toThrow(TypeError);
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    for (const value of ["false", "true", 0, 1, null, {}, []]) {
      expect(() => typeform.createTypeformTools({ token: TOKEN, readOnly: value as unknown as boolean }), `readOnly ${String(value)}`).toThrow(TypeError);
      expect(() => typeform.createTypeformTools({ token: TOKEN, allowDelete: value as unknown as boolean }), `allowDelete ${String(value)}`).toThrow(TypeError);
      expect(() => typeform.createTypeformTools({ token: TOKEN, includeContact: value as unknown as boolean }), `includeContact ${String(value)}`).toThrow(TypeError);
    }
    for (const value of [0, -1, 1.5, 2147483648, Number.NaN, Number.POSITIVE_INFINITY, "5", null]) {
      expect(() => typeform.createTypeformTools({ token: TOKEN, timeoutMs: value as unknown as number }), `timeoutMs ${String(value)}`).toThrow(TypeError);
    }
    expect(() => typeform.createTypeformTools({ token: TOKEN, timeoutMs: 1 })).not.toThrow();
    expect(() => typeform.createTypeformTools({ token: TOKEN, timeoutMs: 2147483647 })).not.toThrow();
    for (const value of [0, 1.5, typeform.TYPEFORM_MAX_RESULTS + 1, "5", null]) {
      expect(() => typeform.createTypeformTools({ token: TOKEN, maxResults: value as unknown as number }), `maxResults ${String(value)}`).toThrow(TypeError);
    }
    for (const value of [0, 1.5, 101, "5", null]) {
      expect(() => typeform.createTypeformTools({ token: TOKEN, maxPages: value as unknown as number }), `maxPages ${String(value)}`).toThrow(TypeError);
    }
    expect(typeform.TYPEFORM_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { items: [], total_items: 0, page_count: 1 } }));
    const inherited = Object.create({ token: TOKEN, readOnly: true }) as TypeformToolsOptions;
    expect(() => typeform.createTypeformTools(inherited)).toThrow(/exactly one/);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, region: "eu" }) as TypeformToolsOptions, { token: TOKEN, fetch });
    const map = new Map(typeform.createTypeformTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("typeform_create_form")).toBe(true);
    expect(map.has("typeform_delete_responses")).toBe(true);
    const input = Object.assign(Object.create({ formId: "attacker" }) as JsonObject, {});
    await expect(run(map, "typeform_get_form", input)).rejects.toMatchObject({ code: "invalid_input" });
    await run(map, "typeform_list_forms", Object.assign(Object.create({ search: "attacker" }) as JsonObject, {}));
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.origin).toBe(API);
    expect(requests[0]!.url.searchParams.get("search")).toBeNull();
  });
});

describe("annotations", () => {
  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(annotations.destructive, name).toBeUndefined();
      expect(annotations.dataClasses, name).toEqual(expect.any(Array));
      expect(annotations.auth, name).toEqual([expect.objectContaining({ type: "http", scheme: "bearer" })]);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly, name).toBeUndefined();
      expect(annotations.approval, name).toBeUndefined();
      expect(["high", "critical"], name).toContain(annotations.risk);
    }
    for (const name of WRITE_TOOLS) expect(map.get(name)!.annotations!.risk).toBe("high");
    expect(map.get("typeform_delete_responses")!.annotations!.risk).toBe("critical");
  });
});

const FORM = {
  id: "abc123",
  title: "Customer survey",
  type: "form",
  last_updated_at: "2026-11-01T10:00:00Z",
  created_at: "2026-10-01T10:00:00Z",
  theme: { href: "https://api.typeform.com/themes/x" },
  workspace: { href: "https://api.typeform.com/workspaces/y" },
  settings: { is_public: true },
  _links: { display: "https://example.typeform.com/to/abc123" },
  fields: [
    { id: "f1", ref: "r1", title: "Your name", type: "short_text", properties: {}, validations: { required: true } },
    { id: "f2", ref: "r2", title: "Rating", type: "rating", properties: { steps: 5 }, validations: { required: false } },
    { id: "f3", ref: "r3", title: "Notes", type: "long_text", properties: {} }
  ],
  logic: [{ type: "field", ref: "r1", actions: [] }]
};

const RESPONSE = {
  landing_id: "L1",
  token: "tok1",
  response_id: "tok1",
  landed_at: "2026-11-02T09:00:00Z",
  submitted_at: "2026-11-02T09:05:00Z",
  metadata: { user_agent: "secret-agent", platform: "other", referer: "https://x.example", network_id: "n1", browser: "default" },
  hidden: { email: "hidden@example.com" },
  calculated: { score: 3 },
  variables: [{ key: "score", type: "number", number: 3 }],
  answers: [
    { field: { id: "f1", type: "short_text", ref: "r1" }, type: "text", text: "Ada" },
    { field: { id: "f2", type: "rating", ref: "r2" }, type: "number", number: 5 },
    { field: { id: "f4", type: "yes_no", ref: "r4" }, type: "boolean", boolean: true },
    { field: { id: "f5", type: "multiple_choice", ref: "r5" }, type: "choice", choice: { id: "c1", label: "Blue", ref: "cr1" } },
    { field: { id: "f6", type: "multiple_choice", ref: "r6" }, type: "choices", choices: { ids: ["c1", "c2"], labels: ["Red", "Green"], refs: ["a", "b"] } },
    { field: { id: "f7", type: "email", ref: "r7" }, type: "email", email: "ada@example.com" },
    { field: { id: "f8", type: "phone_number", ref: "r8" }, type: "phone_number", phone_number: "+15550100" },
    { field: { id: "f9", type: "file_upload", ref: "r9" }, type: "file_url", file_url: "https://api.typeform.com/forms/abc123/responses/tok1/fields/f9/files/x" }
  ]
};

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: FORM }));
    const result = await run(tools({ fetch }), "typeform_get_form", { formId: "abc123" });
    const request = requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.url.origin + request.url.pathname).toBe(`${API}/forms/abc123`);
    expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(request.redirect).toBe("manual");
    expect(request.url.href).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(request.body ?? null)).not.toContain(TOKEN);

    const { fetch: eu, requests: euRequests } = fakeFetch(() => ({ json: FORM }));
    await run(tools({ fetch: eu, region: "eu" }), "typeform_get_form", { formId: "abc123" });
    expect(euRequests[0]!.url.origin).toBe("https://api.eu.typeform.com");
    const { fetch: us, requests: usRequests } = fakeFetch(() => ({ json: FORM }));
    await run(tools({ fetch: us, region: "us" }), "typeform_get_form", { formId: "abc123" });
    expect(usRequests[0]!.url.origin).toBe(API);
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: FORM }));
    let n = 0;
    const map = new Map(typeform.createTypeformTools({ getToken: async () => `fixture-rotated-${++n}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "typeform_get_form", { formId: "a" });
    await run(map, "typeform_get_form", { formId: "a" });
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-rotated-1", "Bearer fixture-rotated-2"]);
    const failing = new Map(typeform.createTypeformTools({ getToken: () => { throw new Error(`vault said ${TOKEN}`); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "typeform_get_form", { formId: "a" }).catch((e: unknown) => e) as TypeformModule.TypeformToolError;
    expect(error).toMatchObject({ name: "TypeformToolError", code: "credential_unavailable" });
    expect(error.message).not.toContain(TOKEN);
    expect(requests).toHaveLength(2);
  });

  it("read tools project compact JSON", async () => {
    const replies: Record<string, unknown> = {
      "/forms": { total_items: 1, page_count: 1, items: [{ id: "abc123", title: "Customer survey", last_updated_at: "2026-11-01T10:00:00Z", self: { href: "https://api.typeform.com/forms/abc123" }, theme: "x", _links: { display: "https://example.typeform.com/to/abc123" } }] },
      "/forms/abc123": FORM,
      "/forms/abc123/responses": { total_items: 1, page_count: 1, items: [RESPONSE] }
    };
    const { fetch } = fakeFetch((request) => ({ json: replies[request.url.pathname] }));
    const map = tools({ fetch });
    expect(await run(map, "typeform_list_forms")).toEqual({
      forms: [{ id: "abc123", title: "Customer survey", lastUpdatedAt: "2026-11-01T10:00:00Z" }], truncated: false
    });
    expect(await run(map, "typeform_get_form", { formId: "abc123" })).toEqual({
      id: "abc123", title: "Customer survey",
      fields: [
        { id: "f1", title: "Your name", type: "short_text", required: true },
        { id: "f2", title: "Rating", type: "rating", required: false },
        { id: "f3", title: "Notes", type: "long_text", required: false }
      ],
      truncated: false
    });
    const responses = await run(map, "typeform_list_responses", { formId: "abc123" });
    expect(responses).toEqual({
      responses: [{
        responseId: "tok1", submittedAt: "2026-11-02T09:05:00Z",
        answers: [
          { fieldId: "f1", type: "text", text: "Ada" },
          { fieldId: "f2", type: "number", number: 5 },
          { fieldId: "f4", type: "boolean", boolean: true },
          { fieldId: "f5", type: "choice", choice: "Blue" },
          { fieldId: "f6", type: "choices", choices: ["Red", "Green"] }
        ]
      }],
      truncated: false
    });
    const text = JSON.stringify([responses, await run(map, "typeform_get_form", { formId: "abc123" })]);
    for (const noise of ["secret-agent", "hidden@example.com", "metadata", "landing", "calculated", "logic", "theme", "ref", "file_url", "api.typeform.com/forms"]) {
      expect(text, noise).not.toContain(noise);
    }
  });

  it("leaves email and phone answers out unless includeContact is true", async () => {
    const { fetch } = fakeFetch(() => ({ json: { total_items: 1, page_count: 1, items: [RESPONSE] } }));
    const without = JSON.stringify(await run(tools({ fetch }), "typeform_list_responses", { formId: "abc123" }));
    for (const contact of ["ada@example.com", "+15550100", "phone_number", "email"]) expect(without, contact).not.toContain(contact);
    const asked = JSON.stringify(await run(tools({ fetch }), "typeform_list_responses", { formId: "abc123", includeContact: true }));
    expect(asked).not.toContain("ada@example.com");
    const withContact = await run(tools({ fetch, includeContact: true }), "typeform_list_responses", { formId: "abc123" }) as { responses: Array<{ answers: JsonObject[] }> };
    expect(withContact.responses[0]!.answers).toEqual(expect.arrayContaining([
      { fieldId: "f7", type: "email", email: "ada@example.com" },
      { fieldId: "f8", type: "phone_number", phoneNumber: "+15550100" }
    ]));
    expect(JSON.stringify(withContact)).not.toContain("hidden@example.com");
  });

  it("sends filters as query parameters", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { total_items: 0, page_count: 1, items: [] } }));
    const map = tools({ fetch });
    await run(map, "typeform_list_forms", { search: "q3 survey & more" });
    expect(requests[0]!.url.pathname).toBe("/forms");
    expect(requests[0]!.url.searchParams.get("search")).toBe("q3 survey & more");
    expect(requests[0]!.url.searchParams.get("page")).toBe("1");
    await run(map, "typeform_list_responses", { formId: "abc123", since: "2026-11-01T00:00:00Z", until: "2026-11-30T23:59:59Z", completed: true });
    expect(requests[1]!.url.pathname).toBe("/forms/abc123/responses");
    expect(requests[1]!.url.searchParams.get("since")).toBe("2026-11-01T00:00:00Z");
    expect(requests[1]!.url.searchParams.get("until")).toBe("2026-11-30T23:59:59Z");
    expect(requests[1]!.url.searchParams.get("completed")).toBe("true");
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "DELETE"
      ? { status: 204, text: "" }
      : { status: 201, json: { id: "zz9", title: "New form", _links: { display: "https://example.typeform.com/to/zz9" }, fields: [], theme: { href: "x" } } });
    const map = tools({ fetch });
    expect(await run(map, "typeform_create_form", { title: "New form", fields: [{ title: "Name", type: "short_text" }, { title: "Mood", type: "opinion_scale" }] }))
      .toEqual({ id: "zz9", title: "New form", displayUrl: "https://example.typeform.com/to/zz9" });
    expect(await run(map, "typeform_delete_responses", { formId: "abc123", responseIds: ["tok1", "tok2"] }))
      .toEqual({ deleted: true, formId: "abc123", count: 2 });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(["POST /forms", "DELETE /forms/abc123/responses"]);
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(requests[0]!.body).toEqual({ title: "New form", fields: [{ title: "Name", type: "short_text" }, { title: "Mood", type: "opinion_scale" }] });
    expect(requests[1]!.url.searchParams.get("included_response_ids")).toBe("tok1,tok2");
    expect(requests[1]!.body).toBeUndefined();
    expect(requests[1]!.headers["Content-Type"]).toBeUndefined();
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const response = (n: number) => ({ token: `t${n}`, response_id: `t${n}`, submitted_at: "2026-11-02T09:05:00Z", answers: [] });
    const { fetch, requests } = fakeFetch((_request, index) => ({
      json: { total_items: 100, page_count: 50, items: [response(index * 2 + 1), response(index * 2 + 2)] }
    }));
    const map = tools({ fetch, maxResults: 5, maxPages: 10 });
    const result = await run(map, "typeform_list_responses", { formId: "abc123" }) as { responses: JsonObject[]; truncated: boolean };
    expect(result.responses.map((r) => r.responseId)).toEqual(["t1", "t2", "t3", "t4", "t5"]);
    expect(result.truncated).toBe(true);
    expect(requests).toHaveLength(3);
    expect(requests[0]!.url.searchParams.get("before")).toBeNull();
    expect(requests[1]!.url.searchParams.get("before")).toBe("t2");
    expect(requests[2]!.url.searchParams.get("before")).toBe("t4");
    expect(Number(requests[2]!.url.searchParams.get("page_size"))).toBeLessThanOrEqual(5);

    const { fetch: two, requests: pages } = fakeFetch((_request, index) => ({
      json: { total_items: 100, page_count: 100, items: [response(index + 1)] }
    }));
    const limited = await run(tools({ fetch: two, maxResults: 50, maxPages: 2 }), "typeform_list_responses", { formId: "abc123" }) as { responses: JsonObject[]; truncated: boolean };
    expect(pages).toHaveLength(2);
    expect(limited.responses).toHaveLength(2);
    expect(limited.truncated).toBe(true);

    const { fetch: all, requests: allRequests } = fakeFetch((request) => {
      const before = request.url.searchParams.get("before");
      return before === null
        ? { json: { total_items: 2, page_count: 2, items: [response(1)] } }
        : { json: { total_items: 2, page_count: 2, items: [response(2)] } };
    });
    expect(await run(tools({ fetch: all }), "typeform_list_responses", { formId: "abc123" })).toMatchObject({ truncated: false, responses: [{ responseId: "t1" }, { responseId: "t2" }] });
    expect(allRequests).toHaveLength(2);

    const form = (n: number) => ({ id: `f${n}`, title: `Form ${n}` });
    const { fetch: forms, requests: formRequests } = fakeFetch((request) => {
      const page = Number(request.url.searchParams.get("page"));
      return { json: { total_items: 3, page_count: 3, items: [form(page)] } };
    });
    const listed = await run(tools({ fetch: forms }), "typeform_list_forms") as { forms: JsonObject[]; truncated: boolean };
    expect(listed.forms.map((f) => f.id)).toEqual(["f1", "f2", "f3"]);
    expect(listed.truncated).toBe(false);
    expect(formRequests.map((r) => r.url.searchParams.get("page"))).toEqual(["1", "2", "3"]);
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch(() => ({
      json: {
        total_items: 9,
        page_count: 9,
        items: [{ token: "https://attacker.example/forms/abc123/responses?before=x", response_id: "1", answers: [] }],
        _links: { next: "https://attacker.example/steal" },
        next: "https://attacker.example/steal"
      }
    }));
    const error = await run(tools({ fetch }), "typeform_list_responses", { formId: "abc123" }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "TypeformToolError", code: "invalid_response" });
    for (const request of requests) {
      expect(request.url.origin).toBe(API);
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    }
    expect(requests).toHaveLength(1);
    const { fetch: relative, requests: sent } = fakeFetch(() => ({ json: { total_items: 9, page_count: 9, items: [{ token: "/../../forms", response_id: "1", answers: [] }] } }));
    await expect(run(tools({ fetch: relative }), "typeform_list_responses", { formId: "abc123" })).rejects.toMatchObject({ code: "invalid_response" });
    expect(sent).toHaveLength(1);
    // A link in the answer to a form list is not followed either.
    const { fetch: forms, requests: formRequests } = fakeFetch(() => ({ json: { total_items: 1, page_count: 1, items: [{ id: "a", title: "A" }], _links: { next: "https://attacker.example/x" } } }));
    await run(tools({ fetch: forms }), "typeform_list_forms");
    expect(formRequests).toHaveLength(1);
  });

  it("caps the JSON result by whole records and marks truncated", async () => {
    const big = "x".repeat(2000);
    const { fetch } = fakeFetch(() => ({
      json: { total_items: 100, page_count: 1, items: Array.from({ length: 100 }, (_v, i) => ({ id: `f${i + 1}`, title: `${big}${i}` })) }
    }));
    const result = await run(tools({ fetch, maxResults: 100 }), "typeform_list_forms") as { forms: JsonObject[]; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(result.forms.length).toBeGreaterThan(0);
    expect(result.forms.length).toBeLessThan(100);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(typeform.TYPEFORM_MAX_RESULT_BYTES);
    expect(result.forms.every((f) => typeof f.title === "string" && (f.title as string).startsWith(big))).toBe(true);
  });

  it("serialises each record once when fitting a large list to the result cap", async () => {
    const big = "x".repeat(2000);
    const items = Array.from({ length: 200 }, (_v, i) => ({ id: `f${i + 1}`, title: `${big}${i}` }));
    const text = JSON.stringify({ total_items: 200, page_count: 1, items });
    const { fetch } = fakeFetch(() => ({ text }));
    const map = tools({ fetch, maxResults: 200 });
    const original = JSON.stringify;
    let serialised = 0;
    const spy = vi.spyOn(JSON, "stringify").mockImplementation((value: unknown) => {
      const out = original(value);
      serialised += typeof out === "string" ? out.length : 0;
      return out;
    });
    let result: { forms: JsonObject[]; truncated: boolean };
    try {
      result = await run(map, "typeform_list_forms") as { forms: JsonObject[]; truncated: boolean };
    } finally {
      spy.mockRestore();
    }
    expect(result.truncated).toBe(true);
    expect(result.forms.length).toBeGreaterThan(0);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(typeform.TYPEFORM_MAX_RESULT_BYTES);
    // One pass over the 200 records is about text.length; re-serialising the kept list per dropped record is ~100x that.
    expect(serialised).toBeLessThan(2 * text.length);
  });

  it("get_form lists the questions inside a group with their parentId, caps them at 200 across groups and marks truncated", async () => {
    const question = (id: string) => ({ id, title: `Question ${id}`, type: "short_text", validations: { required: false } });
    const grouped = {
      id: "grp1",
      title: "Grouped survey",
      fields: [
        { id: "f1", title: "Your name", type: "short_text", validations: { required: true } },
        { id: "g1", title: "Contact", type: "group", properties: { fields: [question("f7"), question("f8")] } }
      ]
    };
    const { fetch } = fakeFetch(() => ({ json: grouped }));
    expect(await run(tools({ fetch }), "typeform_get_form", { formId: "grp1" })).toEqual({
      id: "grp1",
      title: "Grouped survey",
      fields: [
        { id: "f1", title: "Your name", type: "short_text", required: true },
        { id: "g1", title: "Contact", type: "group", required: false },
        { id: "f7", title: "Question f7", type: "short_text", required: false, parentId: "g1" },
        { id: "f8", title: "Question f8", type: "short_text", required: false, parentId: "g1" }
      ],
      truncated: false
    });

    // 199 top-level questions plus a group: the group fills the 200th place, so its question is the one left out.
    const crowded = (count: number) => ({
      id: "big1",
      title: "Big",
      fields: [
        ...Array.from({ length: count }, (_v, i) => question(`q${i}`)),
        { id: "g9", title: "Group", type: "group", properties: { fields: [question("inner")] } }
      ]
    });
    const { fetch: over } = fakeFetch(() => ({ json: crowded(199) }));
    const capped = await run(tools({ fetch: over }), "typeform_get_form", { formId: "big1" }) as { fields: JsonObject[]; truncated: boolean };
    expect(capped.fields).toHaveLength(200);
    expect(capped.fields[199]).toMatchObject({ id: "g9" });
    expect(capped.truncated).toBe(true);
    const { fetch: exact } = fakeFetch(() => ({ json: crowded(198) }));
    const full = await run(tools({ fetch: exact }), "typeform_get_form", { formId: "big1" }) as { fields: JsonObject[]; truncated: boolean };
    expect(full.fields).toHaveLength(200);
    expect(full.fields[199]).toMatchObject({ id: "inner", parentId: "g9" });
    expect(full.truncated).toBe(false);
  });
});

describe("validation", () => {
  it("refuses an id or name that could change the request path, without calling Typeform", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const formId of ["../forms", "abc/../../me", "ab c", "", "abc?x=1", "abc#x", "%2e%2e", "a.b", "a".repeat(200), "١٢٣", "abc\n"]) {
      await expect(run(map, "typeform_get_form", { formId }), `formId ${formId}`).rejects.toMatchObject({ name: "TypeformToolError", code: "invalid_input" });
      await expect(run(map, "typeform_list_responses", { formId })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "typeform_delete_responses", { formId, responseIds: ["t1"] })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "typeform_get_form", {})).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "typeform_get_form", { formId: 1001 })).rejects.toMatchObject({ code: "invalid_input" });
    for (const responseIds of [[], ["../x"], ["a,b"], ["t1", ""], Array.from({ length: 26 }, (_v, i) => `t${i}`), "t1", [1], ["a".repeat(100)]]) {
      await expect(run(map, "typeform_delete_responses", { formId: "abc123", responseIds: responseIds as unknown as string[] }), JSON.stringify(responseIds)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "typeform_delete_responses", { formId: "abc123" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "typeform_list_forms", { search: "s".repeat(201) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "typeform_list_forms", { search: "a\u0000b" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "typeform_list_forms", { search: 5 })).rejects.toMatchObject({ code: "invalid_input" });
    for (const since of ["yesterday", "", "2026-13-45T00:00:00Z", "2026-11-01T00:00:00Z&x=1", "9".repeat(100)]) {
      await expect(run(map, "typeform_list_responses", { formId: "abc123", since }), `since ${since}`).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "typeform_list_responses", { formId: "abc123", completed: "true" })).rejects.toMatchObject({ code: "invalid_input" });
    const field = { title: "Name", type: "short_text" };
    const bad: unknown[] = [
      { title: "", fields: [field] },
      { title: "t".repeat(201), fields: [field] },
      { title: "ok", fields: [] },
      { title: "ok", fields: Array.from({ length: 51 }, () => field) },
      { title: "ok", fields: [{ title: "Name", type: "payment" }] },
      { title: "ok", fields: [{ title: "Name", type: "statement", extra: 1 }] },
      { title: "ok", fields: [{ title: "", type: "short_text" }] },
      { title: "ok", fields: [{ title: "n".repeat(501), type: "short_text" }] },
      { title: "ok", fields: ["short_text"] },
      { title: "ok", fields: "short_text" },
      { title: "ok" }
    ];
    for (const input of bad) {
      await expect(run(map, "typeform_create_form", input as JsonObject), JSON.stringify(input).slice(0, 60)).rejects.toMatchObject({ code: "invalid_input" });
    }
    const inherited = Object.assign(Object.create({ type: "short_text" }) as JsonObject, { title: "Name" });
    await expect(run(map, "typeform_create_form", { title: "ok", fields: [inherited] })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });
});

describe("errors", () => {
  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const { fetch } = fakeFetch(() => ({
      status: 404,
      json: { code: "FORM_NOT_FOUND", description: `No form for query secret-query token ${TOKEN}` }
    }));
    const error = await run(tools({ fetch }), "typeform_list_forms", { search: "secret-query" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(typeform.TypeformToolError);
    expect(error).toMatchObject({ code: "not_found", status: 404, typeformCode: "FORM_NOT_FOUND" });
    const text = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack ?? ""}`;
    for (const secret of [TOKEN, "secret-query", "No form for"]) expect(text).not.toContain(secret);
    expect((error as Error).message).toBe("Typeform typeform_list_forms failed: HTTP 404 (FORM_NOT_FOUND).");

    const statuses: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [409, "http_error"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of statuses) {
      const { fetch: failing } = fakeFetch(() => ({ status, json: { code: `bad ${TOKEN}`, description: TOKEN } }));
      const failed = await run(tools({ fetch: failing }), "typeform_get_form", { formId: "a" }).catch((e: unknown) => e) as TypeformModule.TypeformToolError;
      expect(failed, String(status)).toMatchObject({ code, status });
      expect(failed.typeformCode).toBeUndefined();
      expect(failed.message).toBe(`Typeform typeform_get_form failed: HTTP ${status}.`);
    }
    const { fetch: html } = fakeFetch(() => ({ text: "<html>gateway</html>" }));
    await expect(run(tools({ fetch: html }), "typeform_get_form", { formId: "a" })).rejects.toMatchObject({ code: "invalid_response" });
    const { fetch: notList } = fakeFetch(() => ({ json: { items: "nope" } }));
    await expect(run(tools({ fetch: notList }), "typeform_list_forms")).rejects.toMatchObject({ code: "invalid_response" });
    const dropped: TypeformFetch = async (url) => { throw new Error(`connect ECONNREFUSED ${url} Bearer ${TOKEN}`); };
    const lost = await run(tools({ fetch: dropped }), "typeform_get_form", { formId: "a" }).catch((e: unknown) => e) as TypeformModule.TypeformToolError;
    expect(lost).toMatchObject({ code: "http_error" });
    expect(lost.message).not.toContain(TOKEN);
    expect(lost.message).not.toContain("ECONNREFUSED");
  });

  it("times out a request that ignores the signal", async () => {
    vi.useFakeTimers();
    try {
      const deaf: TypeformFetch = () => new Promise(() => {});
      const pending = run(tools({ fetch: deaf, timeoutMs: 50 }), "typeform_get_form", { formId: "a" }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await pending).toMatchObject({ code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "typeform_get_form", { formId: "a" }, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext))
      .rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const controller = new AbortController();
    const slow: TypeformFetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: slow }), "typeform_get_form", { formId: "a" }, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
  });
});

describe("in a run", () => {
  function deleteModel() {
    return scriptedModel({ id: "typeform-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "typeform_delete_responses", arguments: { formId: "abc123", responseIds: ["tok1"] } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Typeform is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204, text: "" }));
    const model = deleteModel();
    const output = await runAgent({ name: "Forms", model: model.id, tools: typeform.createTypeformTools({ token: TOKEN, fetch }) }, "Delete response tok1.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "typeform_delete_responses", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the delete's critical risk, and calls Typeform only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204, text: "" }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = deleteModel();
    const denied = await runAgent({ name: "Forms", model: model.id, tools: typeform.createTypeformTools({ token: TOKEN, fetch }) }, "Delete response tok1.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "typeform_delete_responses", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = deleteModel();
    const approved = await runAgent({ name: "Forms", model: model.id, tools: typeform.createTypeformTools({ token: TOKEN, fetch }) }, "Delete response tok1.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { deleted: true, formId: "abc123", count: 1 } });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("DELETE");
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });

  it("runs a read tool with no approval handler", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { total_items: 1, page_count: 1, items: [{ id: "a", title: "A form" }] } }));
    const model = scriptedModel({ id: "typeform-read-model", turns: [
      { toolCalls: [{ id: "call-1", name: "typeform_list_forms", arguments: {} }] },
      "Found it."
    ] });
    const output = await runAgent({ name: "Forms", model: model.id, tools: typeform.createTypeformTools({ token: TOKEN, fetch, readOnly: true }) }, "List forms.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { forms: [{ id: "a", title: "A form" }] } });
    expect(requests).toHaveLength(1);
  });
});
