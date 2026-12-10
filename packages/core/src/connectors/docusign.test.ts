import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as DocuSignModule from "./docusign.js";
import type { DocuSignFetch, DocuSignToolName, DocuSignToolsOptions } from "./docusign.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let docusign: typeof DocuSignModule;
beforeEach(async () => {
  docusign ??= await import("./docusign.js");
});

const TOKEN = "fixture-docusign-token";
const ACCOUNT = "11111111-2222-3333-4444-555555555555";
const BASE_URI = "https://demo.docusign.net";
const API = `/restapi/v2.1/accounts/${ACCOUNT}`;

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal;
  readonly redirect: string | undefined;
}

function fakeFetch(reply: (request: Recorded) => { status?: number; json?: unknown; text?: string } = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: DocuSignFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      signal: init.signal,
      redirect: init.redirect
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

function options(extra: Partial<DocuSignToolsOptions> & { fetch: DocuSignFetch }): DocuSignToolsOptions {
  return { token: TOKEN, baseUri: BASE_URI, accountId: ACCOUNT, ...extra };
}

function tools(extra: Partial<DocuSignToolsOptions> & { fetch: DocuSignFetch }): Map<string, ToolDefinition> {
  return new Map(docusign.createDocuSignTools(options(extra)).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: DocuSignToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: DocuSignToolName[] = ["docusign_list_envelopes", "docusign_get_envelope", "docusign_list_recipients", "docusign_list_templates"];
const WRITE_TOOLS: DocuSignToolName[] = ["docusign_create_envelope_from_template", "docusign_send_envelope"];
const DELETE_TOOLS: DocuSignToolName[] = ["docusign_void_envelope"];

const ROLES = [{ roleName: "Signer", name: "Ada Lovelace", email: "ada@example.com" }];

describe("createDocuSignTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", async () => {
    expect(() => docusign.createDocuSignTools({} as DocuSignToolsOptions)).toThrow(TypeError);
    expect(() => docusign.createDocuSignTools({ baseUri: BASE_URI, accountId: ACCOUNT })).toThrow(/exactly one/);
    expect(() => docusign.createDocuSignTools(options({ token: TOKEN, getToken: () => TOKEN, fetch: fakeFetch().fetch }))).toThrow(/exactly one/);
    expect(() => docusign.createDocuSignTools(options({ token: "", fetch: fakeFetch().fetch }))).toThrow(TypeError);
    for (const token of ["fixture\u0000token", "fixture token", "fixture-té"]) {
      try {
        docusign.createDocuSignTools(options({ token, fetch: fakeFetch().fetch }));
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(token);
      }
    }
    try {
      docusign.createDocuSignTools(options({ maxResults: 100000, fetch: fakeFetch().fetch }));
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(TOKEN);
    }
    const { fetch, requests } = fakeFetch();
    const map = new Map(docusign.createDocuSignTools({
      getToken: () => { throw new Error(`vault said ${TOKEN}`); }, baseUri: BASE_URI, accountId: ACCOUNT, fetch
    }).map((tool) => [tool.name, tool]));
    const error = await run(map, "docusign_get_envelope", { envelopeId: "1001" }).catch((e: unknown) => e) as DocuSignModule.DocuSignToolError;
    expect(error).toMatchObject({ name: "DocuSignToolError", code: "credential_unavailable" });
    expect(error.message).not.toContain(TOKEN);
    expect(requests).toHaveLength(0);
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const { fetch } = fakeFetch();
    for (const name of ["readOnly", "allowDelete"] as const) {
      for (const value of ["false", "true", 0, 1, null, "", {}]) {
        expect(() => docusign.createDocuSignTools(options({ fetch, [name]: value } as unknown as Partial<DocuSignToolsOptions> & { fetch: DocuSignFetch })), `${name}=${String(value)}`).toThrow(TypeError);
      }
    }
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648, "30000", null]) {
      expect(() => docusign.createDocuSignTools(options({ fetch, timeoutMs } as unknown as Partial<DocuSignToolsOptions> & { fetch: DocuSignFetch })), `timeoutMs=${String(timeoutMs)}`).toThrow(TypeError);
    }
    expect(() => docusign.createDocuSignTools(options({ fetch, timeoutMs: 2147483647 }))).not.toThrow();
    expect(() => docusign.createDocuSignTools(options({ fetch, timeoutMs: 1 }))).not.toThrow();
    expect(() => docusign.createDocuSignTools(options({ fetch, maxResults: 0 }))).toThrow(TypeError);
    expect(() => docusign.createDocuSignTools(options({ fetch, maxResults: docusign.DOCUSIGN_MAX_RESULTS + 1 }))).toThrow(TypeError);
    expect(() => docusign.createDocuSignTools(options({ fetch, maxResults: docusign.DOCUSIGN_MAX_RESULTS }))).not.toThrow();
    expect(() => docusign.createDocuSignTools(options({ fetch, accountId: "not-a-guid" }))).toThrow(TypeError);
    expect(typeof docusign.DOCUSIGN_DEFAULT_TIMEOUT_MS).toBe("number");
  });

  it("refuses a baseUri outside docusign.net or docusign.com", () => {
    const { fetch } = fakeFetch();
    const bad = [
      "http://demo.docusign.net", "https://attacker.example", "https://docusign.net.attacker.example", "https://demo.docusign.net.attacker.example",
      "https://demo.docusign.net@attacker.example", "https://attacker.example/demo.docusign.net", "https://demo.docusign.net:8443",
      "https://user:pass@demo.docusign.net", "https://demo.docusign.net/restapi", "https://demo.docusign.net?x=1", "https://demodocusign.net",
      "https://notdocusign.com", "", "demo.docusign.net", "https://demo.docusign.net\\@attacker.example"
    ];
    for (const baseUri of bad) {
      expect(() => docusign.createDocuSignTools(options({ fetch, baseUri })), baseUri).toThrow(TypeError);
    }
    for (const baseUri of ["https://demo.docusign.net", "https://na3.docusign.net/", "https://eu.docusign.com", "https://account-d.docusign.com"]) {
      expect(() => docusign.createDocuSignTools(options({ fetch, baseUri })), baseUri).not.toThrow();
    }
    expect(() => docusign.createDocuSignTools({ token: TOKEN, accountId: ACCOUNT, fetch } as DocuSignToolsOptions)).toThrow(TypeError);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { envelopeId: "1001", status: "sent" } }));
    const inherited = Object.create({ token: TOKEN, baseUri: BASE_URI, accountId: ACCOUNT }) as DocuSignToolsOptions;
    expect(() => docusign.createDocuSignTools(inherited)).toThrow(TypeError);
    const base = Object.assign(Object.create({ readOnly: true, allowDelete: false, baseUri: "https://attacker.example" }) as DocuSignToolsOptions, options({ fetch }));
    const map = new Map(docusign.createDocuSignTools(base).map((tool) => [tool.name, tool]));
    expect(map.has("docusign_send_envelope")).toBe(true);
    expect(map.has("docusign_void_envelope")).toBe(true);
    await run(map, "docusign_get_envelope", { envelopeId: "1001" });
    expect(requests[0]!.url.origin).toBe(BASE_URI);
    const input = Object.assign(Object.create({ envelopeId: "9999", includeEmail: true }) as JsonObject, {});
    await expect(run(map, "docusign_get_envelope", input)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "docusign_list_recipients", Object.assign(Object.create({ includeEmail: true }) as JsonObject, { envelopeId: "1001" }))).resolves.toBeDefined();
    expect(requests).toHaveLength(2);
    const proto = Object.prototype as Record<string, unknown>;
    proto.readOnly = true;
    proto.allowDelete = false;
    try {
      const fresh = tools({ fetch });
      expect(fresh.has("docusign_void_envelope")).toBe(true);
    } finally {
      delete proto.readOnly;
      delete proto.allowDelete;
    }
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
      expect(annotations.dataClasses, name).toEqual(expect.arrayContaining([expect.any(String)]));
      expect(annotations.auth, name).toEqual([expect.objectContaining({ type: "http", scheme: "bearer" })]);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly, name).toBeUndefined();
      expect(annotations.approval, name).toBeUndefined();
      expect(["high", "critical"], name).toContain(annotations.risk);
      expect(annotations.auth, name).toEqual([expect.objectContaining({ type: "http", scheme: "bearer" })]);
    }
    expect(map.get("docusign_create_envelope_from_template")!.annotations!.risk).toBe("high");
    expect(map.get("docusign_send_envelope")!.annotations!.risk).toBe("critical");
    expect(map.get("docusign_void_envelope")!.annotations!.risk).toBe("critical");
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: request.url.pathname.endsWith("/templates") ? { envelopeTemplates: [] } : { envelopeId: "1001", status: "sent" } }));
    const map = tools({ fetch, baseUri: "https://na3.docusign.net/" });
    const result = await run(map, "docusign_get_envelope", { envelopeId: "1001" });
    await run(map, "docusign_list_templates", { searchText: "nda" });
    const request = requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.url.href).toBe(`https://na3.docusign.net${API}/envelopes/1001`);
    expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(request.redirect).toBe("manual");
    for (const r of requests) {
      expect(r.url.origin).toBe("https://na3.docusign.net");
      expect(r.url.href).not.toContain(TOKEN);
      expect(Object.entries(r.headers).filter(([, v]) => v.includes(TOKEN)).map(([k]) => k)).toEqual(["Authorization"]);
    }
    expect(requests[1]!.url.pathname).toBe(`${API}/templates`);
    expect(requests[1]!.url.searchParams.get("search_text")).toBe("nda");
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { envelopeId: "1001" } }));
    let n = 0;
    const map = new Map(docusign.createDocuSignTools({ getToken: async () => `fixture-rotated-${++n}`, baseUri: BASE_URI, accountId: ACCOUNT, fetch })
      .map((tool) => [tool.name, tool]));
    await run(map, "docusign_get_envelope", { envelopeId: "1001" });
    await run(map, "docusign_get_envelope", { envelopeId: "1001" });
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-rotated-1", "Bearer fixture-rotated-2"]);
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const page = (n: number, next: boolean) => ({
      envelopes: [{ envelopeId: `${n}a`, status: "sent" }, { envelopeId: `${n}b`, status: "sent" }],
      resultSetSize: "2", totalSetSize: "10",
      // DocuSign's own spelling: relative to /restapi/v2.1, starting at /accounts/{accountId}.
      ...(next ? { nextUri: `/accounts/${ACCOUNT}/envelopes?start_position=${(n + 1) * 2}&count=2&from_date=2026-01-01` } : {})
    });
    let calls = 0;
    const { fetch, requests } = fakeFetch(() => ({ json: page(calls++, true) }));
    const capped = await run(tools({ fetch, maxResults: 3 }), "docusign_list_envelopes", { fromDate: "2026-01-01" }) as { envelopes: JsonObject[]; truncated: boolean };
    expect(capped.envelopes.map((e) => e.envelopeId)).toEqual(["0a", "0b", "1a"]);
    expect(capped.truncated).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.url.searchParams.get("from_date")).toBe("2026-01-01");
    expect(requests[1]!.url.pathname).toBe(`${API}/envelopes`);
    expect(requests[1]!.url.searchParams.get("start_position")).toBe("2");

    calls = 0;
    const one = fakeFetch(() => ({ json: page(calls++, true) }));
    const pages = await run(tools({ fetch: one.fetch, maxPages: 1, maxResults: 50 }), "docusign_list_envelopes", { fromDate: "2026-01-01" }) as { envelopes: JsonObject[]; truncated: boolean };
    expect(pages.envelopes).toHaveLength(2);
    expect(pages.truncated).toBe(true);
    expect(one.requests).toHaveLength(1);

    calls = 0;
    const last = fakeFetch(() => ({ json: page(calls++, calls < 3) }));
    const all = await run(tools({ fetch: last.fetch, maxResults: 50 }), "docusign_list_envelopes", { fromDate: "2026-01-01" }) as { envelopes: JsonObject[]; truncated: boolean };
    expect(all.envelopes).toHaveLength(6);
    expect(all.truncated).toBe(false);
    expect(last.requests).toHaveLength(3);
  });

  it("refuses a next page link on another origin", async () => {
    for (const nextUri of [
      "https://attacker.example/restapi/v2.1/accounts/x/envelopes?start_position=2",
      "//attacker.example/restapi/v2.1/accounts/x/envelopes",
      "https://demo.docusign.net.attacker.example/restapi/v2.1/accounts/x/envelopes",
      `${BASE_URI.replace("demo", "na3")}${API}/envelopes?start_position=2`,
      "http://demo.docusign.net/restapi/v2.1/accounts/x/envelopes",
      "/accounts/99999999-2222-3333-4444-555555555555/envelopes?start_position=2",
      `/accounts/${ACCOUNT}/templates?start_position=2`,
      `/accounts/${ACCOUNT}/envelopes/../templates?start_position=2`
    ]) {
      const { fetch, requests } = fakeFetch(() => ({ json: { envelopes: [{ envelopeId: "1" }], nextUri } }));
      await expect(run(tools({ fetch }), "docusign_list_envelopes", { fromDate: "2026-01-01" }), nextUri).rejects.toMatchObject({ code: "invalid_response" });
      expect(requests, nextUri).toHaveLength(1);
    }
  });

  it("read tools project compact JSON", async () => {
    const replies: Record<string, unknown> = {
      [`${API}/envelopes`]: {
        envelopes: [{
          envelopeId: "1001", status: "completed", emailSubject: "Please sign", sentDateTime: "2026-01-02T00:00:00Z", completedDateTime: "2026-01-03T00:00:00Z",
          sender: { userName: "Boss", email: "boss@example.com" }, customFields: { x: 1 }, envelopeUri: "/envelopes/1001", documentsUri: "/envelopes/1001/documents"
        }],
        resultSetSize: "1", totalSetSize: "1"
      },
      [`${API}/envelopes/1001`]: {
        envelopeId: "1001", status: "sent", emailSubject: "Please sign", emailBlurb: "Hello", createdDateTime: "2026-01-01T00:00:00Z", sentDateTime: "2026-01-02T00:00:00Z",
        sender: { userName: "Boss", email: "boss@example.com" }, recipientsUri: "/envelopes/1001/recipients", certificateUri: "/envelopes/1001/documents/certificate"
      },
      [`${API}/envelopes/1001/recipients`]: {
        signers: [{ recipientId: "1", name: "Ada", email: "ada@example.com", status: "sent", routingOrder: "1", roleName: "Signer", clientUserId: "secret-client", accessCode: "1234" }],
        carbonCopies: [{ recipientId: "2", name: "Bob", email: "bob@example.com", status: "created", routingOrder: "2" }],
        recipientCount: "2"
      },
      [`${API}/templates`]: {
        envelopeTemplates: [{ templateId: "t-1", name: "NDA", description: "Mutual NDA", created: "2026-01-01", lastModified: "2026-01-02", owner: { email: "o@example.com" }, uri: "/templates/t-1" }],
        resultSetSize: "1", totalSetSize: "1"
      }
    };
    const { fetch } = fakeFetch((request) => ({ json: replies[request.url.pathname] }));
    const map = tools({ fetch });
    expect(await run(map, "docusign_list_envelopes", { fromDate: "2026-01-01", status: "completed" })).toEqual({
      envelopes: [{ envelopeId: "1001", status: "completed", emailSubject: "Please sign", sentDateTime: "2026-01-02T00:00:00Z", completedDateTime: "2026-01-03T00:00:00Z" }],
      truncated: false
    });
    expect(await run(map, "docusign_get_envelope", { envelopeId: "1001" })).toEqual({
      envelopeId: "1001", status: "sent", emailSubject: "Please sign", createdDateTime: "2026-01-01T00:00:00Z", sentDateTime: "2026-01-02T00:00:00Z"
    });
    const withoutEmail = await run(map, "docusign_list_recipients", { envelopeId: "1001" });
    expect(withoutEmail).toEqual({
      recipients: [
        { recipientId: "1", type: "signer", name: "Ada", status: "sent", routingOrder: "1", roleName: "Signer" },
        { recipientId: "2", type: "carbonCopy", name: "Bob", status: "created", routingOrder: "2" }
      ],
      truncated: false
    });
    expect(JSON.stringify(withoutEmail)).not.toMatch(/example\.com|secret-client|1234/);
    const withEmail = await run(map, "docusign_list_recipients", { envelopeId: "1001", includeEmail: true }) as { recipients: JsonObject[] };
    expect(withEmail.recipients[0]).toMatchObject({ email: "ada@example.com" });
    expect(JSON.stringify(withEmail)).not.toMatch(/secret-client|1234/);
    expect(await run(map, "docusign_list_templates")).toEqual({
      templates: [{ templateId: "t-1", name: "NDA", description: "Mutual NDA", created: "2026-01-01", lastModified: "2026-01-02" }], truncated: false
    });
    await expect(run(map, "docusign_list_recipients", { envelopeId: "1001", includeEmail: "yes" })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("caps the result size and drops whole records, marking truncated", async () => {
    const envelopes = Array.from({ length: 100 }, (_v, i) => ({ envelopeId: `e${i}`, status: "sent", emailSubject: "s".repeat(5000) }));
    const { fetch } = fakeFetch(() => ({ json: { envelopes } }));
    const result = await run(tools({ fetch, maxResults: 100 }), "docusign_list_envelopes", { fromDate: "2026-01-01" }) as { envelopes: JsonObject[]; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(result.envelopes.length).toBeGreaterThan(0);
    expect(result.envelopes.length).toBeLessThan(100);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(16384);
    for (const e of result.envelopes) expect(String(e.emailSubject).length).toBeLessThanOrEqual(200);
  });

  it("list_recipients marks truncated past 100 recipients and keeps the result within 16 KiB", async () => {
    const small = Array.from({ length: 101 }, (_v, i) => ({ recipientId: String(i + 1), name: "A", status: "sent", routingOrder: "1" }));
    const many = await run(tools({ fetch: fakeFetch(() => ({ json: { signers: small } })).fetch }), "docusign_list_recipients", { envelopeId: "1001" }) as { recipients: JsonObject[]; truncated: boolean };
    expect(many.recipients).toHaveLength(100);
    expect(many.truncated).toBe(true);

    const big = Array.from({ length: 60 }, (_v, i) => ({ recipientId: String(i + 1), name: "n".repeat(500), roleName: "r".repeat(500), status: "sent", email: `p${i}@example.com` }));
    const result = await run(tools({ fetch: fakeFetch(() => ({ json: { signers: big } })).fetch }), "docusign_list_recipients", { envelopeId: "1001", includeEmail: true }) as { recipients: JsonObject[]; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(result.recipients.length).toBeGreaterThan(0);
    expect(result.recipients.length).toBeLessThan(60);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(16384);
    for (const r of result.recipients) expect(String(r.roleName).length).toBeLessThanOrEqual(200);
  });
});

describe("write tools", () => {
  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: request.method === "POST" ? { envelopeId: "2002", status: "created", statusDateTime: "2026-01-01T00:00:00Z", uri: "/envelopes/2002" } : {} }));
    const map = tools({ fetch });
    const created = await run(map, "docusign_create_envelope_from_template", { templateId: "t-1", emailSubject: "Please sign", roles: ROLES });
    expect(requests[0]).toMatchObject({ method: "POST" });
    expect(requests[0]!.url.href).toBe(`${BASE_URI}${API}/envelopes`);
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(requests[0]!.body).toEqual({
      templateId: "t-1", emailSubject: "Please sign", status: "created", templateRoles: [{ roleName: "Signer", name: "Ada Lovelace", email: "ada@example.com" }]
    });
    expect(created).toMatchObject({ envelopeId: "2002" });
    expect(await run(map, "docusign_send_envelope", { envelopeId: "2002" })).toMatchObject({ envelopeId: "2002", status: "sent" });
    expect(requests[1]).toMatchObject({ method: "PUT" });
    expect(requests[1]!.url.href).toBe(`${BASE_URI}${API}/envelopes/2002`);
    expect(requests[1]!.body).toEqual({ status: "sent" });
    expect(await run(map, "docusign_void_envelope", { envelopeId: "2002", reason: "Wrong signer" })).toMatchObject({ envelopeId: "2002", status: "voided" });
    expect(requests[2]).toMatchObject({ method: "PUT" });
    expect(requests[2]!.url.pathname).toBe(`${API}/envelopes/2002`);
    expect(requests[2]!.body).toEqual({ status: "voided", voidedReason: "Wrong signer" });
    expect(requests.every((r) => r.headers.Authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(requests.every((r) => r.redirect === "manual")).toBe(true);
  });

  it("create_envelope_from_template defaults to a draft", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { envelopeId: "2002", status: "created" } }));
    await run(tools({ fetch }), "docusign_create_envelope_from_template", { templateId: "t-1", emailSubject: "Please sign", roles: ROLES });
    expect(requests[0]!.body).toMatchObject({ status: "created" });
    await expect(run(tools({ fetch }), "docusign_create_envelope_from_template", { templateId: "t-1", emailSubject: "x", roles: ROLES, status: "completed" }))
      .rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(1);
  });

  it("create_envelope_from_template only makes drafts: status sent is refused without calling DocuSign", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { envelopeId: "2002", status: "sent" } }));
    const map = tools({ fetch });
    const schema = map.get("docusign_create_envelope_from_template")!.inputSchema as unknown as { properties: Record<string, unknown> };
    expect(Object.hasOwn(schema.properties, "status")).toBe(false);
    for (const status of ["sent", "created"]) {
      await expect(run(map, "docusign_create_envelope_from_template", { templateId: "t-1", emailSubject: "Please sign", roles: ROLES, status }), status)
        .rejects.toMatchObject({ name: "DocuSignToolError", code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
  });

  it("refuses an id or name that could change the request path, without calling DocuSign", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const envelopeId of ["../accounts", "1001/recipients", "10 01", "", "1001?x=1", "1001#x", "%2e%2e", "a".repeat(101), "1001\u0000", "é"]) {
      for (const name of ["docusign_get_envelope", "docusign_list_recipients", "docusign_send_envelope"] as const) {
        await expect(run(map, name, { envelopeId }), `${name} ${envelopeId}`).rejects.toMatchObject({ name: "DocuSignToolError", code: "invalid_input" });
      }
      await expect(run(map, "docusign_void_envelope", { envelopeId, reason: "x" })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "docusign_create_envelope_from_template", { templateId: "../x", emailSubject: "s", roles: ROLES })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "docusign_list_envelopes", { fromDate: "2026-01-01&status=any" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "docusign_list_envelopes", {})).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "docusign_list_envelopes", { fromDate: "2026-01-01", status: "everything" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "docusign_list_templates", { searchText: "x".repeat(201) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "docusign_void_envelope", { envelopeId: "1001", reason: "x".repeat(201) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "docusign_void_envelope", { envelopeId: "1001" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "docusign_create_envelope_from_template", { templateId: "t-1", emailSubject: "s".repeat(101), roles: ROLES })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "docusign_create_envelope_from_template", { templateId: "t-1", emailSubject: "s", roles: [] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "docusign_create_envelope_from_template", { templateId: "t-1", emailSubject: "s", roles: [{ roleName: "Signer", name: "A", email: "not-an-email" }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "docusign_create_envelope_from_template", { templateId: "t-1", emailSubject: "s", roles: [{ roleName: "Signer", name: "A", email: "a@b.example", extra: "x" }] })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });
});

describe("errors", () => {
  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const { fetch } = fakeFetch(() => ({
      status: 400,
      json: { errorCode: "ENVELOPE_CANNOT_VOID_INVALID_STATE", message: `secret detail ${TOKEN} ada@example.com` }
    }));
    const map = tools({ fetch });
    const error = await run(map, "docusign_send_envelope", { envelopeId: "1001" }).catch((e: unknown) => e) as DocuSignModule.DocuSignToolError;
    expect(error).toMatchObject({ name: "DocuSignToolError", code: "http_error", status: 400, vendorCode: "ENVELOPE_CANNOT_VOID_INVALID_STATE" });
    expect(error.message).toContain("400");
    expect(error.message).toContain("ENVELOPE_CANNOT_VOID_INVALID_STATE");
    for (const leak of ["secret detail", TOKEN, "ada@example.com"]) expect(error.message).not.toContain(leak);

    const bad = fakeFetch(() => ({ status: 500, json: { errorCode: "has spaces and <script>", message: "boom" } }));
    const unusable = await run(tools({ fetch: bad.fetch }), "docusign_get_envelope", { envelopeId: "1001" }).catch((e: unknown) => e) as DocuSignModule.DocuSignToolError;
    expect(unusable.vendorCode).toBeUndefined();
    expect(unusable.message).not.toContain("script");

    const listed = await run(tools({ fetch: fakeFetch(() => ({ status: 429, json: { errorCode: "HOURLY_APIINVOCATION_LIMIT_EXCEEDED" } })).fetch }), "docusign_list_templates", { searchText: "private-query" })
      .catch((e: unknown) => e) as DocuSignModule.DocuSignToolError;
    expect(listed).toMatchObject({ code: "rate_limited", status: 429 });
    expect(listed.message).not.toContain("private-query");

    for (const [status, code] of [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]] as const) {
      const f = fakeFetch(() => ({ status, json: {} }));
      await expect(run(tools({ fetch: f.fetch }), "docusign_get_envelope", { envelopeId: "1001" }), String(status)).rejects.toMatchObject({ code, status });
      expect(f.requests).toHaveLength(1);
    }
    await expect(run(tools({ fetch: fakeFetch(() => ({ text: "<html>gateway</html>" })).fetch }), "docusign_get_envelope", { envelopeId: "1001" })).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "docusign_get_envelope", { envelopeId: "1001" }, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext))
      .rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);

    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const waiting: DocuSignFetch = (_url, init) => new Promise((_resolve, reject) => {
      seen = init.signal;
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: waiting }), "docusign_get_envelope", { envelopeId: "1001" }, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
    expect(seen?.aborted).toBe(true);
  });

  it("times out a request that outlives timeoutMs", async () => {
    vi.useFakeTimers();
    try {
      const deaf: DocuSignFetch = () => new Promise(() => {});
      const pending = run(tools({ fetch: deaf, timeoutMs: 50 }), "docusign_get_envelope", { envelopeId: "1001" }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await pending).toMatchObject({ code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("in a run", () => {
  function sendModel() {
    return scriptedModel({ id: "docusign-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "docusign_send_envelope", arguments: { envelopeId: "2002" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and DocuSign is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { envelopeId: "2002" } }));
    const model = sendModel();
    const output = await runAgent({ name: "Contracts", model: model.id, tools: docusign.createDocuSignTools(options({ fetch })) }, "Send envelope 2002.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "docusign_send_envelope", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the critical risk, and calls DocuSign only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { envelopeId: "2002" } }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = sendModel();
    const denied = await runAgent({ name: "Contracts", model: model.id, tools: docusign.createDocuSignTools(options({ fetch })) }, "Send envelope 2002.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "docusign_send_envelope", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = sendModel();
    const approved = await runAgent({ name: "Contracts", model: model.id, tools: docusign.createDocuSignTools(options({ fetch })) }, "Send envelope 2002.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { envelopeId: "2002", status: "sent" } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });

  it("runs a read tool with no approval handler", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { envelopeTemplates: [{ templateId: "t-1", name: "NDA" }] } }));
    const model = scriptedModel({ id: "docusign-read-model", turns: [
      { toolCalls: [{ id: "call-1", name: "docusign_list_templates", arguments: {} }] },
      "Listed."
    ] });
    const output = await runAgent({ name: "Contracts", model: model.id, tools: docusign.createDocuSignTools(options({ fetch, readOnly: true })) }, "Templates?", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { templates: [{ templateId: "t-1", name: "NDA" }] } });
    expect(requests).toHaveLength(1);
  });
});
