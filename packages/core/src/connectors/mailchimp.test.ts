import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as MailchimpModule from "./mailchimp.js";
import type { MailchimpFetch, MailchimpToolName, MailchimpToolsOptions } from "./mailchimp.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let mailchimp: typeof MailchimpModule;
beforeEach(async () => {
  mailchimp ??= await import("./mailchimp.js");
});

const TOKEN = "fixture-mailchimp-token";
const API_KEY = "fixture-mailchimp-key-us21";
const DC = "us21";
const BASE = `https://${DC}.api.mailchimp.com`;
const EMAIL = "Ada@Example.com";
const MD5 = createHash("md5").update("ada@example.com").digest("hex");

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal;
  readonly redirect: string | undefined;
}

type Reply = { status?: number; json?: unknown; text?: string };

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: MailchimpFetch = async (url, init) => {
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

function tools(options: Partial<MailchimpToolsOptions> & { fetch: MailchimpFetch }): Map<string, ToolDefinition> {
  return new Map(mailchimp.createMailchimpTools({ token: TOKEN, serverPrefix: DC, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: MailchimpToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: MailchimpToolName[] = [
  "mailchimp_list_audiences", "mailchimp_search_members", "mailchimp_get_member", "mailchimp_list_campaigns", "mailchimp_get_campaign_report"
];
const WRITE_TOOLS: MailchimpToolName[] = [
  "mailchimp_upsert_member", "mailchimp_tag_member", "mailchimp_create_campaign_draft", "mailchimp_send_campaign"
];
const DELETE_TOOLS: MailchimpToolName[] = ["mailchimp_archive_member"];

describe("createMailchimpTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("is exported from the package root with its error class and constants", async () => {
    const root: Record<string, unknown> = await import("../index.js");
    expect(Object.hasOwn(root, "createMailchimpTools") ? root.createMailchimpTools : undefined).toBe(mailchimp.createMailchimpTools);
    expect(Object.hasOwn(root, "MailchimpToolError") ? root.MailchimpToolError : undefined).toBe(mailchimp.MailchimpToolError);
    expect(Object.hasOwn(root, "MAILCHIMP_DEFAULT_TIMEOUT_MS") ? root.MAILCHIMP_DEFAULT_TIMEOUT_MS : undefined).toBe(mailchimp.MAILCHIMP_DEFAULT_TIMEOUT_MS);
    expect(Object.hasOwn(root, "MAILCHIMP_MAX_RESULTS") ? root.MAILCHIMP_MAX_RESULTS : undefined).toBe(mailchimp.MAILCHIMP_MAX_RESULTS);
  }, 60_000); // a cold import of the whole package root can pass 5 s on a loaded runner

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => mailchimp.createMailchimpTools({ serverPrefix: DC })).toThrow(TypeError);
    expect(() => mailchimp.createMailchimpTools({ serverPrefix: DC, token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => mailchimp.createMailchimpTools({ serverPrefix: DC, token: TOKEN, apiKey: API_KEY })).toThrow(/exactly one/);
    expect(() => mailchimp.createMailchimpTools({ serverPrefix: DC, apiKey: API_KEY, getApiKey: () => API_KEY })).toThrow(/exactly one/);
    expect(() => mailchimp.createMailchimpTools({ serverPrefix: DC, token: "" })).toThrow(TypeError);
    for (const token of ["fixture\u0000token", "fixture token", "fixture-té"]) {
      try {
        mailchimp.createMailchimpTools({ serverPrefix: DC, token });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(token);
      }
    }
    try {
      mailchimp.createMailchimpTools({ serverPrefix: DC, token: TOKEN, maxResults: 0 });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(TOKEN);
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    for (const bad of ["false", "true", 0, 1, null, "off"]) {
      expect(() => mailchimp.createMailchimpTools({ serverPrefix: DC, token: TOKEN, readOnly: bad as never })).toThrow(TypeError);
      expect(() => mailchimp.createMailchimpTools({ serverPrefix: DC, token: TOKEN, allowDelete: bad as never })).toThrow(TypeError);
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, "30", null]) {
      expect(() => mailchimp.createMailchimpTools({ serverPrefix: DC, token: TOKEN, timeoutMs: bad as never })).toThrow(TypeError);
    }
    expect(() => mailchimp.createMailchimpTools({ serverPrefix: DC, token: TOKEN, timeoutMs: 2_147_483_647 })).not.toThrow();
    expect(() => mailchimp.createMailchimpTools({ serverPrefix: DC, token: TOKEN, timeoutMs: 1 })).not.toThrow();
  });

  it("refuses a serverPrefix that is not 2 to 8 lowercase letters and digits", () => {
    for (const bad of [undefined, "", "u", "us21.evil.example", "US21", "us-21", "us21/", "us 21", "toolongprefix", "us21@evil", 21, null]) {
      expect(() => mailchimp.createMailchimpTools({ serverPrefix: bad as never, token: TOKEN })).toThrow(TypeError);
    }
    for (const good of ["us", "us21", "eu1", "abcdefg8"]) {
      expect(() => mailchimp.createMailchimpTools({ serverPrefix: good, token: TOKEN })).not.toThrow();
    }
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { lists: [], campaigns: [], total_items: 0 } }));
    const inherited = Object.create({ token: TOKEN, serverPrefix: DC }) as MailchimpToolsOptions;
    expect(() => mailchimp.createMailchimpTools(inherited)).toThrow(TypeError);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, serverPrefix: "evil" }) as MailchimpToolsOptions, { token: TOKEN, serverPrefix: DC, fetch });
    const map = new Map(mailchimp.createMailchimpTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("mailchimp_send_campaign")).toBe(true);
    expect(map.has("mailchimp_archive_member")).toBe(true);
    await run(map, "mailchimp_list_audiences");
    expect(requests[0]!.url.origin).toBe(BASE);
    const input = Object.assign(Object.create({ status: "sent", count: 1 }) as JsonObject, {});
    await run(map, "mailchimp_list_campaigns", input);
    expect(requests[1]!.url.searchParams.get("status")).toBeNull();
    const proto = Object.prototype as Record<string, unknown>;
    proto.listId = "evil";
    try {
      await expect(run(map, "mailchimp_get_member", { email: EMAIL })).rejects.toMatchObject({ code: "invalid_input" });
    } finally {
      delete proto.listId;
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
      expect(annotations.dataClasses, name).toBeInstanceOf(Array);
      expect(annotations.auth, name).toEqual([expect.objectContaining({ type: "http" })]);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly, name).toBeUndefined();
      expect(annotations.approval, name).toBeUndefined();
      expect(["high", "critical"], name).toContain(annotations.risk);
    }
    expect(map.get("mailchimp_send_campaign")!.annotations!.risk).toBe("critical");
    expect(map.get("mailchimp_archive_member")!.annotations!.risk).toBe("critical");
    expect(map.get("mailchimp_upsert_member")!.annotations!.risk).toBe("high");
    expect(map.get("mailchimp_tag_member")!.annotations!.risk).toBe("high");
    expect(map.get("mailchimp_create_campaign_draft")!.annotations!.risk).toBe("high");
  });
});

describe("requests", () => {
  it("sends an API key only as Basic auth and a token only as Bearer", async () => {
    const a = fakeFetch(() => ({ json: { lists: [], total_items: 0 } }));
    await run(tools({ fetch: a.fetch }), "mailchimp_list_audiences");
    expect(a.requests[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);

    const b = fakeFetch(() => ({ json: { lists: [], total_items: 0 } }));
    const keyed = new Map(mailchimp.createMailchimpTools({ serverPrefix: DC, apiKey: API_KEY, fetch: b.fetch }).map((tool) => [tool.name, tool]));
    await run(keyed, "mailchimp_list_audiences");
    expect(b.requests[0]!.headers.Authorization).toBe(`Basic ${Buffer.from(`omega:${API_KEY}`).toString("base64")}`);

    const c = fakeFetch(() => ({ json: { lists: [], total_items: 0 } }));
    const viaGetter = new Map(mailchimp.createMailchimpTools({ serverPrefix: DC, getApiKey: () => API_KEY, fetch: c.fetch }).map((tool) => [tool.name, tool]));
    await run(viaGetter, "mailchimp_list_audiences");
    expect(c.requests[0]!.headers.Authorization).toMatch(/^Basic /);
  });

  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname.startsWith("/3.0/lists/") && request.url.pathname.includes("/members/")) return { json: { id: MD5, email_address: "ada@example.com", status: "subscribed" } };
      return { json: { lists: [{ id: "L1", name: "News" }], total_items: 1, campaigns: [], exact_matches: { members: [] }, full_search: { members: [] } } };
    });
    const map = tools({ fetch });
    await run(map, "mailchimp_list_audiences");
    await run(map, "mailchimp_search_members", { query: "ada" });
    await run(map, "mailchimp_get_member", { listId: "L1", email: EMAIL });
    await run(map, "mailchimp_list_campaigns", { status: "sent" });
    expect(requests).toHaveLength(4);
    for (const request of requests) {
      expect(request.url.origin).toBe(BASE);
      expect(request.url.pathname.startsWith("/3.0/")).toBe(true);
      expect(request.redirect).toBe("manual");
      expect(request.url.href).not.toContain(TOKEN);
      expect(JSON.stringify(request.body ?? null)).not.toContain(TOKEN);
      expect(Object.entries(request.headers).filter(([, value]) => value.includes(TOKEN))).toEqual([["Authorization", `Bearer ${TOKEN}`]]);
    }
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { lists: [], total_items: 0 } }));
    let n = 0;
    const getToken = vi.fn(() => `fixture-token-${++n}`);
    const map = new Map(mailchimp.createMailchimpTools({ serverPrefix: DC, getToken, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "mailchimp_list_audiences");
    await run(map, "mailchimp_list_audiences");
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);

    const failing = new Map(mailchimp.createMailchimpTools({ serverPrefix: DC, getToken: () => { throw new Error(`vault said ${TOKEN}`); }, fetch })
      .map((tool) => [tool.name, tool]));
    const error = await run(failing, "mailchimp_list_audiences").catch((e: unknown) => e) as MailchimpModule.MailchimpToolError;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain(TOKEN);
    const count = requests.length;
    const rejecting = new Map(mailchimp.createMailchimpTools({ serverPrefix: DC, getToken: () => Promise.reject(new Error(TOKEN)), fetch }).map((tool) => [tool.name, tool]));
    const rejected = await run(rejecting, "mailchimp_list_audiences").catch((e: unknown) => e) as MailchimpModule.MailchimpToolError;
    expect(rejected).toMatchObject({ code: "credential_unavailable" });
    expect(rejected.message).not.toContain(TOKEN);
    expect(requests).toHaveLength(count);
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const audience = (n: number) => ({ id: `L${n}`, name: `List ${n}`, stats: { member_count: n } });
    const { fetch, requests } = fakeFetch((request) => {
      const offset = Number(request.url.searchParams.get("offset") ?? "0");
      const count = Number(request.url.searchParams.get("count") ?? "10");
      const lists = Array.from({ length: Math.min(count, 500 - offset) }, (_, i) => audience(offset + i));
      return { json: { lists, total_items: 500 } };
    });
    const first = await run(tools({ fetch, maxResults: 30 }), "mailchimp_list_audiences") as { audiences: JsonObject[]; truncated: boolean };
    expect(first.audiences).toHaveLength(30);
    expect(first.truncated).toBe(true);
    expect(requests.length).toBeGreaterThanOrEqual(1);
    const offsets = requests.map((r) => Number(r.url.searchParams.get("offset") ?? "0"));
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
    expect(new Set(offsets).size).toBe(offsets.length);
    expect(Math.max(...requests.map((r) => Number(r.url.searchParams.get("count"))))).toBeLessThanOrEqual(30);

    requests.length = 0;
    const limited = await run(tools({ fetch, maxResults: 1000, maxPages: 2 }), "mailchimp_list_audiences") as { audiences: JsonObject[]; truncated: boolean };
    expect(requests.length).toBeLessThanOrEqual(2);
    expect(limited.truncated).toBe(true);

    const whole = await run(tools({ fetch: fakeFetch(() => ({ json: { lists: [audience(1), audience(2)], total_items: 2 } })).fetch }), "mailchimp_list_audiences") as { audiences: JsonObject[]; truncated: boolean };
    expect(whole.audiences).toHaveLength(2);
    expect(whole.truncated).toBe(false);
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch((_request, index) => ({
      json: {
        lists: [{ id: `L${index}`, name: "News" }],
        total_items: 50,
        _links: [{ rel: "next", href: "https://attacker.example/3.0/lists?offset=1", method: "GET" }]
      }
    }));
    await expect(run(tools({ fetch }), "mailchimp_list_audiences")).rejects.toMatchObject({ code: "invalid_response" });
    expect(requests.every((r) => r.url.origin === BASE)).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it("read tools project compact JSON", async () => {
    const replies: Record<string, unknown> = {
      "/3.0/lists": { lists: [{ id: "L1", name: "News", contact: { company: "Acme", address1: "1 Main St" }, stats: { member_count: 42, open_rate: 0.3 }, _links: [{ rel: "self" }] }], total_items: 1 },
      "/3.0/search-members": {
        exact_matches: { members: [{ id: MD5, email_address: "ada@example.com", list_id: "L1", status: "subscribed", full_name: "Ada Lovelace", ip_signup: "203.0.113.9", location: { latitude: 1 }, _links: [] }], total_items: 1 },
        full_search: { members: [], total_items: 0 }
      },
      [`/3.0/lists/L1/members/${MD5}`]: { id: MD5, email_address: "ada@example.com", list_id: "L1", status: "subscribed", merge_fields: { FNAME: "Ada" }, tags: [{ id: 1, name: "vip" }], ip_signup: "203.0.113.9", last_changed: "2024-01-02T00:00:00+00:00", _links: [] },
      "/3.0/campaigns": { campaigns: [{ id: "C1", type: "regular", status: "sent", send_time: "2024-02-01T00:00:00+00:00", emails_sent: 10, recipients: { list_id: "L1", recipient_count: 10 }, settings: { subject_line: "Hello", title: "Hi", reply_to: "a@example.com", from_name: "Acme" }, _links: [] }], total_items: 1 },
      "/3.0/reports/C1": { id: "C1", emails_sent: 10, opens: { opens_total: 7, unique_opens: 5, open_rate: 0.5 }, clicks: { clicks_total: 3, unique_clicks: 2, click_rate: 0.2 }, bounces: { hard_bounces: 1, soft_bounces: 0 }, unsubscribed: 1, abuse_reports: 0, timeseries: [{ x: 1 }], _links: [] }
    };
    const { fetch } = fakeFetch((request) => ({ json: replies[request.url.pathname] ?? {} }));
    const map = tools({ fetch });
    const audiences = await run(map, "mailchimp_list_audiences");
    expect(audiences).toEqual({ audiences: [{ id: "L1", name: "News", memberCount: 42 }], truncated: false });
    const found = await run(map, "mailchimp_search_members", { query: "ada" }) as { members: JsonObject[] };
    expect(found.members).toEqual([expect.objectContaining({ id: MD5, emailAddress: "ada@example.com", listId: "L1", status: "subscribed" })]);
    expect(JSON.stringify(found)).not.toContain("203.0.113.9");
    const member = await run(map, "mailchimp_get_member", { listId: "L1", email: EMAIL }) as JsonObject;
    expect(member).toMatchObject({ id: MD5, emailAddress: "ada@example.com", status: "subscribed", tags: ["vip"] });
    expect(JSON.stringify(member)).not.toContain("203.0.113.9");
    expect(JSON.stringify(member)).not.toContain("_links");
    const campaigns = await run(map, "mailchimp_list_campaigns") as { campaigns: JsonObject[] };
    expect(campaigns.campaigns).toEqual([expect.objectContaining({ id: "C1", status: "sent", listId: "L1", subjectLine: "Hello", emailsSent: 10 })]);
    const report = await run(map, "mailchimp_get_campaign_report", { campaignId: "C1" }) as JsonObject;
    expect(report).toMatchObject({ id: "C1", emailsSent: 10, opens: { total: 7, unique: 5 }, clicks: { total: 3, unique: 2 }, unsubscribed: 1 });
    expect(JSON.stringify(report)).not.toContain("timeseries");
  });

  it("search_members keeps a member found in two audiences once per audience, and the result is complete", async () => {
    const { fetch } = fakeFetch(() => ({
      json: {
        exact_matches: {
          members: [
            { id: MD5, email_address: "ada@example.com", list_id: "L1", status: "subscribed" },
            { id: MD5, email_address: "ada@example.com", list_id: "L2", status: "pending" }
          ],
          total_items: 2
        },
        full_search: { members: [{ id: MD5, email_address: "ada@example.com", list_id: "L1", status: "subscribed" }], total_items: 1 }
      }
    }));
    const found = await run(tools({ fetch }), "mailchimp_search_members", { query: "ada@example.com" }) as { members: JsonObject[]; truncated: boolean };
    expect(found.members.map((m) => [m.id, m.listId])).toEqual([[MD5, "L1"], [MD5, "L2"]]);
    expect(found.truncated).toBe(false);
  });

  it("list_campaigns asks Mailchimp only for the projected campaign fields, the total and the links", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { campaigns: [], total_items: 0 } }));
    await run(tools({ fetch }), "mailchimp_list_campaigns");
    expect(requests[0]!.url.searchParams.get("fields")).toBe(
      "campaigns.id,campaigns.type,campaigns.status,campaigns.recipients.list_id,campaigns.settings.title,campaigns.settings.subject_line,campaigns.send_time,campaigns.emails_sent,campaigns.archive_url,total_items,_links"
    );
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.method === "POST" && request.url.pathname === "/3.0/campaigns") return { json: { id: "C9", status: "save", type: "regular" } };
      if (request.method === "PUT" && request.url.pathname === "/3.0/campaigns/C9/content") return { json: { html: "<p>Hi</p>" } };
      if (request.method === "PUT") return { json: { id: MD5, email_address: "ada@example.com", status: "pending", list_id: "L1" } };
      return { status: 204 };
    });
    const map = tools({ fetch });
    const upserted = await run(map, "mailchimp_upsert_member", { listId: "L1", email: EMAIL, mergeFields: { FNAME: "Ada" } }) as JsonObject;
    expect(upserted).toMatchObject({ id: MD5, status: "pending" });
    expect(requests[0]).toMatchObject({ method: "PUT", body: { email_address: EMAIL, status_if_new: "pending", merge_fields: { FNAME: "Ada" } } });
    expect(requests[0]!.url.pathname).toBe(`/3.0/lists/L1/members/${MD5}`);

    await run(map, "mailchimp_upsert_member", { listId: "L1", email: EMAIL, status: "subscribed" });
    expect(requests[1]!.body).toMatchObject({ status_if_new: "subscribed" });

    await run(map, "mailchimp_tag_member", { listId: "L1", email: EMAIL, tags: ["vip", "2024"] });
    expect(requests[2]).toMatchObject({ method: "POST", body: { tags: [{ name: "vip", status: "active" }, { name: "2024", status: "active" }] } });
    expect(requests[2]!.url.pathname).toBe(`/3.0/lists/L1/members/${MD5}/tags`);

    const draft = await run(map, "mailchimp_create_campaign_draft", { listId: "L1", subject: "Hello", fromName: "Acme", replyTo: "news@example.com", html: "<p>Hi</p>" }) as JsonObject;
    expect(draft).toMatchObject({ id: "C9" });
    expect(requests[3]).toMatchObject({ method: "POST", body: { type: "regular", recipients: { list_id: "L1" }, settings: { subject_line: "Hello", from_name: "Acme", reply_to: "news@example.com" } } });
    expect(requests[3]!.url.pathname).toBe("/3.0/campaigns");
    expect(requests[4]).toMatchObject({ method: "PUT", body: { html: "<p>Hi</p>" } });
    expect(requests[4]!.url.pathname).toBe("/3.0/campaigns/C9/content");
    expect(requests.some((r) => r.url.pathname.endsWith("/actions/send"))).toBe(false);

    await run(map, "mailchimp_send_campaign", { campaignId: "C9" });
    expect(requests[5]!.method).toBe("POST");
    expect(requests[5]!.url.pathname).toBe("/3.0/campaigns/C9/actions/send");

    await run(map, "mailchimp_archive_member", { listId: "L1", email: EMAIL });
    expect(requests[6]).toMatchObject({ method: "DELETE" });
    expect(requests[6]!.url.pathname).toBe(`/3.0/lists/L1/members/${MD5}`);
    expect(requests[6]!.body).toBeUndefined();
  });

  it("refuses an id or name that could change the request path, without calling Mailchimp", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const bad = ["../x", "L1/../../x", "L1?x=1", "L1#frag", "L 1", "L1%2f", "", "a".repeat(200), "L1\n", "L1/members"];
    for (const listId of bad) {
      await expect(run(map, "mailchimp_get_member", { listId, email: EMAIL }), listId).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "mailchimp_archive_member", { listId, email: EMAIL }), listId).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const campaignId of bad) {
      await expect(run(map, "mailchimp_send_campaign", { campaignId }), campaignId).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "mailchimp_get_campaign_report", { campaignId }), campaignId).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const email of ["", "not-an-email", "a@b@c", "a b@example.com", `${"a".repeat(300)}@example.com`, 5]) {
      await expect(run(map, "mailchimp_get_member", { listId: "L1", email: email as never }), String(email)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "mailchimp_search_members", { query: "x".repeat(5000) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "mailchimp_search_members", { query: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "mailchimp_tag_member", { listId: "L1", email: EMAIL, tags: [] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "mailchimp_tag_member", { listId: "L1", email: EMAIL, tags: ["x".repeat(500)] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "mailchimp_upsert_member", { listId: "L1", email: EMAIL, status: "bogus" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "mailchimp_create_campaign_draft", { listId: "L1", subject: "s", fromName: "n", replyTo: "nope", html: "<p/>" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "mailchimp_list_campaigns", { status: "bogus" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("uses the lowercase MD5 of the lowercased email as the member id", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: MD5 } }));
    await run(tools({ fetch }), "mailchimp_get_member", { listId: "L1", email: "  ADA@example.COM " });
    expect(requests[0]!.url.pathname).toBe(`/3.0/lists/L1/members/${MD5}`);
    expect(requests[0]!.url.pathname).not.toContain("@");
    expect(requests[0]!.url.href).not.toContain("example");
  });

  it("leaves a failed create_campaign_draft's partial draft named in the error", async () => {
    const { fetch } = fakeFetch((request) => request.method === "POST" ? { json: { id: "C9" } } : { status: 400, json: { title: "Invalid", detail: "secret detail" } });
    const error = await run(tools({ fetch }), "mailchimp_create_campaign_draft", { listId: "L1", subject: "s", fromName: "n", replyTo: "a@example.com", html: "<p/>" }).catch((e: unknown) => e) as MailchimpModule.MailchimpToolError;
    expect(error).toMatchObject({ code: "http_error", status: 400 });
    expect(error.message).toContain("C9");
    expect(error.message).not.toContain("secret detail");
  });
});

describe("errors", () => {
  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const { fetch } = fakeFetch(() => ({ status: 401, json: { type: "https://mailchimp.com/developer/marketing/docs/errors/", title: "API Key Invalid", status: 401, detail: `Your API key ${TOKEN} may be invalid`, instance: "abc" } }));
    const error = await run(tools({ fetch }), "mailchimp_search_members", { query: "ada@example.com" }).catch((e: unknown) => e) as MailchimpModule.MailchimpToolError;
    expect(error).toBeInstanceOf(mailchimp.MailchimpToolError);
    expect(error).toMatchObject({ code: "unauthorized", status: 401 });
    for (const secret of [TOKEN, "ada@example.com", "API Key Invalid", "may be invalid"]) {
      expect(error.message).not.toContain(secret);
      expect(JSON.stringify(error)).not.toContain(secret);
    }

    const codes: Array<[number, string]> = [[403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [400, "http_error"], [302, "http_error"]];
    for (const [status, code] of codes) {
      const { fetch: f } = fakeFetch(() => ({ status, json: { title: "Resource Not Found", detail: "nope" } }));
      await expect(run(tools({ fetch: f }), "mailchimp_get_campaign_report", { campaignId: "C1" }), String(status)).rejects.toMatchObject({ code, status });
    }
    const { fetch: html } = fakeFetch(() => ({ text: "<html>gateway</html>" }));
    await expect(run(tools({ fetch: html }), "mailchimp_list_audiences")).rejects.toMatchObject({ code: "invalid_response" });
    const { fetch: thrown } = fakeFetch();
    const boom: MailchimpFetch = async () => { throw new Error(`connect failed for ${TOKEN}`); };
    const failed = await run(tools({ fetch: boom }), "mailchimp_list_audiences").catch((e: unknown) => e) as MailchimpModule.MailchimpToolError;
    expect(failed).toMatchObject({ code: "http_error" });
    expect(failed.message).not.toContain(TOKEN);
    void thrown;
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "mailchimp_list_audiences", {}, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);

    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const pendingFetch: MailchimpFetch = (_url, init) => new Promise((_resolve, reject) => {
      seen = init.signal;
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: pendingFetch }), "mailchimp_list_audiences", {}, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
    expect(seen?.aborted).toBe(true);
  });

  it("aborts a request that outlives timeoutMs", async () => {
    vi.useFakeTimers();
    try {
      const deaf: MailchimpFetch = () => new Promise(() => {});
      const pending = run(tools({ fetch: deaf, timeoutMs: 50 }), "mailchimp_list_audiences").catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await pending).toMatchObject({ code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("in a run", () => {
  function sendModel() {
    return scriptedModel({ id: "mailchimp-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "mailchimp_send_campaign", arguments: { campaignId: "C1" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Mailchimp is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204 }));
    const model = sendModel();
    const output = await runAgent({ name: "Marketing", model: model.id, tools: mailchimp.createMailchimpTools({ token: TOKEN, serverPrefix: DC, fetch }) }, "Send campaign C1.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "mailchimp_send_campaign", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the send's critical risk, and calls Mailchimp only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204 }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = sendModel();
    const denied = await runAgent({ name: "Marketing", model: model.id, tools: mailchimp.createMailchimpTools({ token: TOKEN, serverPrefix: DC, fetch }) }, "Send campaign C1.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "mailchimp_send_campaign", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = sendModel();
    const approved = await runAgent({ name: "Marketing", model: model.id, tools: mailchimp.createMailchimpTools({ token: TOKEN, serverPrefix: DC, fetch }) }, "Send campaign C1.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.pathname).toBe("/3.0/campaigns/C1/actions/send");
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });
});
