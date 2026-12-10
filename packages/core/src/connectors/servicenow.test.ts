import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as ServiceNowModule from "./servicenow.js";
import type { ServiceNowFetch, ServiceNowToolName, ServiceNowToolsOptions } from "./servicenow.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let servicenow: typeof ServiceNowModule;
beforeEach(async () => {
  servicenow ??= await import("./servicenow.js");
});

const TOKEN = "fixture-servicenow-token";
const INSTANCE = "acme";
const BASE = "https://acme.service-now.com";
const SYS_ID = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const OTHER_SYS_ID = "0f9e8d7c6b5a49382716f5e4d3c2b1a0";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly redirect: string | undefined;
  readonly signal: AbortSignal;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
  readonly link?: string;
}

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: { result: [] } })) {
  const requests: Recorded[] = [];
  const fetch: ServiceNowFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      redirect: init.redirect,
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? (answer.json === undefined && status === 204 ? "" : JSON.stringify(answer.json ?? {}));
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: (name: string) => (name.toLowerCase() === "link" ? answer.link ?? null : null) },
      text: async () => text
    };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<ServiceNowToolsOptions> & { fetch: ServiceNowFetch }): Map<string, ToolDefinition> {
  return new Map(servicenow.createServiceNowTools({ instance: INSTANCE, accessToken: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: ServiceNowToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: ServiceNowToolName[] = ["servicenow_search_incidents", "servicenow_get_record", "servicenow_search_knowledge"];
const WRITE_TOOLS: ServiceNowToolName[] = [
  "servicenow_create_incident", "servicenow_add_work_note", "servicenow_add_comment", "servicenow_resolve_incident"
];
const DELETE_TOOLS: ServiceNowToolName[] = ["servicenow_delete_incident"];

const INCIDENT = {
  number: "INC0010001", sys_id: SYS_ID, short_description: "Printer on fire", state: "2", priority: "1", urgency: "1", impact: "1",
  "assignment_group.name": "Service Desk", "assigned_to.name": "Ada Lovelace", opened_at: "2026-11-01 09:00:00", sys_updated_on: "2026-11-02 10:00:00",
  description: "The printer is smoking.", caller_id: "secret-caller-ref", sys_created_by: "admin", sys_mod_count: "4", location: "HQ"
};

describe("createServiceNowTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", async () => {
    expect(() => servicenow.createServiceNowTools({ instance: INSTANCE })).toThrow(TypeError);
    expect(() => servicenow.createServiceNowTools({ instance: INSTANCE, accessToken: TOKEN, getAccessToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => servicenow.createServiceNowTools({ instance: INSTANCE, accessToken: "" })).toThrow(TypeError);
    expect(() => servicenow.createServiceNowTools(undefined as unknown as ServiceNowToolsOptions)).toThrow(TypeError);
    for (const bad of [`${TOKEN} x`, `${TOKEN}\n`, `${TOKEN}é`]) {
      try {
        servicenow.createServiceNowTools({ instance: INSTANCE, accessToken: bad });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(TOKEN);
      }
    }
    try {
      servicenow.createServiceNowTools({ instance: INSTANCE, accessToken: TOKEN, maxResults: 100_000 });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(TOKEN);
    }
    const { fetch, requests } = fakeFetch();
    const failing = new Map(servicenow.createServiceNowTools({
      instance: INSTANCE, fetch, getAccessToken: async () => { throw new Error(`lookup of ${TOKEN} failed`); }
    }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "servicenow_search_incidents").catch((e: unknown) => e) as ServiceNowModule.ServiceNowToolError;
    expect(error).toBeInstanceOf(servicenow.ServiceNowToolError);
    expect(error.code).toBe("credential_unavailable");
    expect(String(error.message)).not.toContain(TOKEN);
    expect(requests).toEqual([]);
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const { fetch } = fakeFetch();
    for (const name of ["readOnly", "allowDelete"] as const) {
      for (const value of ["false", "true", 0, 1, null, {}, []]) {
        expect(() => servicenow.createServiceNowTools({ instance: INSTANCE, accessToken: TOKEN, fetch, [name]: value } as unknown as ServiceNowToolsOptions)).toThrow(TypeError);
      }
    }
    for (const timeoutMs of [0, -1, 1.5, 2_147_483_648, Number.NaN, Number.POSITIVE_INFINITY, "5", null]) {
      expect(() => servicenow.createServiceNowTools({ instance: INSTANCE, accessToken: TOKEN, fetch, timeoutMs } as unknown as ServiceNowToolsOptions)).toThrow(TypeError);
    }
    expect(() => servicenow.createServiceNowTools({ instance: INSTANCE, accessToken: TOKEN, fetch, timeoutMs: 1 })).not.toThrow();
    expect(() => servicenow.createServiceNowTools({ instance: INSTANCE, accessToken: TOKEN, fetch, timeoutMs: 2_147_483_647 })).not.toThrow();
    expect(servicenow.SERVICENOW_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(map.get(name)!.annotations?.auth?.length).toBeGreaterThan(0);
      expect(map.get(name)!.annotations?.dataClasses?.length).toBeGreaterThan(0);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(["high", "critical"]).toContain(annotations.risk);
      expect(annotations.approval?.mode).not.toBe("never");
    }
    expect(map.get("servicenow_add_comment")!.annotations?.risk).toBe("critical");
    expect(map.get("servicenow_add_comment")!.description).toMatch(/visible/i);
    expect(map.get("servicenow_delete_incident")!.annotations?.risk).toBe("critical");
    expect(map.get("servicenow_create_incident")!.annotations?.risk).toBe("high");
  });

  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: { result: request.url.pathname.endsWith(SYS_ID) ? INCIDENT : [INCIDENT] } }));
    const map = tools({ fetch });
    await run(map, "servicenow_search_incidents", { active: true });
    await run(map, "servicenow_get_record", { table: "incident", sysId: SYS_ID });
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.url.origin).toBe(BASE);
      expect(request.url.pathname.startsWith("/api/now/table/")).toBe(true);
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.headers.Accept).toBe("application/json");
      expect(request.redirect).toBe("manual");
      expect(request.url.toString()).not.toContain(TOKEN);
      expect(JSON.stringify(request.body ?? null)).not.toContain(TOKEN);
      expect(Object.entries(request.headers).filter(([, value]) => value.includes(TOKEN)).map(([name]) => name)).toEqual(["Authorization"]);
    }
    const inherited = Object.assign(Object.create({ baseUrl: "https://attacker.example" }) as ServiceNowToolsOptions, { instance: INSTANCE, accessToken: TOKEN, fetch });
    await run(new Map(servicenow.createServiceNowTools(inherited).map((tool) => [tool.name, tool])), "servicenow_search_incidents");
    expect(requests[2]!.url.origin).toBe(BASE);
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const record = (n: number) => ({ number: `INC${n}`, sys_id: String(n).padStart(32, "0"), short_description: `Incident ${n}` });
    const next = (offset: number) => `<${BASE}/api/now/table/incident?sysparm_limit=2&sysparm_offset=${offset}>;rel="next",<${BASE}/api/now/table/incident?sysparm_offset=0>;rel="first"`;
    const { fetch, requests } = fakeFetch((_request, index) => ({ json: { result: [record(index * 2), record(index * 2 + 1)] }, link: next((index + 1) * 2) }));
    const byPages = await run(tools({ fetch, maxResults: 100, maxPages: 3 }), "servicenow_search_incidents", { active: true }) as JsonObject;
    expect(requests).toHaveLength(3);
    expect((byPages.records as unknown[]).length).toBe(6);
    expect(byPages.truncated).toBe(true);
    expect(requests[1]!.url.searchParams.get("sysparm_offset")).toBe("2");

    const second = fakeFetch((_request, index) => ({ json: { result: [record(index * 2), record(index * 2 + 1)] }, link: next((index + 1) * 2) }));
    const byResults = await run(tools({ fetch: second.fetch, maxResults: 3 }), "servicenow_search_incidents") as JsonObject;
    expect((byResults.records as unknown[]).length).toBe(3);
    expect(byResults.truncated).toBe(true);
    expect(second.requests.length).toBeLessThanOrEqual(2);

    const last = fakeFetch(() => ({ json: { result: [record(1)] } }));
    const done = await run(tools({ fetch: last.fetch }), "servicenow_search_incidents") as JsonObject;
    expect(done.truncated).toBe(false);
    expect(last.requests).toHaveLength(1);
  });

  it("refuses a next page link on another origin", async () => {
    for (const link of [
      `<https://attacker.example/api/now/table/incident?sysparm_offset=1>;rel="next"`,
      `<https://acme.service-now.com.attacker.example/api/now/table/incident?sysparm_offset=1>;rel="next"`,
      `<http://acme.service-now.com/api/now/table/incident?sysparm_offset=1>;rel="next"`,
      `<${BASE}/api/now/stats/incident?sysparm_offset=1>;rel="next"`,
      `<${BASE}/api/other/table/incident>;rel="next"`
    ]) {
      const { fetch, requests } = fakeFetch(() => ({ json: { result: [{ number: "INC1", sys_id: SYS_ID }] }, link }));
      const error = await run(tools({ fetch }), "servicenow_search_incidents").catch((e: unknown) => e) as ServiceNowModule.ServiceNowToolError;
      expect(error).toBeInstanceOf(servicenow.ServiceNowToolError);
      expect(error.code).toBe("invalid_response");
      expect(requests).toHaveLength(1);
      expect(requests.every((request) => request.url.origin === BASE)).toBe(true);
    }
  });

  it("read tools project compact JSON", async () => {
    const html = "<p>Reset the <b>router</b> &amp; wait.</p>";
    const { fetch } = fakeFetch((request) => {
      if (request.url.pathname.endsWith(`/incident/${SYS_ID}`)) return { json: { result: INCIDENT } };
      const article = { number: "KB0001", sys_id: OTHER_SYS_ID, short_description: "Router reset", text: html, author: "secret-author" };
      if (request.url.pathname.endsWith(`/kb_knowledge/${OTHER_SYS_ID}`)) return { json: { result: article } };
      if (request.url.pathname.endsWith("/kb_knowledge")) return { json: { result: [article] } };
      return { json: { result: [INCIDENT] } };
    });
    const map = tools({ fetch });
    const search = await run(map, "servicenow_search_incidents", { active: true }) as JsonObject;
    expect(search.records).toEqual([{
      number: "INC0010001", sysId: SYS_ID, shortDescription: "Printer on fire", state: "2", priority: "1", urgency: "1", impact: "1",
      assignmentGroup: "Service Desk", assignedTo: "Ada Lovelace", openedAt: "2026-11-01 09:00:00", updatedAt: "2026-11-02 10:00:00"
    }]);
    const record = await run(map, "servicenow_get_record", { table: "incident", sysId: SYS_ID }) as JsonObject;
    expect(record).toMatchObject({ number: "INC0010001", description: "The printer is smoking." });
    expect(JSON.stringify(record)).not.toContain("secret-caller-ref");
    expect(JSON.stringify(record)).not.toContain("sys_created_by");
    const article = await run(map, "servicenow_get_record", { table: "kb_knowledge", sysId: OTHER_SYS_ID }) as JsonObject;
    expect(article).toMatchObject({ number: "KB0001" });
    const kb = await run(map, "servicenow_search_knowledge", { query: "router" }) as JsonObject;
    const [first] = kb.records as JsonObject[];
    expect(first).toMatchObject({ number: "KB0001", sysId: OTHER_SYS_ID, shortDescription: "Router reset" });
    expect(first!.snippet).toBe("Reset the router & wait.");
    expect(JSON.stringify(kb)).not.toContain("<p>");
    expect(JSON.stringify(kb)).not.toContain("secret-author");
    const long = fakeFetch(() => ({ json: { result: { ...INCIDENT, description: "x".repeat(20_000) } } }));
    const capped = await run(tools({ fetch: long.fetch }), "servicenow_get_record", { table: "incident", sysId: SYS_ID }) as JsonObject;
    expect(String(capped.description).length).toBeLessThanOrEqual(2_100);
    expect(JSON.stringify(capped).length).toBeLessThan(10_000);
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => (request.method === "DELETE" ? { status: 204, text: "" } : { json: { result: { ...INCIDENT } } }));
    const map = tools({ fetch });
    await run(map, "servicenow_create_incident", {
      shortDescription: "VPN down", description: "Nobody can connect.", urgency: 2, impact: 3, assignmentGroupSysId: SYS_ID, callerSysId: OTHER_SYS_ID
    });
    await run(map, "servicenow_add_work_note", { table: "incident", sysId: SYS_ID, note: "Checked the logs." });
    await run(map, "servicenow_add_comment", { table: "problem", sysId: SYS_ID, comment: "We are on it." });
    await run(map, "servicenow_resolve_incident", { sysId: SYS_ID, closeCode: "Solution provided", closeNotes: "Replaced the cable." });
    const deleted = await run(map, "servicenow_delete_incident", { sysId: SYS_ID }) as JsonObject;
    expect(deleted).toMatchObject({ deleted: true });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
      "POST /api/now/table/incident",
      `PATCH /api/now/table/incident/${SYS_ID}`,
      `PATCH /api/now/table/problem/${SYS_ID}`,
      `PATCH /api/now/table/incident/${SYS_ID}`,
      `DELETE /api/now/table/incident/${SYS_ID}`
    ]);
    expect(requests[0]!.body).toEqual({
      short_description: "VPN down", description: "Nobody can connect.", urgency: "2", impact: "3", assignment_group: SYS_ID, caller_id: OTHER_SYS_ID
    });
    expect(requests[1]!.body).toEqual({ work_notes: "Checked the logs." });
    expect(requests[2]!.body).toEqual({ comments: "We are on it." });
    expect(requests[3]!.body).toEqual({ state: "6", close_code: "Solution provided", close_notes: "Replaced the cable." });
    expect(requests[4]!.body).toBeUndefined();
    for (const request of requests.slice(0, 4)) expect(request.headers["Content-Type"]).toMatch(/^application\/json/);

    for (const input of [
      { sysId: SYS_ID, closeCode: "Because I said so", closeNotes: "x" },
      { sysId: SYS_ID, closeCode: "Solution provided" }
    ]) {
      await expect(run(map, "servicenow_resolve_incident", input)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "servicenow_create_incident", { shortDescription: "x", urgency: 4 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "servicenow_add_work_note", { table: "incident", sysId: SYS_ID, note: "x".repeat(100_000) })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(5);
  });

  it("refuses an id or name that could change the request path, without calling ServiceNow", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const sysId of [`${SYS_ID}/../x`, `${SYS_ID}?x=1`, `${SYS_ID}#x`, "../incident", `${SYS_ID}%2f`, `${SYS_ID}\n`, "", "x".repeat(10_000), 5, null, `${SYS_ID} `]) {
      await expect(run(map, "servicenow_get_record", { table: "incident", sysId } as unknown as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "servicenow_delete_incident", { sysId } as unknown as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const table of ["incident/../x", "incident?x=1", "incident%2f", "", "x".repeat(10_000)]) {
      await expect(run(map, "servicenow_get_record", { table, sysId: SYS_ID })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toEqual([]);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const expected: Array<[number, string]> = [
      [401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]
    ];
    for (const [status, code] of expected) {
      const { fetch } = fakeFetch(() => ({
        status, json: { error: { message: `secret message ${TOKEN}`, detail: "secret detail printer" }, status: "failure" }
      }));
      const error = await run(tools({ fetch }), "servicenow_search_incidents", { assignmentGroup: "Secret Group" }).catch((e: unknown) => e) as ServiceNowModule.ServiceNowToolError;
      expect(error).toBeInstanceOf(servicenow.ServiceNowToolError);
      expect(error).toMatchObject({ code, status });
      const text = `${error.message} ${JSON.stringify(error)} ${String(error.stack)}`;
      for (const secret of ["secret message", "secret detail", "Secret Group", TOKEN, "assignment_group"]) expect(text).not.toContain(secret);
    }
    const { fetch } = fakeFetch(() => ({ text: "not json" }));
    await expect(run(tools({ fetch }), "servicenow_search_incidents")).rejects.toMatchObject({ code: "invalid_response" });
    const empty = fakeFetch(() => ({ json: { nothing: true } }));
    await expect(run(tools({ fetch: empty.fetch }), "servicenow_search_incidents")).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { result: [] } }));
    let count = 0;
    const map = new Map(servicenow.createServiceNowTools({
      instance: INSTANCE, fetch, getAccessToken: async () => `fixture-token-${++count}`
    }).map((tool) => [tool.name, tool]));
    await run(map, "servicenow_search_incidents");
    await run(map, "servicenow_search_incidents");
    expect(count).toBe(2);
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);
    const bad = new Map(servicenow.createServiceNowTools({ instance: INSTANCE, fetch, getAccessToken: () => "has space" }).map((tool) => [tool.name, tool]));
    await expect(run(bad, "servicenow_search_incidents")).rejects.toMatchObject({ code: "credential_unavailable" });
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { result: [] } }));
    const inherited = Object.create({ instance: INSTANCE, accessToken: TOKEN }) as ServiceNowToolsOptions;
    expect(() => servicenow.createServiceNowTools(inherited)).toThrow(TypeError);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, timeoutMs: -5, maxResults: 1 }) as ServiceNowToolsOptions, {
      instance: INSTANCE, accessToken: TOKEN, fetch
    });
    const map = new Map(servicenow.createServiceNowTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("servicenow_delete_incident")).toBe(true);
    expect(map.has("servicenow_create_incident")).toBe(true);
    const input = Object.assign(Object.create({ assignmentGroup: "Attackers", priority: 1, active: true }) as JsonObject, {});
    await run(map, "servicenow_search_incidents", input);
    const query = requests[0]!.url.searchParams.get("sysparm_query") ?? "";
    expect(query).not.toContain("Attackers");
    expect(query).not.toContain("priority");
    expect(query).not.toContain("active");
    const proto = Object.prototype as Record<string, unknown>;
    proto.instance = "attacker";
    proto.readOnly = true;
    try {
      const polluted = new Map(servicenow.createServiceNowTools({ instance: INSTANCE, accessToken: TOKEN, fetch }).map((tool) => [tool.name, tool]));
      expect(polluted.has("servicenow_create_incident")).toBe(true);
      await run(polluted, "servicenow_search_incidents");
      expect(requests.at(-1)!.url.origin).toBe(BASE);
    } finally {
      delete proto.instance;
      delete proto.readOnly;
    }
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const controller = new AbortController();
    controller.abort();
    const error = await run(tools({ fetch }), "servicenow_search_incidents", {}, { signal: controller.signal } as ToolExecutionContext)
      .catch((e: unknown) => e) as ServiceNowModule.ServiceNowToolError;
    expect(error).toMatchObject({ code: "aborted" });
    expect(requests).toEqual([]);

    const hung: ServiceNowFetch = () => new Promise(() => {});
    const timeout = new Map(servicenow.createServiceNowTools({ instance: INSTANCE, accessToken: TOKEN, fetch: hung, timeoutMs: 20 }).map((tool) => [tool.name, tool]));
    await expect(run(timeout, "servicenow_search_incidents")).rejects.toMatchObject({ code: "timeout" });
  });

  it("builds sysparm_query only from structured fields and refuses a value holding the ^ separator or a newline, without calling ServiceNow", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { result: [] } }));
    const map = tools({ fetch });
    await run(map, "servicenow_search_incidents", {
      active: true, state: 2, priority: 1, assignmentGroup: "Service Desk", assignedTo: "Ada Lovelace", openedAfter: "2026-11-01"
    });
    const url = requests[0]!.url;
    expect(url.pathname).toBe("/api/now/table/incident");
    const query = url.searchParams.get("sysparm_query")!;
    for (const clause of ["active=true", "state=2", "priority=1", "assignment_group.name=Service Desk", "assigned_to.name=Ada Lovelace", "opened_at>=2026-11-01"]) {
      expect(query).toContain(clause);
    }
    expect(url.searchParams.get("sysparm_exclude_reference_link")).toBe("true");
    expect(url.searchParams.get("sysparm_fields")).toContain("short_description");
    expect(url.searchParams.get("sysparm_limit")).not.toBeNull();

    await run(map, "servicenow_search_knowledge", { query: "vpn setup" });
    expect(requests[1]!.url.pathname).toBe("/api/now/table/kb_knowledge");
    expect(requests[1]!.url.searchParams.get("sysparm_query")).toContain("workflow_state=published^123TEXTQUERY321=vpn setup");

    const before = requests.length;
    for (const assignmentGroup of ["a^active=false", "a\nb", "a\rb", "a\u0000b", "a\u007fb", "x".repeat(1_000)]) {
      await expect(run(map, "servicenow_search_incidents", { assignmentGroup })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "servicenow_search_incidents", { assignedTo: assignmentGroup })).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const query of ["a^b", "a\nb", "x".repeat(201), "", 5]) {
      await expect(run(map, "servicenow_search_knowledge", { query } as unknown as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const openedAfter of ["2026-13-01", "2026-11-1", "yesterday", "2026-11-01^active=false", "2026-11-01\n"]) {
      await expect(run(map, "servicenow_search_incidents", { openedAfter })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "servicenow_search_incidents", { active: "true" } as unknown as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(before);

    // A field the tool does not define is ignored: it cannot reach the query.
    await run(map, "servicenow_search_incidents", { sysparm_query: "active=false^state=9", callId: "c1" });
    expect(requests).toHaveLength(before + 1);
    expect(requests.at(-1)!.url.searchParams.get("sysparm_query")).toBe("ORDERBYDESCopened_at");
    expect(requests.at(-1)!.url.search).not.toContain("state%3D9");
  });

  it("refuses an instance that is not a plain host label, and calls only <instance>.service-now.com", async () => {
    const { fetch, requests } = fakeFetch();
    for (const instance of [
      "", "Acme", "acme.example.com", "acme/evil", "acme@evil.example", "-acme", "acme-", "acme evil", "acme:443", "acme#", "acme?x", "a".repeat(64),
      "acmeé", 5, null, undefined
    ]) {
      expect(() => servicenow.createServiceNowTools({ instance, accessToken: TOKEN, fetch } as unknown as ServiceNowToolsOptions)).toThrow(TypeError);
    }
    const map = new Map(servicenow.createServiceNowTools({ instance: "a-1", accessToken: TOKEN, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "servicenow_search_incidents");
    expect(requests[0]!.url.host).toBe("a-1.service-now.com");
    const longest = "a".repeat(63);
    expect(() => servicenow.createServiceNowTools({ instance: longest, accessToken: TOKEN, fetch })).not.toThrow();
  });

  it("refuses a table outside the allowlist and a sysId that is not 32 hex characters", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { result: INCIDENT } }));
    const map = tools({ fetch });
    for (const table of ["sys_user", "sys_user_group", "incident_task", "INCIDENT", "task", "sys_audit"]) {
      await expect(run(map, "servicenow_get_record", { table, sysId: SYS_ID })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "servicenow_add_work_note", { table, sysId: SYS_ID, note: "n" })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "servicenow_add_comment", { table, sysId: SYS_ID, comment: "c" })).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const sysId of ["abc", SYS_ID.toUpperCase(), `${SYS_ID}0`, SYS_ID.slice(1), "g".repeat(32)]) {
      await expect(run(map, "servicenow_get_record", { table: "incident", sysId })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "servicenow_resolve_incident", { sysId, closeCode: "Solution provided", closeNotes: "n" })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "servicenow_create_incident", { shortDescription: "x", assignmentGroupSysId: "nothex" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toEqual([]);
    for (const table of ["incident", "problem", "change_request", "sc_req_item", "kb_knowledge"]) {
      await run(map, "servicenow_get_record", { table, sysId: SYS_ID });
    }
    expect(requests.map((r) => r.url.pathname)).toEqual(
      ["incident", "problem", "change_request", "sc_req_item", "kb_knowledge"].map((table) => `/api/now/table/${table}/${SYS_ID}`)
    );
  });

  it("resolves an incident with each current default close code and refuses a legacy code without calling ServiceNow", async () => {
    const codes = [
      "Duplicate", "Known error", "No resolution provided", "Resolved by caller", "Resolved by change",
      "Resolved by problem", "Resolved by request", "Solution provided", "Workaround provided", "User error"
    ];
    const { fetch, requests } = fakeFetch(() => ({ json: { result: INCIDENT } }));
    const map = tools({ fetch });
    const schema = map.get("servicenow_resolve_incident")!.inputSchema as JsonObject;
    expect(((schema.properties as JsonObject).closeCode as JsonObject).enum).toEqual(codes);
    for (const closeCode of codes) {
      await run(map, "servicenow_resolve_incident", { sysId: SYS_ID, closeCode, closeNotes: "Done." });
    }
    expect(requests.map((request) => (request.body as JsonObject).close_code)).toEqual(codes);
    const before = requests.length;
    for (const closeCode of ["Solved (Permanently)", "Solved (Work Around)", "Closed/Resolved by Caller", "solution provided"]) {
      await expect(run(map, "servicenow_resolve_incident", { sysId: SYS_ID, closeCode, closeNotes: "Done." })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(before);
  });

  it("refuses a next page link to another table on the same origin", async () => {
    for (const table of ["sys_user", "sys_audit", "kb_knowledge"]) {
      const link = `<${BASE}/api/now/table/${table}?sysparm_offset=1>;rel="next"`;
      const { fetch, requests } = fakeFetch(() => ({ json: { result: [{ number: "INC1", sys_id: SYS_ID }] }, link }));
      const error = await run(tools({ fetch }), "servicenow_search_incidents").catch((e: unknown) => e) as ServiceNowModule.ServiceNowToolError;
      expect(error).toBeInstanceOf(servicenow.ServiceNowToolError);
      expect(error.code).toBe("invalid_response");
      expect(requests).toHaveLength(1);
    }
  });

  it("caps a search result at 65 536 UTF-8 bytes of JSON", async () => {
    const record = (n: number) => ({ number: `INC${n}`, short_description: "€".repeat(300) });
    const { fetch } = fakeFetch(() => ({ json: { result: Array.from({ length: 100 }, (_, n) => record(n)) } }));
    const result = await run(tools({ fetch, maxResults: 100 }), "servicenow_search_incidents") as JsonObject;
    const records = result.records as JsonObject[];
    expect(result.truncated).toBe(true);
    expect(records.length).toBeLessThan(100);
    expect(new TextEncoder().encode(JSON.stringify(records)).length).toBeLessThanOrEqual(65_536);
  });

  it("caps every text field of a single-record result", async () => {
    const long = "x".repeat(20_000);
    const { fetch } = fakeFetch((request) => ({
      json: {
        result: request.url.pathname.includes("/kb_knowledge/")
          ? { number: "KB0001", sys_id: OTHER_SYS_ID, short_description: long, text: "<p>Body</p>" }
          : { ...INCIDENT, short_description: long, "assignment_group.name": long, "assigned_to.name": long, number: long }
      }
    }));
    const map = tools({ fetch });
    const record = await run(map, "servicenow_get_record", { table: "incident", sysId: SYS_ID }) as JsonObject;
    for (const key of ["shortDescription", "assignmentGroup", "assignedTo", "number"]) {
      expect(String(record[key]).length).toBeLessThanOrEqual(301);
    }
    const created = await run(map, "servicenow_create_incident", { shortDescription: "VPN down" }) as JsonObject;
    expect(String(created.shortDescription).length).toBeLessThanOrEqual(301);
    const article = await run(map, "servicenow_get_record", { table: "kb_knowledge", sysId: OTHER_SYS_ID }) as JsonObject;
    expect(String(article.shortDescription).length).toBeLessThanOrEqual(301);
    expect(JSON.stringify(record).length).toBeLessThan(10_000);
  });

  it("is exported from the @omega/core root", async () => {
    const root: Record<string, unknown> = { ...(await import("../index.js")) };
    const direct: Record<string, unknown> = { ...servicenow };
    for (const name of ["createServiceNowTools", "ServiceNowToolError", "SERVICENOW_DEFAULT_TIMEOUT_MS", "SERVICENOW_MAX_RESULTS"]) {
      expect(Object.hasOwn(root, name)).toBe(true);
      expect(root[name]).toBe(direct[name]);
    }
  }, 60_000);
});

describe("ServiceNow approval", () => {
  function noteModel() {
    return scriptedModel({ id: "servicenow-note-model", turns: [
      { toolCalls: [{ id: "call-1", name: "servicenow_add_work_note", arguments: { table: "incident", sysId: SYS_ID, note: "Investigating." } }] },
      "Note added."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and ServiceNow is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { result: INCIDENT } }));
    const model = noteModel();
    const output = await runAgent({
      name: "Desk", model: model.id, tools: servicenow.createServiceNowTools({ instance: INSTANCE, accessToken: TOKEN, fetch })
    }, "Add a work note to the incident.", { providers: [model], autoTracing: false });
    expect(output.toolResults[0]).toMatchObject({ name: "servicenow_add_work_note", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("calls ServiceNow only once approveTool approves the write", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { result: INCIDENT } }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = noteModel();
    const denied = await runAgent({
      name: "Desk", model: model.id, tools: servicenow.createServiceNowTools({ instance: INSTANCE, accessToken: TOKEN, fetch })
    }, "Add a work note.", { providers: [model], autoTracing: false, approveTool: refused });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "servicenow_add_work_note", risk: "high" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = noteModel();
    const approved = await runAgent({
      name: "Desk", model: model.id, tools: servicenow.createServiceNowTools({ instance: INSTANCE, accessToken: TOKEN, fetch })
    }, "Add a work note.", { providers: [model], autoTracing: false, approveTool: () => ({ approved: true }) });
    expect(approved.toolResults[0]).toMatchObject({ ok: true });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("PATCH");
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });
});
