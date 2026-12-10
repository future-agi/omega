import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as BambooHrModule from "./bamboohr.js";
import type { BambooHrFetch, BambooHrToolName, BambooHrToolsOptions } from "./bamboohr.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let bamboo: typeof BambooHrModule;
beforeEach(async () => {
  bamboo ??= await import("./bamboohr.js");
});

const KEY = "fixture-bamboohr-token";
const ORIGIN = "https://acme.bamboohr.com";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly rawUrl: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly redirect: string | undefined;
  readonly signal: AbortSignal;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
  readonly headers?: Record<string, string>;
}

function fakeFetch(reply: (request: Recorded) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: BambooHrFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      rawUrl: url,
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      redirect: init.redirect,
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    const headers = new Map(Object.entries(answer.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
      text: async () => text
    };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<BambooHrToolsOptions> & { fetch: BambooHrFetch }): Map<string, ToolDefinition> {
  return new Map(bamboo.createBambooHrTools({ companyDomain: "acme", apiKey: KEY, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: BambooHrToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: BambooHrToolName[] = [
  "bamboohr_list_employees", "bamboohr_get_employee", "bamboohr_list_time_off_requests", "bamboohr_list_time_off_types", "bamboohr_list_whos_out"
];
const WRITE_TOOLS: BambooHrToolName[] = ["bamboohr_create_time_off_request", "bamboohr_update_employee"];
const DELETE_TOOLS: BambooHrToolName[] = ["bamboohr_cancel_time_off_request"];

function employee(id: string, extra: Record<string, unknown> = {}) {
  return {
    employeeId: id, firstName: "Ava", lastName: "Stone", preferredName: null, jobTitleName: "Engineer", status: "active",
    photoUrl: "https://acme.bamboohr.com/photos/secret.png", _restrictedFields: ["payRate"], ...extra
  };
}

function timeOff(id: string, extra: Record<string, unknown> = {}) {
  return {
    id, employeeId: "1001", categoryId: "3", startDate: "2026-12-01", endDate: "2026-12-02", amount: 2, unit: "days",
    status: "approved", requestedAt: "2026-11-01T10:00:00Z", statusUpdatedAt: "2026-11-02T10:00:00Z",
    employeeNote: "Family trip", managerNote: "Enjoy", internalAudit: { token: "vendor-noise" }, ...extra
  };
}

describe("createBambooHrTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    const { fetch } = fakeFetch();
    const secret = "fixture-second-credential";
    expect(() => bamboo.createBambooHrTools({ companyDomain: "acme", fetch })).toThrow(TypeError);
    expect(() => bamboo.createBambooHrTools({ companyDomain: "acme", fetch, apiKey: KEY, accessToken: secret })).toThrow(TypeError);
    expect(() => bamboo.createBambooHrTools({ companyDomain: "acme", fetch, apiKey: KEY, getApiKey: () => KEY })).toThrow(TypeError);
    expect(() => bamboo.createBambooHrTools({ companyDomain: "acme", fetch, getApiKey: () => KEY, getAccessToken: () => secret })).toThrow(TypeError);
    for (const bad of [`${secret} with spaces`, "", 42, `${secret}\n`]) {
      let message = "";
      try {
        bamboo.createBambooHrTools({ companyDomain: "acme", fetch, accessToken: bad as unknown as string });
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        message = (error as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain(secret);
    }
    expect(() => bamboo.createBambooHrTools({ companyDomain: "acme", fetch, getApiKey: "nope" as unknown as () => string })).toThrow(TypeError);
    expect(() => bamboo.createBambooHrTools(undefined as unknown as BambooHrToolsOptions)).toThrow(TypeError);
    expect(() => bamboo.createBambooHrTools({ fetch, apiKey: KEY } as unknown as BambooHrToolsOptions)).toThrow(TypeError);
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const { fetch } = fakeFetch();
    for (const bad of ["false", "true", 0, 1, null]) {
      expect(() => bamboo.createBambooHrTools({ companyDomain: "acme", apiKey: KEY, fetch, readOnly: bad as unknown as boolean })).toThrow(TypeError);
      expect(() => bamboo.createBambooHrTools({ companyDomain: "acme", apiKey: KEY, fetch, allowDelete: bad as unknown as boolean })).toThrow(TypeError);
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648, "100", null]) {
      expect(() => bamboo.createBambooHrTools({ companyDomain: "acme", apiKey: KEY, fetch, timeoutMs: bad as unknown as number })).toThrow(TypeError);
    }
    expect(() => bamboo.createBambooHrTools({ companyDomain: "acme", apiKey: KEY, fetch, timeoutMs: 2147483647 })).not.toThrow();
    expect(() => bamboo.createBambooHrTools({ companyDomain: "acme", apiKey: KEY, fetch, timeoutMs: 1 })).not.toThrow();
    expect(() => bamboo.createBambooHrTools({ companyDomain: "acme", apiKey: KEY, fetch, maxResults: 0 })).toThrow(TypeError);
    expect(() => bamboo.createBambooHrTools({ companyDomain: "acme", apiKey: KEY, fetch, maxResults: bamboo.BAMBOOHR_MAX_RESULTS + 1 })).toThrow(TypeError);
    expect(() => bamboo.createBambooHrTools({ companyDomain: "acme", apiKey: KEY, fetch, maxPages: 21 })).toThrow(TypeError);
    expect(bamboo.BAMBOOHR_MAX_RESULTS).toBe(200);
    expect(bamboo.BAMBOOHR_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(map.get(name)!.annotations?.destructive).not.toBe(true);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(["high", "critical"]).toContain(annotations.risk);
      expect(annotations.approval?.mode).not.toBe("never");
    }
    expect(map.get("bamboohr_cancel_time_off_request")!.annotations?.risk).toBe("critical");
    expect(map.get("bamboohr_create_time_off_request")!.annotations?.risk).toBe("high");
    expect(map.get("bamboohr_update_employee")!.annotations?.risk).toBe("high");
    for (const tool of map.values()) expect(tool.annotations?.auth?.length).toBe(1);
  });

  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [employee("1001")] } }));
    await run(tools({ fetch }), "bamboohr_list_employees");
    const basic = Buffer.from(`${KEY}:x`).toString("base64");
    expect(requests[0]!.url.origin).toBe(ORIGIN);
    expect(requests[0]!.url.pathname).toBe("/api/v1/employees");
    expect(requests[0]!.headers.Authorization).toBe(`Basic ${basic}`);
    expect(requests[0]!.headers.Accept).toBe("application/json");
    expect(requests[0]!.redirect).toBe("manual");
    expect(requests[0]!.rawUrl).not.toContain(KEY);
    expect(requests[0]!.rawUrl).not.toContain(basic);

    const bearer = fakeFetch(() => ({ json: { timeOffTypes: [], defaultHours: [] } }));
    await run(tools({ fetch: bearer.fetch, apiKey: undefined, accessToken: "fixture-oauth-token" }), "bamboohr_list_time_off_types");
    expect(bearer.requests[0]!.headers.Authorization).toBe("Bearer fixture-oauth-token");
    expect(bearer.requests[0]!.rawUrl).not.toContain("fixture-oauth-token");
    expect(bearer.requests[0]!.rawUrl.startsWith(`${ORIGIN}/api/v1/meta/time_off/types`)).toBe(true);
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const pageOf = (n: number, request: Recorded) => ({
      json: {
        data: [employee(String(1000 + n * 2)), employee(String(1001 + n * 2))],
        meta: { total: 40 },
        _links: { next: { href: `/api/v1/employees?page%5Bafter%5D=Q1${n + 1}&page%5Blimit%5D=${request.url.searchParams.get("page[limit]")}` } }
      }
    });
    let n = 0;
    const first = fakeFetch((request) => pageOf(n++, request));
    const capped = await run(tools({ fetch: first.fetch, maxPages: 2 }), "bamboohr_list_employees", { limit: 50 });
    expect(first.requests).toHaveLength(2);
    expect(first.requests[0]!.url.searchParams.get("page[after]")).toBeNull();
    expect(first.requests[1]!.url.searchParams.get("page[after]")).toBe("Q11");
    expect(capped).toMatchObject({ truncated: true, total: 40, nextCursor: "Q12" });
    expect((capped as { employees: unknown[] }).employees).toHaveLength(4);

    n = 0;
    const second = fakeFetch((request) => pageOf(n++, request));
    const limited = await run(tools({ fetch: second.fetch, maxResults: 3 }), "bamboohr_list_employees", { limit: 100 });
    expect(second.requests).toHaveLength(2);
    expect(second.requests[1]!.url.searchParams.get("page[limit]")).toBe("1");
    expect((limited as { employees: unknown[] }).employees).toHaveLength(3);
    expect(limited).toMatchObject({ truncated: true, nextCursor: "Q11" });

    const done = fakeFetch(() => ({ json: { data: [employee("1001")], meta: { total: 1 } } }));
    expect(await run(tools({ fetch: done.fetch }), "bamboohr_list_employees")).toMatchObject({ truncated: false, total: 1 });
    expect(done.requests).toHaveLength(1);
  });

  it("a list that reaches its limit part-way returns whole pages and a cursor to the rest", async () => {
    const directory = (extra: Record<string, unknown> = {}) => fakeFetch((request) => {
      const after = request.url.searchParams.get("page[after]");
      const offset = after === null ? 0 : Number(after.slice(1));
      const size = Number(request.url.searchParams.get("page[limit]"));
      const end = Math.min(offset + size, 300);
      return { json: {
        data: Array.from({ length: end - offset }, (_, i) => employee(String(1000 + offset + i), extra)),
        meta: { total: 300 },
        ...(end < 300 ? { _links: { next: { href: `/api/v1/employees?page%5Bafter%5D=C${end}&page%5Blimit%5D=${size}` } } } : {})
      } };
    });
    const people = directory();
    const map = tools({ fetch: people.fetch, maxResults: 200 });
    const first = (await run(map, "bamboohr_list_employees", { limit: 150 })) as { employees: Array<{ employeeId: string }> };
    expect(people.requests.map((request) => request.url.searchParams.get("page[limit]"))).toEqual(["100", "50"]);
    expect(people.requests[1]!.url.searchParams.get("page[after]")).toBe("C100");
    expect(first.employees).toHaveLength(150);
    expect(first.employees[149]!.employeeId).toBe("1149");
    expect(first).toMatchObject({ truncated: true, nextCursor: "C150" });
    const rest = (await run(map, "bamboohr_list_employees", { limit: 150, cursor: "C150" })) as { employees: Array<{ employeeId: string }> };
    expect(rest.employees).toHaveLength(150);
    expect(rest.employees[0]!.employeeId).toBe("1150");
    expect(rest).toMatchObject({ truncated: false });

    // About 2150 bytes a record: the 250000-byte cap cuts the second page, whose own cursor comes back.
    const wide = directory({ firstName: "f".repeat(500), lastName: "l".repeat(500), preferredName: "p".repeat(500), jobTitleName: "j".repeat(500) });
    const capped = (await run(tools({ fetch: wide.fetch, maxResults: 200 }), "bamboohr_list_employees", { limit: 200 })) as { employees: unknown[] };
    expect(wide.requests).toHaveLength(2);
    expect(capped.employees.length).toBeGreaterThan(100);
    expect(capped.employees.length).toBeLessThan(200);
    expect(capped).toMatchObject({ truncated: true, nextCursor: "C100" });

    const leave = fakeFetch((request) => {
      const page = Number(request.url.searchParams.get("page") ?? "1");
      const size = Number(request.url.searchParams.get("pageSize"));
      const start = (page - 1) * size;
      const end = Math.min(start + size, 300);
      return { json: {
        data: Array.from({ length: end - start }, (_, i) => timeOff(String(1 + start + i))),
        ...(end < 300 ? { _links: { next: { href: `/api/v1/time-off/requests?pageSize=${size}&page=${page + 1}` } } } : {})
      } };
    });
    const offMap = tools({ fetch: leave.fetch, maxResults: 100 });
    const one = (await run(offMap, "bamboohr_list_time_off_requests", { limit: 75 })) as { requests: Array<{ id: string }> };
    expect(leave.requests).toHaveLength(1);
    expect(leave.requests[0]!.url.searchParams.get("pageSize")).toBe("50");
    expect(one.requests).toHaveLength(50);
    expect(one).toMatchObject({ truncated: true, nextCursor: "2" });
    const two = (await run(offMap, "bamboohr_list_time_off_requests", { limit: 75, cursor: "2" })) as { requests: Array<{ id: string }> };
    expect(leave.requests[1]!.url.searchParams.get("page")).toBe("2");
    expect(two.requests[0]!.id).toBe("51");
    expect(two).toMatchObject({ truncated: true, nextCursor: "3" });
  });

  it("a list call without a limit asks for 25 records even when maxResults is higher", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [] } }));
    const map = tools({ fetch, maxResults: 200 });
    await run(map, "bamboohr_list_employees");
    await run(map, "bamboohr_list_time_off_requests");
    expect(requests[0]!.url.searchParams.get("page[limit]")).toBe("25");
    expect(requests[1]!.url.searchParams.get("pageSize")).toBe("25");
    expect(JSON.stringify(map.get("bamboohr_list_employees")!.inputSchema)).toContain("Default 25.");
    await run(tools({ fetch, maxResults: 10 }), "bamboohr_list_employees");
    expect(requests[2]!.url.searchParams.get("page[limit]")).toBe("10");
  });

  it("list_whos_out refuses one date bound without the other, before any request", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    const map = tools({ fetch });
    await expect(run(map, "bamboohr_list_whos_out", { start: "1990-01-01" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_list_whos_out", { end: "2090-01-01" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
    await run(map, "bamboohr_list_whos_out");
    await run(map, "bamboohr_list_whos_out", { start: "2026-12-01", end: "2026-12-31" });
    expect(requests).toHaveLength(2);
  });

  it("refuses a next page link on another origin", async () => {
    const links = [
      "https://evil.example/api/v1/employees?page%5Bafter%5D=QUJD",
      "https://acme.bamboohr.com.evil.example/api/v1/employees?page%5Bafter%5D=QUJD",
      "http://acme.bamboohr.com/api/v1/employees?page%5Bafter%5D=QUJD",
      "https://acme.bamboohr.com:8443/api/v1/employees?page%5Bafter%5D=QUJD",
      "https://user:pw@acme.bamboohr.com/api/v1/employees?page%5Bafter%5D=QUJD",
      "https://other.bamboohr.com/api/v1/employees?page%5Bafter%5D=QUJD",
      "https://acme.bamboohr.com/api/v1/time-off/requests?page=2",
      "//evil.example/api/v1/employees?page%5Bafter%5D=QUJD"
    ];
    for (const href of links) {
      const { fetch, requests } = fakeFetch(() => ({ json: { data: [employee("1001")], _links: { next: { href } } } }));
      const result = await run(tools({ fetch }), "bamboohr_list_employees", { limit: 100 });
      expect(requests, href).toHaveLength(1);
      expect(result, href).toMatchObject({ truncated: true });
      expect(result, href).not.toHaveProperty("nextCursor");
    }
    const relative = fakeFetch((request) => request.url.searchParams.has("page[after]")
      ? { json: { data: [employee("1002")] } }
      : { json: { data: [employee("1001")], _links: { next: { href: "/api/v1/employees?page%5Bafter%5D=QUJD" } } } });
    const ok = await run(tools({ fetch: relative.fetch }), "bamboohr_list_employees", { limit: 100 });
    expect(relative.requests).toHaveLength(2);
    expect(relative.requests[1]!.url.origin).toBe(ORIGIN);
    expect(ok).toMatchObject({ truncated: false });
  });

  it("read tools project compact JSON", async () => {
    const list = fakeFetch(() => ({ json: { data: [employee("1001")], meta: { total: 9 } } }));
    const employees = await run(tools({ fetch: list.fetch }), "bamboohr_list_employees");
    expect(employees).toEqual({
      employees: [{ employeeId: "1001", firstName: "Ava", lastName: "Stone", preferredName: null, jobTitleName: "Engineer", status: "active", restrictedFields: ["payRate"] }],
      total: 9,
      truncated: false
    });
    expect(JSON.stringify(employees)).not.toContain("photo");

    const one = fakeFetch(() => ({ json: { id: "1001", displayName: "Ava Stone", jobTitle: "Engineer", department: "R&D", location: null, workEmail: "ava@example.com", supervisor: "Lee, Kim", status: "Active", ssn: "000-00-0000", payRate: "99" } }));
    const got = await run(tools({ fetch: one.fetch }), "bamboohr_get_employee", { employeeId: "1001" });
    expect(got).toEqual({ id: "1001", displayName: "Ava Stone", jobTitle: "Engineer", department: "R&D", location: null, workEmail: "ava@example.com", supervisor: "Lee, Kim", status: "Active" });
    expect(one.requests[0]!.url.pathname).toBe("/api/v1/employees/1001");
    expect(one.requests[0]!.url.searchParams.get("fields")).toBe("displayName,jobTitle,department,location,workEmail,supervisor,status");
    await run(tools({ fetch: one.fetch }), "bamboohr_get_employee", { employeeId: 1001, fields: ["hireDate", "firstName"] });
    expect(one.requests[1]!.url.searchParams.get("fields")).toBe("hireDate,firstName");
    expect(one.requests[1]!.url.pathname).toBe("/api/v1/employees/1001");

    const off = fakeFetch(() => ({ json: { data: [timeOff("77", { employeeNote: "x".repeat(900) })], _links: {} } }));
    const requests = (await run(tools({ fetch: off.fetch }), "bamboohr_list_time_off_requests")) as { requests: JsonObject[]; truncated: boolean };
    expect(requests.truncated).toBe(false);
    expect(Object.keys(requests.requests[0]!).sort()).toEqual(
      ["amount", "categoryId", "employeeId", "employeeNote", "endDate", "id", "managerNote", "requestedAt", "startDate", "status", "statusUpdatedAt", "unit"].sort()
    );
    expect((requests.requests[0]!.employeeNote as string).length).toBeLessThanOrEqual(500);

    const types = fakeFetch(() => ({ json: { timeOffTypes: [{ id: "3", name: "Vacation", units: "days", color: "#fff", icon: "x", source: "x" }], defaultHours: [{ name: "Monday", amount: "8" }] } }));
    expect(await run(tools({ fetch: types.fetch }), "bamboohr_list_time_off_types", { requestableOnly: true })).toMatchObject({
      timeOffTypes: [{ id: "3", name: "Vacation", units: "days" }], defaultHours: [{ name: "Monday", amount: "8" }]
    });
    expect(types.requests[0]!.url.searchParams.get("mode")).toBe("request");

    const out = fakeFetch(() => ({ json: [
      { type: "timeOff", id: 5, employeeId: 1001, name: "Ava Stone", start: "2026-12-01", end: "2026-12-02", note: "private" },
      { type: "holiday", id: 6, name: "Founders Day", start: "2026-12-05", end: "2026-12-05" }
    ] }));
    const whos = await run(tools({ fetch: out.fetch }), "bamboohr_list_whos_out", { start: "2026-12-01", end: "2026-12-14" });
    expect(whos).toEqual({
      entries: [
        { type: "timeOff", id: "5", employeeId: "1001", name: "Ava Stone", start: "2026-12-01", end: "2026-12-02" },
        { type: "holiday", id: "6", name: "Founders Day", start: "2026-12-05", end: "2026-12-05" }
      ],
      truncated: false
    });
    expect(out.requests[0]!.url.pathname).toBe("/api/v1/time_off/whos_out");
    expect(out.requests[0]!.url.searchParams.get("start")).toBe("2026-12-01");
  });

  it("write tools send the right method, path and JSON body", async () => {
    const created = fakeFetch(() => ({ status: 201, json: timeOff("88", { status: "requested", internalAudit: 1 }) }));
    const map = tools({ fetch: created.fetch });
    const result = await run(map, "bamboohr_create_time_off_request", { employeeId: "1001", categoryId: 3, startDate: "2026-12-01", endDate: "2026-12-02", amount: 2, employeeNote: "Trip" });
    expect(created.requests[0]).toMatchObject({ method: "POST" });
    expect(created.requests[0]!.url.pathname).toBe("/api/v1/time-off/requests");
    expect(created.requests[0]!.body).toEqual({ employeeId: 1001, categoryId: 3, startDate: "2026-12-01", endDate: "2026-12-02", amount: 2, employeeNote: "Trip" });
    expect(result).toMatchObject({ id: "88", employeeId: "1001", status: "requested" });
    expect(result).not.toHaveProperty("internalAudit");

    const updated = fakeFetch(() => ({ json: {}, text: "" }));
    const update = await run(tools({ fetch: updated.fetch }), "bamboohr_update_employee", { employeeId: 1001, fields: { jobTitle: "Lead", workPhone: "555-0100" } });
    expect(updated.requests[0]).toMatchObject({ method: "POST" });
    expect(updated.requests[0]!.url.pathname).toBe("/api/v1/employees/1001");
    expect(updated.requests[0]!.body).toEqual({ jobTitle: "Lead", workPhone: "555-0100" });
    expect(update).toEqual({ employeeId: "1001", submitted: ["jobTitle", "workPhone"] });

    const cancelled = fakeFetch(() => ({ json: timeOff("88", { status: "canceled" }) }));
    const cancel = await run(tools({ fetch: cancelled.fetch }), "bamboohr_cancel_time_off_request", { requestId: "88" });
    expect(cancelled.requests[0]).toMatchObject({ method: "POST", body: undefined });
    expect(cancelled.requests[0]!.url.pathname).toBe("/api/v1/time-off/requests/88/cancellations");
    expect(cancel).toMatchObject({ id: "88", status: "canceled", startDate: "2026-12-01" });
    expect(cancel).not.toHaveProperty("internalAudit");
  });

  it("refuses an id or name that could change the request path, without calling BambooHR", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const badIds: unknown[] = ["../1", "1/2", "1?x=1", "1#a", "%31", "01", "0", 0, -1, 1.5, "", " 1", "1 ", "12345678901", "2147483648", 2147483648, "1e3", "٣", null, {}, []];
    for (const bad of badIds) {
      await expect(run(map, "bamboohr_get_employee", { employeeId: bad as never }), String(bad)).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "bamboohr_cancel_time_off_request", { requestId: bad as never }), String(bad)).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "bamboohr_update_employee", { employeeId: bad as never, fields: { jobTitle: "x" } }), String(bad)).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "bamboohr_create_time_off_request", { employeeId: bad as never, categoryId: 3, startDate: "2026-12-01", endDate: "2026-12-01", amount: 1 }), String(bad)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "bamboohr_create_time_off_request", { employeeId: 1, categoryId: "../3", startDate: "2026-12-01", endDate: "2026-12-01", amount: 1 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_list_employees", { employeeIds: ["1", "../2"] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_list_employees", { employeeIds: Array.from({ length: 51 }, (_, i) => String(i + 1)) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_get_employee", { employeeId: "1", fields: ["ssn"] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_get_employee", { employeeId: "1", fields: ["payRate", "firstName"] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_get_employee", { employeeId: "1", fields: ["4001"] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_get_employee", { employeeId: "1", fields: [] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_get_employee", { employeeId: "1", fields: "firstName,ssn" as never })).rejects.toMatchObject({ code: "invalid_input" });
    for (const bad of ["a&b", "a=b", "a[b", "a]b", "a,b", "50%", "a#b", "a?b", "a;b", "a\\b", "a\u0001b", "", "x".repeat(101)]) {
      await expect(run(map, "bamboohr_list_employees", { firstName: bad }), JSON.stringify(bad)).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "bamboohr_list_employees", { lastName: bad }), JSON.stringify(bad)).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "bamboohr_list_employees", { jobTitleName: bad }), JSON.stringify(bad)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "bamboohr_list_employees", { status: "all" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_list_employees", { sort: "salary" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_list_employees", { sort: "--lastName" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_list_employees", { limit: 0 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_list_employees", { limit: 1.5 })).rejects.toMatchObject({ code: "invalid_input" });
    for (const bad of ["2026-13-01", "2026-02-30", "2026-1-01", "20261201", "2026/12/01", "2026-12-01T00:00", " 2026-12-01", "2026-12-0a"]) {
      await expect(run(map, "bamboohr_list_whos_out", { start: bad }), bad).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "bamboohr_list_whos_out", { start: "2026-12-10", end: "2026-12-09" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_list_whos_out", { start: "2026-12-01", end: "2027-01-05" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_create_time_off_request", { employeeId: 1, categoryId: 3, startDate: "2026-12-02", endDate: "2026-12-01", amount: 1 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_create_time_off_request", { employeeId: 1, categoryId: 3, startDate: "2026-01-01", endDate: "2027-01-03", amount: 1 })).rejects.toMatchObject({ code: "invalid_input" });
    for (const amount of [0, -1, 1000.5, 1001, 1.234, Number.NaN, Number.POSITIVE_INFINITY, "2", null]) {
      await expect(run(map, "bamboohr_create_time_off_request", { employeeId: 1, categoryId: 3, startDate: "2026-12-01", endDate: "2026-12-01", amount: amount as never }), String(amount)).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const note of ["a\u0000b", "a\rb", "x".repeat(1025), 5]) {
      await expect(run(map, "bamboohr_create_time_off_request", { employeeId: 1, categoryId: 3, startDate: "2026-12-01", endDate: "2026-12-01", amount: 1, employeeNote: note as never })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const leak = "Employee Ava Stone SSN 000-00-0000 secret-detail";
    const employeesError = fakeFetch(() => ({ status: 400, json: { error: { code: "BadPage", message: leak } }, headers: { "X-BambooHR-Error-Message": leak } }));
    const failure = await run(tools({ fetch: employeesError.fetch }), "bamboohr_list_employees", { firstName: "Ava" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(bamboo.BambooHrToolError);
    expect(failure).toMatchObject({ code: "http_error", status: 400, vendorCode: "BadPage" });
    for (const text of [(failure as Error).message, JSON.stringify(failure)]) {
      expect(text).toContain("400");
      expect(text).toContain("BadPage");
      expect(text).not.toContain("Ava");
      expect(text).not.toContain("secret-detail");
      expect(text).not.toContain(KEY);
      expect(text).not.toContain("filter");
    }

    const problem = fakeFetch(() => ({
      status: 422,
      text: JSON.stringify({ type: "about:blank", title: leak, status: 422, detail: leak, instance: "/x", code: "invalid_dates", fields: [{ name: "startDate", message: leak }] }),
      headers: { "Content-Type": "application/problem+json" }
    }));
    const unprocessable = await run(tools({ fetch: problem.fetch }), "bamboohr_create_time_off_request", { employeeId: 1, categoryId: 3, startDate: "2026-12-01", endDate: "2026-12-01", amount: 1, employeeNote: "private note" }).catch((error: unknown) => error);
    expect(unprocessable).toMatchObject({ code: "http_error", status: 422, vendorCode: "invalid_dates" });
    expect((unprocessable as Error).message).not.toContain("secret-detail");
    expect((unprocessable as Error).message).not.toContain("private note");

    const unknownCode = fakeFetch(() => ({ status: 409, json: { code: "has spaces and secret-detail" } }));
    const odd = await run(tools({ fetch: unknownCode.fetch }), "bamboohr_cancel_time_off_request", { requestId: 9 }).catch((error: unknown) => error);
    expect(odd).toMatchObject({ code: "http_error", status: 409 });
    expect((odd as Error).message).not.toContain("secret-detail");
    expect((odd as { vendorCode?: string }).vendorCode).toBeUndefined();

    const statusOnly = fakeFetch(() => ({ status: 403, json: { code: "ignored_code", message: leak } }));
    const forbidden = await run(tools({ fetch: statusOnly.fetch }), "bamboohr_get_employee", { employeeId: 1 }).catch((error: unknown) => error);
    expect(forbidden).toMatchObject({ code: "forbidden", status: 403 });
    expect((forbidden as { vendorCode?: string }).vendorCode).toBeUndefined();
    expect((forbidden as Error).message).not.toContain("secret-detail");

    const codes: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of codes) {
      const { fetch } = fakeFetch(() => ({ status, text: leak, headers: { Location: "https://evil.example/" } }));
      await expect(run(tools({ fetch }), "bamboohr_list_whos_out"), String(status)).rejects.toMatchObject({ code, status });
    }
    const limited = fakeFetch(() => ({ status: 429, headers: { "Retry-After": "30" } }));
    expect(await run(tools({ fetch: limited.fetch }), "bamboohr_list_whos_out").catch((error: unknown) => error)).toMatchObject({ code: "rate_limited", status: 429, retryAfterSeconds: 30 });
    const badRetry = fakeFetch(() => ({ status: 429, headers: { "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT" } }));
    expect((await run(tools({ fetch: badRetry.fetch }), "bamboohr_list_whos_out").catch((error: unknown) => error) as { retryAfterSeconds?: number }).retryAfterSeconds).toBeUndefined();

    const html = fakeFetch(() => ({ text: "<html>secret-detail</html>" }));
    const invalidResponse = await run(tools({ fetch: html.fetch }), "bamboohr_get_employee", { employeeId: 1 }).catch((error: unknown) => error);
    expect(invalidResponse).toMatchObject({ code: "invalid_response" });
    expect((invalidResponse as Error).message).not.toContain("secret-detail");

    const broken = await run(tools({ fetch: async () => { throw new Error(`socket reset for ${KEY} secret-detail`); } }), "bamboohr_get_employee", { employeeId: 1 }).catch((error: unknown) => error);
    expect(broken).toBeInstanceOf(bamboo.BambooHrToolError);
    expect(JSON.stringify([(broken as Error).message, broken])).not.toContain("secret-detail");
    expect((broken as Error).message).not.toContain(KEY);
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { timeOffTypes: [] } }));
    let n = 0;
    const getter = vi.fn(async () => `fixture-rotating-${++n}`);
    const map = tools({ fetch, apiKey: undefined, getAccessToken: getter });
    await run(map, "bamboohr_list_time_off_types");
    await run(map, "bamboohr_list_time_off_types");
    expect(getter).toHaveBeenCalledTimes(2);
    expect(requests.map((request) => request.headers.Authorization)).toEqual(["Bearer fixture-rotating-1", "Bearer fixture-rotating-2"]);

    const failing = fakeFetch();
    const rejecting = tools({ fetch: failing.fetch, apiKey: undefined, getApiKey: async () => { throw new Error("vault password hunter2 is wrong"); } });
    const failure = await run(rejecting, "bamboohr_list_time_off_types").catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "credential_unavailable" });
    expect(JSON.stringify([(failure as Error).message, failure])).not.toContain("hunter2");
    expect(failing.requests).toHaveLength(0);

    const unusable = tools({ fetch: failing.fetch, apiKey: undefined, getApiKey: () => "has a space" });
    await expect(run(unusable, "bamboohr_list_time_off_types")).rejects.toMatchObject({ code: "credential_unavailable" });
    const empty = tools({ fetch: failing.fetch, apiKey: undefined, getApiKey: () => 5 as unknown as string });
    await expect(run(empty, "bamboohr_list_time_off_types")).rejects.toMatchObject({ code: "credential_unavailable" });
    expect(failing.requests).toHaveLength(0);

    const basic = fakeFetch(() => ({ json: { timeOffTypes: [] } }));
    await run(tools({ fetch: basic.fetch, apiKey: undefined, getApiKey: () => KEY }), "bamboohr_list_time_off_types");
    expect(basic.requests[0]!.headers.Authorization).toBe(`Basic ${Buffer.from(`${KEY}:x`).toString("base64")}`);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [] } }));
    expect(() => bamboo.createBambooHrTools(Object.create({ companyDomain: "acme", apiKey: KEY, fetch }) as BambooHrToolsOptions)).toThrow(TypeError);
    expect(() => bamboo.createBambooHrTools(Object.assign(Object.create({ readOnly: "x", timeoutMs: -5 }), { companyDomain: "acme", apiKey: KEY, fetch }) as BambooHrToolsOptions)).not.toThrow();
    const inheritedReadOnly = bamboo.createBambooHrTools(Object.assign(Object.create({ readOnly: true }), { companyDomain: "acme", apiKey: KEY, fetch }) as BambooHrToolsOptions);
    expect(inheritedReadOnly.map((tool) => tool.name).sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());

    const map = tools({ fetch });
    await expect(run(map, "bamboohr_get_employee", Object.create({ employeeId: "1001" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_update_employee", Object.assign(Object.create({ fields: { jobTitle: "x" } }), { employeeId: 1 }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_update_employee", { employeeId: 1, fields: Object.create({ jobTitle: "x" }) as JsonObject })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
    await run(map, "bamboohr_list_employees", Object.create({ firstName: "Ava", status: "inactive", limit: 3 }) as JsonObject);
    expect(requests[0]!.url.search).toBe(`?page%5Blimit%5D=25`);
  });

  it("refuses a write when no approveTool handler is configured, and BambooHR is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 201, json: timeOff("88", { status: "requested" }) }));
    const model = scriptedModel({ id: "bamboohr-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "bamboohr_create_time_off_request", arguments: { employeeId: 1001, categoryId: 3, startDate: "2026-12-01", endDate: "2026-12-02", amount: 2 } }] },
      "Done."
    ] });
    const output = await runAgent({ name: "People", model: model.id, tools: bamboo.createBambooHrTools({ companyDomain: "acme", apiKey: KEY, fetch }) }, "Book two days of vacation.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "bamboohr_create_time_off_request", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(KEY);

    const cancelModel = scriptedModel({ id: "bamboohr-cancel-model", turns: [
      { toolCalls: [{ id: "call-1", name: "bamboohr_cancel_time_off_request", arguments: { requestId: 88 } }] },
      "Done."
    ] });
    const refused = vi.fn(() => ({ approved: false, reason: "no" }));
    const cancelled = await runAgent({ name: "People", model: cancelModel.id, tools: bamboo.createBambooHrTools({ companyDomain: "acme", apiKey: KEY, fetch }) }, "Cancel request 88.", {
      providers: [cancelModel], autoTracing: false, approveTool: refused
    });
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "bamboohr_cancel_time_off_request", risk: "critical" });
    expect(cancelled.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const getter = vi.fn(() => KEY);
    const map = tools({ fetch, apiKey: undefined, getApiKey: getter });
    const controller = new AbortController();
    controller.abort();
    const context = { signal: controller.signal } as ToolExecutionContext;
    await expect(run(map, "bamboohr_list_time_off_types", {}, context)).rejects.toMatchObject({ code: "aborted" });
    await expect(run(map, "bamboohr_update_employee", { employeeId: 1, fields: { jobTitle: "x" } }, context)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    expect(getter).not.toHaveBeenCalled();

    const hanging = fakeFetch();
    const slow: BambooHrFetch = (url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
      void hanging.fetch(url, init);
    });
    const live = new AbortController();
    const pending = run(tools({ fetch: slow }), "bamboohr_list_time_off_types", {}, { signal: live.signal } as ToolExecutionContext);
    live.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    await expect(run(tools({ fetch: slow, timeoutMs: 20 }), "bamboohr_list_time_off_types")).rejects.toMatchObject({ code: "timeout" });
  });

  it("refuses a companyDomain with a dot, slash, colon or at-sign and never sends a request off <label>.bamboohr.com", async () => {
    const { fetch, requests } = fakeFetch();
    const bad = [
      "acme.bamboohr.com", "acme.evil.example", "evil.example/acme", "acme/", "acme:443", "user@acme", "acme@evil.example", "evil.example#", "acme?x", "acme%2eevil",
      "-acme", "acme-", "", " acme", "acme ", "ac me", "acme\n", "a".repeat(64), "acmé", "acme_corp", "https://acme", 5, null
    ];
    for (const companyDomain of bad) {
      expect(() => bamboo.createBambooHrTools({ companyDomain: companyDomain as string, apiKey: KEY, fetch }), JSON.stringify(companyDomain)).toThrow(TypeError);
    }
    const upper = fakeFetch(() => ({ json: { timeOffTypes: [] } }));
    await run(tools({ fetch: upper.fetch, companyDomain: "Acme-HR1" }), "bamboohr_list_time_off_types");
    await run(tools({ fetch: upper.fetch, companyDomain: "a".repeat(63) }), "bamboohr_list_time_off_types");
    expect(upper.requests[0]!.url.origin).toBe("https://acme-hr1.bamboohr.com");
    expect(upper.requests[1]!.url.host).toBe(`${"a".repeat(63)}.bamboohr.com`);
    expect(upper.requests.every((request) => request.url.protocol === "https:" && request.url.pathname.startsWith("/api/v1/"))).toBe(true);
    expect(requests).toHaveLength(0);
  });

  it("list_time_off_requests builds the OData filter only from structured fields and refuses a quote or operator in any value", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [] } }));
    const map = tools({ fetch, maxResults: 100 });
    await run(map, "bamboohr_list_time_off_requests", { employeeId: "1001", status: "approved", startDateFrom: "2026-12-01", endDateTo: "2026-12-31", limit: 80 });
    const url = requests[0]!.url;
    expect(url.pathname).toBe("/api/v1/time-off/requests");
    expect(url.searchParams.get("filter")).toBe("employeeId eq 1001 and status eq 'approved' and startDate ge '2026-12-01' and endDate le '2026-12-31'");
    expect(url.searchParams.get("orderBy")).toBe("requestedAt desc");
    expect(url.searchParams.get("pageSize")).toBe("50");
    expect(requests[0]!.rawUrl).toContain("orderBy=requestedAt%20desc");

    await run(map, "bamboohr_list_time_off_requests", {});
    expect(requests[1]!.url.searchParams.has("filter")).toBe(false);
    expect(requests[1]!.url.searchParams.get("pageSize")).toBe("25");

    const count = requests.length;
    const hostile: Array<Record<string, unknown>> = [
      { status: "approved' or 1 eq 1 or status eq 'x" },
      { status: "approved'" },
      { status: "APPROVED" },
      { status: "all" },
      { employeeId: "1001 or employeeId ne 0" },
      { employeeId: "1001)" },
      { employeeId: "(1001" },
      { startDateFrom: "2026-12-01' or 'a' eq 'a" },
      { endDateTo: "2026-12-31' and status ne 'x" },
      { startDateFrom: "2026-12-31", endDateTo: "2026-12-01" },
      { startDateFrom: "2026-02-30" }
    ];
    for (const input of hostile) {
      await expect(run(map, "bamboohr_list_time_off_requests", input as JsonObject), JSON.stringify(input)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(count);
  });

  it("update_employee refuses workEmail, payRate, ssn and terminationDate before any request and reports submitted keys, not updated keys", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { employeeId: 1001, firstName: "Changed" } }));
    const map = tools({ fetch });
    for (const key of ["workEmail", "payRate", "ssn", "terminationDate", "firstName", "lastName", "hireDate", "employmentHistoryStatus", "employmentType", "compensation", "dateOfBirth", "photo", "4001", "customField", "__proto__", "constructor"]) {
      await expect(run(map, "bamboohr_update_employee", { employeeId: 1001, fields: JSON.parse(`{"jobTitle":"Lead","${key}":"x"}`) as JsonObject }), key).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "bamboohr_update_employee", { employeeId: 1001, fields: {} })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_update_employee", { employeeId: 1001, fields: ["jobTitle"] as never })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_update_employee", { employeeId: 1001, fields: { jobTitle: "" } })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_update_employee", { employeeId: 1001, fields: { jobTitle: "x".repeat(256) } })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_update_employee", { employeeId: 1001, fields: { jobTitle: "a\nb" } })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bamboohr_update_employee", { employeeId: 1001, fields: { jobTitle: 5 as never } })).rejects.toMatchObject({ code: "invalid_input" });
    const nine = { preferredName: "a", jobTitle: "a", department: "a", division: "a", location: "a", workPhone: "a", workPhoneExtension: "a", mobilePhone: "a", extra: "a" };
    await expect(run(map, "bamboohr_update_employee", { employeeId: 1001, fields: nine })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);

    const result = await run(map, "bamboohr_update_employee", { employeeId: "1001", fields: { preferredName: "Av", mobilePhone: "555-0101" } });
    expect(result).toEqual({ employeeId: "1001", submitted: ["preferredName", "mobilePhone"] });
    expect(JSON.stringify(result)).not.toContain("Changed");
    expect(requests).toHaveLength(1);
  });

  it("list_time_off_requests sends a cursor only as page=<digits> and refuses a base64 cursor, while list_employees sends its cursor only as page[after]", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [] } }));
    const map = tools({ fetch });
    await run(map, "bamboohr_list_time_off_requests", { cursor: "2" });
    await run(map, "bamboohr_list_time_off_requests", { cursor: "123456" });
    expect(requests[0]!.url.searchParams.get("page")).toBe("2");
    expect(requests[0]!.url.searchParams.has("page[after]")).toBe(false);
    expect(requests[1]!.url.searchParams.get("page")).toBe("123456");
    await run(map, "bamboohr_list_employees", { cursor: "QUJDLV8=" });
    expect(requests[2]!.url.searchParams.get("page[after]")).toBe("QUJDLV8=");
    expect(requests[2]!.url.searchParams.has("page")).toBe(false);
    expect(requests[2]!.url.searchParams.get("page[limit]")).toBe("25");

    const count = requests.length;
    for (const cursor of ["QUJD", "abc", "1", "02", "0", "1234567", "-2", "2.5", "2 ", " 2", "2&x=1", "٢", ""]) {
      await expect(run(map, "bamboohr_list_time_off_requests", { cursor }), cursor).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "bamboohr_list_time_off_requests", { cursor: 2 as never })).rejects.toMatchObject({ code: "invalid_input" });
    for (const cursor of ["", "ab cd", "ab&page[after]=x", "a".repeat(513), "ab#", "ab?", "ab.", "ab\n"]) {
      await expect(run(map, "bamboohr_list_employees", { cursor }), cursor).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(count);

    const chained = fakeFetch((request) => request.url.searchParams.get("page") === null
      ? { json: { data: [timeOff("1")], _links: { next: { href: "/api/v1/time-off/requests?pageSize=1&page=2" } } } }
      : { json: { data: [timeOff("2")], _links: { next: { href: "/api/v1/time-off/requests?pageSize=1&page=3" } } } });
    const result = await run(tools({ fetch: chained.fetch, maxPages: 2 }), "bamboohr_list_time_off_requests", { limit: 100 });
    expect(chained.requests).toHaveLength(2);
    expect(result).toMatchObject({ truncated: true, nextCursor: "3" });
  });

  it("create_time_off_request and update_employee send Content-Type: application/json and Accept: application/json", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "GET" ? { json: { timeOffTypes: [] } } : { status: 201, json: timeOff("88") });
    const map = tools({ fetch });
    await run(map, "bamboohr_create_time_off_request", { employeeId: 1001, categoryId: 3, startDate: "2026-12-01", endDate: "2026-12-01", amount: 1 });
    await run(map, "bamboohr_update_employee", { employeeId: 1001, fields: { location: "Remote" } });
    await run(map, "bamboohr_list_time_off_types");
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(requests[0]!.headers.Accept).toBe("application/json");
    expect(requests[1]!.headers["Content-Type"]).toBe("application/json");
    expect(requests[1]!.headers.Accept).toBe("application/json");
    expect(requests[2]!.headers.Accept).toBe("application/json");
    expect(requests[2]!.headers["Content-Type"]).toBeUndefined();
    for (const request of requests) expect(request.redirect).toBe("manual");
  });
});
