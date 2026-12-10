import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as SendGridModule from "./sendgrid.js";
import type { SendGridFetch, SendGridToolName, SendGridToolsOptions } from "./sendgrid.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let sendgrid: typeof SendGridModule;
beforeEach(async () => {
  sendgrid ??= await import("./sendgrid.js");
});

const KEY = "fixture-sendgrid-token";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly redirect: string | undefined;
  readonly signal: AbortSignal;
}

type Reply = { status?: number; json?: unknown; text?: string };

function fakeFetch(reply: (request: Recorded) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: SendGridFetch = async (url, init) => {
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

function tools(options: Partial<SendGridToolsOptions> & { fetch: SendGridFetch }): Map<string, ToolDefinition> {
  return new Map(sendgrid.createSendGridTools({ apiKey: KEY, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: SendGridToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: SendGridToolName[] = ["sendgrid_list_templates", "sendgrid_get_stats", "sendgrid_list_suppressions"];
const WRITE_TOOLS: SendGridToolName[] = ["sendgrid_send_email"];
const DELETE_TOOLS: SendGridToolName[] = ["sendgrid_delete_suppression"];

function template(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: `Template ${id}`,
    generation: "dynamic",
    updated_at: "2026-01-01 00:00:00",
    versions: [
      { id: `${id}-old`, active: 0, name: "old", html_content: "<p>secret old body</p>", subject: "old" },
      { id: `${id}-live`, active: 1, name: "live", html_content: "<p>secret body</p>", subject: "live", thumbnail_url: "//x/y.png" }
    ],
    ...extra
  };
}

const EMAIL = { to: ["ada@example.com"], from: "digest@example.com", subject: "Hello", text: "Hi Ada" };

describe("createSendGridTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => sendgrid.createSendGridTools({})).toThrow(TypeError);
    expect(() => sendgrid.createSendGridTools({ apiKey: KEY, getApiKey: () => KEY })).toThrow(/exactly one/);
    expect(() => sendgrid.createSendGridTools({ apiKey: "" })).toThrow(TypeError);
    for (const apiKey of [`${KEY} x`, `${KEY}\u0000`, `${KEY}é`]) {
      try {
        sendgrid.createSendGridTools({ apiKey });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(apiKey);
      }
    }
    try {
      sendgrid.createSendGridTools({ apiKey: KEY, maxResults: 0 });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(KEY);
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const { fetch } = fakeFetch();
    for (const bad of ["false", 0, 1, null, "true"]) {
      expect(() => sendgrid.createSendGridTools({ apiKey: KEY, fetch, readOnly: bad as unknown as boolean })).toThrow(TypeError);
      expect(() => sendgrid.createSendGridTools({ apiKey: KEY, fetch, allowDelete: bad as unknown as boolean })).toThrow(TypeError);
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity, 2147483648, "5", null]) {
      expect(() => sendgrid.createSendGridTools({ apiKey: KEY, fetch, timeoutMs: bad as unknown as number })).toThrow(TypeError);
    }
    expect(() => sendgrid.createSendGridTools({ apiKey: KEY, fetch, timeoutMs: 2147483647 })).not.toThrow();
    expect(() => sendgrid.createSendGridTools({ apiKey: KEY, fetch, timeoutMs: 1 })).not.toThrow();
    expect(() => sendgrid.createSendGridTools({ apiKey: KEY, fetch, maxResults: sendgrid.SENDGRID_MAX_RESULTS + 1 })).toThrow(TypeError);
    expect(() => sendgrid.createSendGridTools({ apiKey: KEY, fetch, maxPages: 0 })).toThrow(TypeError);
    for (const bad of ["us", "EU", "global", "", null, 1]) {
      expect(() => sendgrid.createSendGridTools({ apiKey: KEY, fetch, region: bad as unknown as "eu" })).toThrow(TypeError);
    }
    expect(() => sendgrid.createSendGridTools({ apiKey: KEY, fetch, region: "eu" })).not.toThrow();
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(map.get(name)!.annotations?.destructive).toBeUndefined();
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(["high", "critical"]).toContain(annotations.risk);
      expect(annotations.approval?.mode).not.toBe("never");
      expect(annotations.readOnly).toBeUndefined();
    }
    expect(map.get("sendgrid_send_email")!.annotations?.risk).toBe("critical");
    expect(map.get("sendgrid_delete_suppression")!.annotations?.risk).toBe("critical");
  });

  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { result: [] } }));
    await run(tools({ fetch }), "sendgrid_list_templates");
    expect(sendgrid.SENDGRID_API_BASE).toBe("https://api.sendgrid.com/v3");
    expect(requests[0]!.url.origin).toBe("https://api.sendgrid.com");
    expect(requests[0]!.url.pathname).toBe("/v3/templates");
    expect(requests[0]!.url.searchParams.get("generations")).toBe("dynamic");
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(requests[0]!.redirect).toBe("manual");
    expect(requests[0]!.url.href).not.toContain(KEY);

    const eu = fakeFetch(() => ({ json: { result: [] } }));
    await run(tools({ fetch: eu.fetch, region: "eu" }), "sendgrid_list_templates");
    expect(eu.requests[0]!.url.origin).toBe("https://api.eu.sendgrid.com");
    expect(eu.requests[0]!.url.pathname).toBe("/v3/templates");
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    let n = 0;
    const page = (count: number, next?: string) => ({
      result: Array.from({ length: count }, () => template(`d-${++n}`)),
      _metadata: next === undefined ? {} : { next }
    });
    const cursor = (token: string) => `https://api.sendgrid.com/v3/templates?generations=dynamic&page_size=100&page_token=${token}`;
    const first = fakeFetch((request) => ({ json: request.url.searchParams.get("page_token") === null ? page(100, cursor("p2")) : page(100, cursor("p3")) }));
    const result = await run(tools({ fetch: first.fetch, maxResults: 150 }), "sendgrid_list_templates", { limit: 150 }) as { templates: JsonObject[]; truncated: boolean };
    expect(first.requests).toHaveLength(2);
    expect(first.requests[1]!.url.searchParams.get("page_token")).toBe("p2");
    expect(first.requests[1]!.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(result.templates).toHaveLength(150);
    expect(result.truncated).toBe(true);

    n = 0;
    const capped = fakeFetch(() => ({ json: page(100, cursor("more")) }));
    const byPages = await run(tools({ fetch: capped.fetch, maxResults: 200, maxPages: 1 }), "sendgrid_list_templates", { limit: 200 }) as { templates: JsonObject[]; truncated: boolean };
    expect(capped.requests).toHaveLength(1);
    expect(byPages.templates).toHaveLength(100);
    expect(byPages.truncated).toBe(true);

    n = 0;
    const whole = fakeFetch(() => ({ json: page(3) }));
    const done = await run(tools({ fetch: whole.fetch }), "sendgrid_list_templates") as { templates: JsonObject[]; truncated: boolean };
    expect(whole.requests).toHaveLength(1);
    expect(done.templates).toHaveLength(3);
    expect(done.truncated).toBe(false);

    const offsets = fakeFetch((request) => {
      const offset = Number(request.url.searchParams.get("offset") ?? "0");
      const limit = Number(request.url.searchParams.get("limit"));
      return { json: Array.from({ length: limit }, (_, i) => ({ created: 1700000000, email: `u${offset + i}@example.com`, reason: "r" })) };
    });
    const sup = await run(tools({ fetch: offsets.fetch, maxResults: 120 }), "sendgrid_list_suppressions", { kind: "bounces", limit: 120 }) as { suppressions: JsonObject[]; truncated: boolean };
    expect(sup.suppressions).toHaveLength(120);
    expect(offsets.requests.map((r) => r.url.searchParams.get("offset"))).toEqual(["0", "100"]);
    expect(sup.truncated).toBe(true);
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch((request) => request.url.origin === "https://api.sendgrid.com"
      ? { json: { result: Array.from({ length: 100 }, (_, i) => template(`d-${i}`)), _metadata: { next: "https://attacker.example/v3/templates?page_token=x" } } }
      : { json: { result: [] } });
    const error = await run(tools({ fetch }), "sendgrid_list_templates", { limit: 150 }).catch((e: unknown) => e) as SendGridModule.SendGridToolError;
    expect(error).toBeInstanceOf(sendgrid.SendGridToolError);
    expect(error.code).toBe("invalid_response");
    expect(requests).toHaveLength(1);
    expect(requests.every((r) => r.url.origin === "https://api.sendgrid.com")).toBe(true);
    const eu = fakeFetch(() => ({ json: { result: Array.from({ length: 100 }, (_, i) => template(`d-${i}`)), _metadata: { next: "https://api.sendgrid.com/v3/templates?page_token=x" } } }));
    await expect(run(tools({ fetch: eu.fetch, region: "eu" }), "sendgrid_list_templates", { limit: 150 })).rejects.toMatchObject({ code: "invalid_response" });
    expect(eu.requests).toHaveLength(1);
  });

  it("read tools project compact JSON", async () => {
    const templates = fakeFetch(() => ({ json: { result: [template("d-1")], _metadata: { count: 1 } } }));
    const list = await run(tools({ fetch: templates.fetch }), "sendgrid_list_templates") as { templates: JsonObject[] };
    expect(list.templates).toEqual([{ id: "d-1", name: "Template d-1", updatedAt: "2026-01-01 00:00:00", activeVersionId: "d-1-live" }]);
    expect(JSON.stringify(list)).not.toContain("secret");
    expect(templates.requests[0]!.url.searchParams.get("page_size")).toBe("25");

    const stats = fakeFetch(() => ({ json: [{ date: "2026-01-01", stats: [{ type: "global", name: "x", metrics: { requests: 10, delivered: 9, opens: 4, clicks: 1, bounces: 1, spam_reports: 0, label: "nope" } }] }] }));
    const got = await run(tools({ fetch: stats.fetch }), "sendgrid_get_stats", { startDate: "2026-01-01", endDate: "2026-01-02" }) as { stats: JsonObject[] };
    expect(got.stats).toEqual([{ date: "2026-01-01", metrics: { requests: 10, delivered: 9, opens: 4, clicks: 1, bounces: 1, spamReports: 0 } }]);
    expect(stats.requests[0]!.url.pathname).toBe("/v3/stats");
    expect(stats.requests[0]!.url.searchParams.get("start_date")).toBe("2026-01-01");
    expect(stats.requests[0]!.url.searchParams.get("end_date")).toBe("2026-01-02");

    const suppressions = fakeFetch(() => ({ json: [{ created: 1700000000, email: "bob@example.com", reason: "r".repeat(2000), status: "5.1.1", ip: "1.2.3.4" }] }));
    const sup = await run(tools({ fetch: suppressions.fetch }), "sendgrid_list_suppressions", { kind: "spam_reports" }) as { suppressions: Array<{ reason: string }> };
    expect(sup.suppressions[0]).toMatchObject({ email: "bob@example.com", created: 1700000000 });
    expect(sup.suppressions[0]!.reason.length).toBeLessThanOrEqual(200);
    expect(JSON.stringify(sup)).not.toContain("1.2.3.4");
    expect(suppressions.requests[0]!.url.pathname).toBe("/v3/suppression/spam_reports");
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "POST" ? { status: 202, text: "" } : { status: 204, text: "" });
    const map = tools({ fetch });
    const sent = await run(map, "sendgrid_send_email", {
      to: ["ada@example.com", "bob@example.com"], from: "digest@example.com", subject: "Hello", text: "Hi", html: "<p>Hi</p>"
    });
    expect(sent).toEqual({ accepted: true });
    expect(requests[0]).toMatchObject({ method: "POST", body: {
      personalizations: [{ to: [{ email: "ada@example.com" }, { email: "bob@example.com" }] }],
      from: { email: "digest@example.com" },
      subject: "Hello",
      content: [{ type: "text/plain", value: "Hi" }, { type: "text/html", value: "<p>Hi</p>" }]
    } });
    expect(requests[0]!.url.pathname).toBe("/v3/mail/send");
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");

    await run(map, "sendgrid_send_email", { to: ["ada@example.com"], from: "digest@example.com", templateId: "d-abc123", dynamicTemplateData: { name: "Ada", items: [1, 2] } });
    expect(requests[1]!.body).toMatchObject({
      template_id: "d-abc123",
      personalizations: [{ to: [{ email: "ada@example.com" }], dynamic_template_data: { name: "Ada", items: [1, 2] } }]
    });
    expect(requests[1]!.body).not.toHaveProperty("content");

    const removed = await run(map, "sendgrid_delete_suppression", { kind: "bounces", email: "ada+x@example.com" });
    expect(removed).toEqual({ deleted: true });
    expect(requests[2]).toMatchObject({ method: "DELETE" });
    expect(requests[2]!.url.pathname).toBe("/v3/suppression/bounces/ada%2Bx%40example.com");
  });

  it("deletes each suppression kind on its own SendGrid path, and an unsubscribe through the global suppressions path", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204, text: "" }));
    const map = tools({ fetch });
    for (const kind of ["bounces", "blocks", "spam_reports", "unsubscribes"]) {
      await expect(run(map, "sendgrid_delete_suppression", { kind, email: "ada@example.com" })).resolves.toEqual({ deleted: true });
    }
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
      "DELETE /v3/suppression/bounces/ada%40example.com",
      "DELETE /v3/suppression/blocks/ada%40example.com",
      "DELETE /v3/suppression/spam_reports/ada%40example.com",
      "DELETE /v3/asm/suppressions/global/ada%40example.com"
    ]);
    expect(requests.every((r) => r.body === undefined)).toBe(true);
  });

  it("counts the dynamicTemplateData and result caps in UTF-8 bytes, not characters", async () => {
    const sends = fakeFetch(() => ({ status: 202, text: "" }));
    // 6,000 characters, 12,000 bytes: under the cap as characters, over it as bytes.
    await expect(run(tools({ fetch: sends.fetch }), "sendgrid_send_email", { ...EMAIL, templateId: "d-1", dynamicTemplateData: { name: "é".repeat(6000) } }))
      .rejects.toMatchObject({ code: "invalid_input" });
    expect(sends.requests).toHaveLength(0);

    // 200 templates of about 290 characters each fit 65,536 characters, but not 65,536 bytes.
    const list = fakeFetch(() => ({ json: { result: Array.from({ length: 200 }, (_, i) => template(`d-${i}`, { name: "é".repeat(200) })) } }));
    const result = await run(tools({ fetch: list.fetch, maxResults: 200 }), "sendgrid_list_templates", { limit: 200 }) as { templates: JsonObject[]; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(result.templates.length).toBeLessThan(200);
    expect(new TextEncoder().encode(JSON.stringify(result.templates)).length).toBeLessThanOrEqual(sendgrid.SENDGRID_MAX_RESULT_BYTES);
  });

  it("refuses an id or name that could change the request path, without calling SendGrid", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const kind of ["", "bounces/../x", "Bounces", "bounce", "blocks?x=1", "a".repeat(100000), "../suppression"]) {
      await expect(run(map, "sendgrid_list_suppressions", { kind })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "sendgrid_delete_suppression", { kind, email: "a@example.com" })).rejects.toMatchObject({ code: "invalid_input" });
    }
    const badEmails = ["", "a", "a@b", "a@@example.com", "a b@example.com", "a@exa mple.com", "../x@example.com", "a/b@example.com", "a@example.com/../x", "a@example.com?x=1", "a@example.com#", "<a@example.com>", "a,b@example.com", "a@example.com\n", `${"a".repeat(300)}@example.com`, "a".repeat(100000), "é@example.com", "a@.com", "a@example..com", "a@example.com."];
    for (const email of badEmails) {
      await expect(run(map, "sendgrid_delete_suppression", { kind: "bounces", email })).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const startDate of ["", "2026-1-1", "2026-13-01", "2026-02-30", "20260101", "2026-01-01T00:00", "../x", "2026-01-01\n", "x".repeat(100000)]) {
      await expect(run(map, "sendgrid_get_stats", { startDate })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "sendgrid_get_stats", { startDate: "2026-01-02", endDate: "2026-01-01" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "sendgrid_get_stats", { startDate: "2026-01-01", endDate: "bad" })).rejects.toMatchObject({ code: "invalid_input" });
    for (const templateId of ["", "d-../x", "d-a b", "d-a?x", "d-".padEnd(200, "a"), "d-é"]) {
      await expect(run(map, "sendgrid_send_email", { ...EMAIL, templateId })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "sendgrid_list_templates", { limit: 0 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "sendgrid_list_templates", { limit: 1.5 })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toEqual([]);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const cases: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: { errors: [{ message: `secret detail ${KEY} do-not-leak`, field: "from", help: "http://help" }] } }));
      const error = await run(tools({ fetch }), "sendgrid_list_suppressions", { kind: "blocks" }).catch((e: unknown) => e) as SendGridModule.SendGridToolError;
      expect(error).toBeInstanceOf(sendgrid.SendGridToolError);
      expect(error).toMatchObject({ code, status });
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain("do-not-leak");
      expect(error.message).not.toContain(KEY);
      expect(error.message).not.toContain("blocks");
    }
    const garbage = fakeFetch(() => ({ text: "not json" }));
    await expect(run(tools({ fetch: garbage.fetch }), "sendgrid_list_templates")).rejects.toMatchObject({ code: "invalid_response" });
    const wrongShape = fakeFetch(() => ({ json: { not: "a list" } }));
    await expect(run(tools({ fetch: wrongShape.fetch }), "sendgrid_list_suppressions", { kind: "bounces" })).rejects.toMatchObject({ code: "invalid_response" });
    const failing = fakeFetch(() => ({ status: 500, text: "" }));
    const sendError = await run(tools({ fetch: failing.fetch }), "sendgrid_send_email", EMAIL).catch((e: unknown) => e) as SendGridModule.SendGridToolError;
    expect(sendError).toMatchObject({ code: "http_error", status: 500 });
    expect(sendError.message).not.toContain("ada@example.com");
    expect(sendError.message).not.toContain("Hi Ada");
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { result: [] } }));
    let count = 0;
    const map = new Map(sendgrid.createSendGridTools({ getApiKey: () => `rotating-token-${++count}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "sendgrid_list_templates");
    await run(map, "sendgrid_list_templates");
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer rotating-token-1", "Bearer rotating-token-2"]);
    const failing = new Map(sendgrid.createSendGridTools({ getApiKey: () => { throw new Error(`vault says ${KEY}`); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "sendgrid_list_templates").catch((e: unknown) => e) as SendGridModule.SendGridToolError;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain(KEY);
    const rejecting = new Map(sendgrid.createSendGridTools({ getApiKey: () => Promise.reject(new Error("nope")), fetch }).map((tool) => [tool.name, tool]));
    await expect(run(rejecting, "sendgrid_list_templates")).rejects.toMatchObject({ code: "credential_unavailable" });
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { result: [] } }));
    const inherited = Object.create({ apiKey: KEY, readOnly: true }) as SendGridToolsOptions;
    expect(() => sendgrid.createSendGridTools(inherited)).toThrow(/exactly one/);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1, region: "eu" }) as SendGridToolsOptions, { apiKey: KEY, fetch });
    const map = new Map(sendgrid.createSendGridTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("sendgrid_send_email")).toBe(true);
    expect(map.has("sendgrid_delete_suppression")).toBe(true);
    await run(map, "sendgrid_list_templates", Object.assign(Object.create({ limit: 1 }) as JsonObject, {}));
    expect(requests[0]!.url.origin).toBe("https://api.sendgrid.com");
    expect(requests[0]!.url.searchParams.get("page_size")).toBe("25");
    await expect(run(map, "sendgrid_list_suppressions", Object.create({ kind: "bounces" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "sendgrid_send_email", Object.create(EMAIL) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "sendgrid_send_email", { ...EMAIL, dynamicTemplateData: Object.create({ a: 1 }) as JsonObject, templateId: "d-1" })
      .then(() => "sent")).resolves.toBe("sent");
    const sentBody = requests.at(-1)!.body as { personalizations: Array<Record<string, unknown>> };
    expect(sentBody.personalizations[0]!.dynamic_template_data).toEqual({});
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "sendgrid_list_templates", {}, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const controller = new AbortController();
    const hanging: SendGridFetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: hanging }), "sendgrid_list_templates", {}, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
  });

  it("times out a request that never answers", async () => {
    vi.useFakeTimers();
    try {
      const hanging: SendGridFetch = (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
      });
      const pending = run(tools({ fetch: hanging, timeoutMs: 50 }), "sendgrid_send_email", EMAIL).catch((e: unknown) => e) as Promise<SendGridModule.SendGridToolError>;
      await vi.advanceTimersByTimeAsync(60);
      const error = await pending;
      expect(error).toMatchObject({ code: "timeout" });
      expect(error.message).toMatch(/may have been sent/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("send_email checks every address and caps recipients before calling SendGrid", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 202, text: "" }));
    const map = tools({ fetch });
    const many = (count: number) => Array.from({ length: count }, (_, i) => `user${i}@example.com`);
    await run(map, "sendgrid_send_email", { ...EMAIL, to: many(50) });
    expect(requests).toHaveLength(1);
    const bad: Array<[string, JsonObject]> = [
      ["51 recipients", { ...EMAIL, to: many(51) }],
      ["no recipients", { ...EMAIL, to: [] }],
      ["to not a list", { ...EMAIL, to: "ada@example.com" }],
      ["one bad recipient", { ...EMAIL, to: ["ada@example.com", "not-an-address"] }],
      ["header injection in recipient", { ...EMAIL, to: ["ada@example.com\nBcc: x@example.com"] }],
      ["display name form", { ...EMAIL, to: ["Ada <ada@example.com>"] }],
      ["bad from", { ...EMAIL, from: "digest" }],
      ["no subject and no template", { to: EMAIL.to, from: EMAIL.from, text: "x" }],
      ["newline in subject", { ...EMAIL, subject: "Hi\r\nBcc: x@example.com" }],
      ["subject too long", { ...EMAIL, subject: "s".repeat(999) }],
      ["no body and no template", { to: EMAIL.to, from: EMAIL.from, subject: "x" }],
      ["empty text", { ...EMAIL, text: "" }],
      ["text too long", { ...EMAIL, text: "t".repeat(100001) }],
      ["html too long", { ...EMAIL, html: "h".repeat(100001) }],
      ["data without a template", { ...EMAIL, dynamicTemplateData: { a: 1 } }],
      ["data not an object", { ...EMAIL, templateId: "d-1", dynamicTemplateData: [1] as unknown as JsonObject }],
      ["data too large", { ...EMAIL, templateId: "d-1", dynamicTemplateData: { big: "x".repeat(20000) } }],
      ["data with __proto__ key", { ...EMAIL, templateId: "d-1", dynamicTemplateData: JSON.parse('{"__proto__":{"x":1}}') as JsonObject }]
    ];
    for (const [label, input] of bad) {
      await expect(run(map, "sendgrid_send_email", input), label).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(1);
    expect((requests[0]!.body as { personalizations: Array<{ to: unknown[] }> }).personalizations[0]!.to).toHaveLength(50);
  });
});

describe("in a run", () => {
  function sendModel() {
    return scriptedModel({ id: "sendgrid-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "sendgrid_send_email", arguments: { ...EMAIL } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and SendGrid is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 202, text: "" }));
    const model = sendModel();
    const output = await runAgent({ name: "Mailer", model: model.id, tools: sendgrid.createSendGridTools({ apiKey: KEY, fetch }) }, "Send the greeting.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "sendgrid_send_email", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(KEY);
  });

  it("asks approveTool with critical risk, and calls SendGrid only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 202, text: "" }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = sendModel();
    const denied = await runAgent({ name: "Mailer", model: model.id, tools: sendgrid.createSendGridTools({ apiKey: KEY, fetch }) }, "Send the greeting.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "sendgrid_send_email", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = sendModel();
    const approved = await runAgent({ name: "Mailer", model: model.id, tools: sendgrid.createSendGridTools({ apiKey: KEY, fetch }) }, "Send the greeting.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { accepted: true } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(KEY);
  });

  it("runs a suppression delete only after approval", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204, text: "" }));
    const turns = () => scriptedModel({ id: `sendgrid-delete-${requests.length}`, turns: [
      { toolCalls: [{ id: "call-1", name: "sendgrid_delete_suppression", arguments: { kind: "bounces", email: "ada@example.com" } }] },
      "Done."
    ] });
    let model = turns();
    const none = await runAgent({ name: "Mailer", model: model.id, tools: sendgrid.createSendGridTools({ apiKey: KEY, fetch }) }, "Clear it.", { providers: [model], autoTracing: false });
    expect(none.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);
    const seen = vi.fn(() => ({ approved: true }));
    model = scriptedModel({ id: "sendgrid-delete-approved", turns: [
      { toolCalls: [{ id: "call-1", name: "sendgrid_delete_suppression", arguments: { kind: "bounces", email: "ada@example.com" } }] },
      "Done."
    ] });
    const ok = await runAgent({ name: "Mailer", model: model.id, tools: sendgrid.createSendGridTools({ apiKey: KEY, fetch }) }, "Clear it.", { providers: [model], autoTracing: false, approveTool: seen });
    expect(seen.mock.calls[0]![0]).toMatchObject({ toolName: "sendgrid_delete_suppression", risk: "critical" });
    expect(ok.toolResults[0]).toMatchObject({ ok: true });
    expect(requests).toHaveLength(1);
  });
});
