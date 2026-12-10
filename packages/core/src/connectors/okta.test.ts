import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as OktaModule from "./okta.js";
import type { OktaFetch, OktaToolName, OktaToolsOptions } from "./okta.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let okta: typeof OktaModule;
beforeEach(async () => {
  okta ??= await import("./okta.js");
});

const TOKEN = "fixture-okta-token";
const ORG = "acme";
const ORIGIN = "https://acme.okta.com";
const USER_ID = "00ub0oNGTSWTBKOLGLNR";
const OTHER_USER_ID = "00u1dnq5S0CfjlkpABCD";
const GROUP_ID = "00g1emaKYZTWRYYRRTSK";
const APP_ID = "0oafxqCAJWWGELFTYASJ";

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

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: OktaFetch = async (url, init) => {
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
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? (answer.json === undefined ? "" : JSON.stringify(answer.json));
    const headers = answer.headers ?? {};
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      text: async () => text
    };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<OktaToolsOptions> & { fetch: OktaFetch }): Map<string, ToolDefinition> {
  return new Map(okta.createOktaTools({ org: ORG, apiToken: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: OktaToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: OktaToolName[] = ["okta_search_users", "okta_get_user", "okta_list_groups", "okta_list_group_members", "okta_list_app_users"];
const WRITE_TOOLS: OktaToolName[] = ["okta_create_user", "okta_add_user_to_group"];
const DELETE_TOOLS: OktaToolName[] = ["okta_remove_user_from_group", "okta_deactivate_user"];

const USER = {
  id: USER_ID, status: "ACTIVE", created: "2026-01-01T00:00:00.000Z", activated: "2026-01-01T00:01:00.000Z",
  statusChanged: "2026-01-02T00:00:00.000Z", lastLogin: "2026-02-01T00:00:00.000Z", lastUpdated: "2026-02-02T00:00:00.000Z",
  passwordChanged: "2026-01-01T00:00:00.000Z", type: { id: "oty1" },
  profile: {
    login: "jane@example.com", email: "jane@example.com", firstName: "Jane", lastName: "Doe", displayName: "Jane Doe",
    title: "Engineer", department: "R&D", mobilePhone: "555-0100", secondEmail: "jd@example.net"
  },
  credentials: { password: {}, provider: { type: "OKTA", name: "OKTA" } },
  _links: { self: { href: `${ORIGIN}/api/v1/users/${USER_ID}` } },
  _embedded: { secret: "do-not-return" }
};

const GROUP = {
  id: GROUP_ID, type: "OKTA_GROUP", created: "2026-01-01T00:00:00.000Z", lastUpdated: "2026-01-02T00:00:00.000Z",
  lastMembershipUpdated: "2026-01-03T00:00:00.000Z", objectClass: ["okta:user_group"],
  profile: { name: "Engineering", description: "All engineers" }, _links: { users: { href: "x" } }
};

const APP_USER = {
  id: USER_ID, scope: "USER", status: "ACTIVE", syncState: "SYNCHRONIZED", created: "2026-01-01T00:00:00.000Z",
  lastUpdated: "2026-01-02T00:00:00.000Z", statusChanged: "2026-01-02T00:00:00.000Z", credentials: { userName: "jane@example.com", password: {} },
  profile: { secretAttr: "do-not-return" }, _links: {}
};

describe("createOktaTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => okta.createOktaTools({ org: ORG })).toThrow(TypeError);
    expect(() => okta.createOktaTools({ org: ORG, apiToken: TOKEN, accessToken: TOKEN })).toThrow(/exactly one/);
    expect(() => okta.createOktaTools({ org: ORG, apiToken: TOKEN, getAccessToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => okta.createOktaTools({ org: ORG, accessToken: TOKEN, getAccessToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => okta.createOktaTools({ org: ORG, apiToken: "" })).toThrow(TypeError);
    expect(() => okta.createOktaTools({ org: ORG, apiToken: 42 as unknown as string })).toThrow(TypeError);
    expect(() => okta.createOktaTools({ org: ORG, apiToken: "has space" })).toThrow(TypeError);
    expect(() => okta.createOktaTools({ org: ORG, getAccessToken: "nope" as unknown as () => string })).toThrow(TypeError);
    expect(() => okta.createOktaTools(undefined as unknown as OktaToolsOptions)).toThrow(TypeError);
    for (const bad of [{ maxResults: 100_000 }, { maxResults: 0 }, { maxPages: 0 }, { org: `${TOKEN}-admin` }, { domain: `${TOKEN}.example` }]) {
      try {
        okta.createOktaTools({ org: ORG, apiToken: TOKEN, ...bad } as OktaToolsOptions);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(TOKEN);
      }
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const bad of ["false", "true", 0, 1, null, {}]) {
        expect(() => okta.createOktaTools({ org: ORG, apiToken: TOKEN, [key]: bad } as unknown as OktaToolsOptions)).toThrow(TypeError);
      }
      expect(() => okta.createOktaTools({ org: ORG, apiToken: TOKEN, [key]: true })).not.toThrow();
      expect(() => okta.createOktaTools({ org: ORG, apiToken: TOKEN, [key]: false })).not.toThrow();
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity, 2_147_483_648, "5", null]) {
      expect(() => okta.createOktaTools({ org: ORG, apiToken: TOKEN, timeoutMs: bad } as unknown as OktaToolsOptions)).toThrow(TypeError);
    }
    expect(() => okta.createOktaTools({ org: ORG, apiToken: TOKEN, timeoutMs: 1 })).not.toThrow();
    expect(() => okta.createOktaTools({ org: ORG, apiToken: TOKEN, timeoutMs: 2_147_483_647 })).not.toThrow();
    expect(okta.OKTA_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(okta.OKTA_MAX_RESULTS).toBeGreaterThan(0);
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(map.get(name)!.annotations?.destructive).toBeUndefined();
      expect(map.get(name)!.annotations?.auth?.length).toBe(1);
      expect(map.get(name)!.annotations?.dataClasses?.length).toBeGreaterThan(0);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(["high", "critical"]).toContain(annotations.risk);
      expect(annotations.approval?.mode).not.toBe("never");
      expect(annotations.readOnly).toBeUndefined();
    }
    expect(map.get("okta_create_user")!.annotations?.risk).toBe("high");
    for (const name of ["okta_add_user_to_group", "okta_remove_user_from_group", "okta_deactivate_user"] as const) {
      expect(map.get(name)!.annotations?.risk).toBe("critical");
    }
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    await run(tools({ fetch }), "okta_search_users", { email: "jane@example.com" });
    await run(tools({ fetch, apiToken: undefined, accessToken: "fixture-okta-access" } as Partial<OktaToolsOptions> & { fetch: OktaFetch }), "okta_list_groups");
    await run(tools({ fetch, org: "beta", domain: "oktapreview.com" }), "okta_list_groups");
    await run(tools({ fetch, org: "gamma", domain: "okta-emea.com" }), "okta_list_groups");
    expect(requests).toHaveLength(4);
    expect(requests[0]!.url.origin).toBe(ORIGIN);
    expect(requests[0]!.url.pathname).toBe("/api/v1/users");
    expect(requests[0]!.headers.Authorization).toBe(`SSWS ${TOKEN}`);
    expect(requests[0]!.headers.Accept).toBe("application/json");
    expect(requests[0]!.redirect).toBe("manual");
    expect(requests[1]!.headers.Authorization).toBe("Bearer fixture-okta-access");
    expect(requests[2]!.url.origin).toBe("https://beta.oktapreview.com");
    expect(requests[3]!.url.origin).toBe("https://gamma.okta-emea.com");
    for (const request of requests) {
      expect(request.rawUrl).not.toContain(TOKEN);
      expect(request.rawUrl).not.toContain("fixture-okta-access");
      expect(Object.keys(request.headers).sort()).toEqual(["Accept", "Authorization"]);
    }
    const write = fakeFetch(() => ({ json: { id: USER_ID, status: "STAGED", profile: {} } }));
    await run(tools({ fetch: write.fetch }), "okta_create_user", { firstName: "Jane", lastName: "Doe", email: "jane@example.com" });
    expect(write.requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(JSON.stringify(write.requests[0]!.body)).not.toContain(TOKEN);
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const page = (n: number) => [{ id: `00u${String(n).padStart(17, "0")}`, status: "ACTIVE", profile: { login: `u${n}@example.com` } }];
    const next = (n: number) => `<${ORIGIN}/api/v1/groups/${GROUP_ID}/users?after=c${n}&limit=1>; rel="next"`;
    const self = `<${ORIGIN}/api/v1/groups/${GROUP_ID}/users?limit=1>; rel="self"`;
    // One record per page; the model asks for 5, the tool follows the API's link header.
    const paged = fakeFetch((_request, index) => ({ json: page(index + 1), headers: { link: `${self}, ${next(index + 1)}` } }));
    const result = await run(tools({ fetch: paged.fetch, maxPages: 3 }), "okta_list_group_members", { groupId: GROUP_ID, limit: 5 }) as { items: unknown[]; truncated: boolean; nextPage?: string };
    expect(paged.requests).toHaveLength(3);
    expect(result.items).toHaveLength(3);
    expect(result.truncated).toBe(true);
    expect(result.nextPage).toBe(`${ORIGIN}/api/v1/groups/${GROUP_ID}/users?after=c3&limit=1`);
    // The followed page is rebuilt with the records the call still needs, not the link's own limit.
    expect(paged.requests[1]!.rawUrl).toBe(`${ORIGIN}/api/v1/groups/${GROUP_ID}/users?after=c1&limit=4`);

    const capped = fakeFetch((_request, index) => ({ json: [page(index + 1)[0], page(index + 11)[0]], headers: { link: next(index + 1) } }));
    const two = await run(tools({ fetch: capped.fetch, maxResults: 3 }), "okta_list_group_members", { groupId: GROUP_ID, limit: 10 }) as { items: unknown[]; truncated: boolean };
    expect(two.items).toHaveLength(3);
    expect(two.truncated).toBe(true);
    expect(capped.requests).toHaveLength(2);

    const last = fakeFetch(() => ({ json: page(1) }));
    const done = await run(tools({ fetch: last.fetch }), "okta_list_group_members", { groupId: GROUP_ID }) as { items: unknown[]; truncated: boolean; nextPage?: string };
    expect(done.truncated).toBe(false);
    expect(done.nextPage).toBeUndefined();
    expect(last.requests).toHaveLength(1);
    expect(last.requests[0]!.url.searchParams.get("limit")).toBe("20");
  });

  it("keeps a list continuable when a cursor or next link carries a larger or no limit, or a short page comes before a full one", async () => {
    const row = (n: number) => ({ id: `00u${String(n).padStart(17, "0")}`, status: "ACTIVE", profile: { login: `u${n}@example.com` } });
    const link = `${ORIGIN}/api/v1/groups/${GROUP_ID}/users?after=c9&limit=20`;
    // The stand-in sizes each page from the request's limit, as Okta does, with Okta's larger default when it has none.
    const sized = (request: Recorded, rows?: number) => {
      const count = rows ?? Number(request.url.searchParams.get("limit") ?? "200");
      return { json: Array.from({ length: count }, (_, n) => row(n + 1)), headers: { link: `<${link}>; rel="next"` } };
    };
    for (const cursor of [`${ORIGIN}/api/v1/groups/${GROUP_ID}/users?after=c2&limit=20`, `${ORIGIN}/api/v1/groups/${GROUP_ID}/users?after=c2`]) {
      const { fetch, requests } = fakeFetch((request) => sized(request));
      const result = await run(tools({ fetch }), "okta_list_group_members", { groupId: GROUP_ID, limit: 5, cursor }) as { items: unknown[]; truncated: boolean; nextPage?: string };
      expect(requests).toHaveLength(1);
      expect(requests[0]!.url.searchParams.get("after")).toBe("c2");
      expect(requests[0]!.url.searchParams.get("limit")).toBe("5");
      expect(result.items).toHaveLength(5);
      expect(result.truncated).toBe(true);
      expect(result.nextPage).toBe(link);
    }
    const short = fakeFetch((request, index) => sized(request, index === 0 ? 2 : undefined));
    const result = await run(tools({ fetch: short.fetch }), "okta_list_group_members", { groupId: GROUP_ID, limit: 5 }) as { items: unknown[]; truncated: boolean; nextPage?: string };
    expect(short.requests).toHaveLength(2);
    expect(short.requests[1]!.url.searchParams.get("limit")).toBe("3");
    expect(result.items).toHaveLength(5);
    expect(result.nextPage).toBe(link);
  });

  it("refuses a body read through the text fallback whose bytes pass the cap while its characters fit", async () => {
    const wide = "é".repeat(1_100_000);
    const { fetch } = fakeFetch(() => ({ json: { ...USER, profile: { ...USER.profile, displayName: wide } } }));
    await expect(run(tools({ fetch }), "okta_get_user", { userId: USER_ID })).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("refuses a next page link on another origin", async () => {
    for (const link of [
      "https://evil.example/api/v1/users?after=c1",
      "https://acme.okta.com.evil.example/api/v1/users?after=c1",
      "http://acme.okta.com/api/v1/users?after=c1",
      "https://user:pw@acme.okta.com/api/v1/users?after=c1",
      "https://acme.okta.com:8443/api/v1/users?after=c1",
      "https://acme.okta.com/api/v1/groups?after=c1"
    ]) {
      const { fetch, requests } = fakeFetch(() => ({ json: [USER], headers: { link: `<${link}>; rel="next"` } }));
      await expect(run(tools({ fetch }), "okta_search_users", { limit: 1 })).rejects.toMatchObject({ code: "invalid_response" });
      expect(requests).toHaveLength(1);
    }
  });

  it("read tools project compact JSON", async () => {
    const users = fakeFetch(() => ({ json: [USER] }));
    const found = await run(tools({ fetch: users.fetch }), "okta_search_users", {}) as { items: JsonObject[] };
    expect(found.items).toEqual([{
      id: USER_ID, status: "ACTIVE", created: USER.created, lastLogin: USER.lastLogin,
      profile: { login: "jane@example.com", email: "jane@example.com", firstName: "Jane", lastName: "Doe" }
    }]);

    const one = fakeFetch(() => ({ json: USER }));
    const user = await run(tools({ fetch: one.fetch }), "okta_get_user", { userId: USER_ID }) as JsonObject;
    expect(user).toEqual({
      id: USER_ID, status: "ACTIVE", created: USER.created, activated: USER.activated, statusChanged: USER.statusChanged,
      lastLogin: USER.lastLogin, lastUpdated: USER.lastUpdated,
      profile: {
        login: "jane@example.com", email: "jane@example.com", firstName: "Jane", lastName: "Doe", displayName: "Jane Doe",
        title: "Engineer", department: "R&D"
      }
    });
    expect(JSON.stringify(user)).not.toMatch(/credentials|_links|_embedded|do-not-return|mobilePhone|secondEmail/);
    expect(one.requests[0]!.url.pathname).toBe(`/api/v1/users/${USER_ID}`);

    const groups = fakeFetch(() => ({ json: [GROUP] }));
    const listed = await run(tools({ fetch: groups.fetch }), "okta_list_groups", {}) as { items: JsonObject[] };
    expect(listed.items).toEqual([{
      id: GROUP_ID, type: "OKTA_GROUP", created: GROUP.created, lastMembershipUpdated: GROUP.lastMembershipUpdated,
      profile: { name: "Engineering", description: "All engineers" }
    }]);

    const members = fakeFetch(() => ({ json: [USER] }));
    const inGroup = await run(tools({ fetch: members.fetch }), "okta_list_group_members", { groupId: GROUP_ID }) as { items: JsonObject[] };
    expect(inGroup.items[0]).toMatchObject({ id: USER_ID, profile: { email: "jane@example.com" } });
    expect(members.requests[0]!.url.pathname).toBe(`/api/v1/groups/${GROUP_ID}/users`);

    const apps = fakeFetch(() => ({ json: [APP_USER] }));
    const assigned = await run(tools({ fetch: apps.fetch }), "okta_list_app_users", { appId: APP_ID }) as { items: JsonObject[] };
    expect(assigned.items).toEqual([{
      id: USER_ID, scope: "USER", status: "ACTIVE", syncState: "SYNCHRONIZED", created: APP_USER.created, lastUpdated: APP_USER.lastUpdated,
      credentials: { userName: "jane@example.com" }
    }]);
    expect(apps.requests[0]!.url.pathname).toBe(`/api/v1/apps/${APP_ID}/users`);
    for (const request of [...members.requests, ...apps.requests]) {
      expect([...request.url.searchParams.keys()]).toEqual(["limit"]);
    }
  });

  it("write tools send the right method, path and JSON body", async () => {
    const created = fakeFetch(() => ({ status: 200, json: { ...USER, status: "STAGED" } }));
    const result = await run(tools({ fetch: created.fetch }), "okta_create_user", { firstName: "Jane", lastName: "Doe", email: "jane@example.com" }) as JsonObject;
    expect(created.requests[0]).toMatchObject({ method: "POST", body: { profile: { firstName: "Jane", lastName: "Doe", email: "jane@example.com", login: "jane@example.com" } } });
    expect(created.requests[0]!.url.pathname).toBe("/api/v1/users");
    expect(created.requests[0]!.url.search).toBe("?activate=false");
    expect(Object.keys(created.requests[0]!.body as object)).toEqual(["profile"]);
    expect(result).toEqual({ id: USER_ID, status: "STAGED", created: USER.created, profile: { login: "jane@example.com", email: "jane@example.com" } });
    await run(tools({ fetch: created.fetch }), "okta_create_user", { firstName: "Jane", lastName: "Doe", email: "jane@example.com", login: "jdoe@example.com" });
    expect(created.requests[1]!.body).toEqual({ profile: { firstName: "Jane", lastName: "Doe", email: "jane@example.com", login: "jdoe@example.com" } });

    const added = fakeFetch(() => ({ status: 204 }));
    expect(await run(tools({ fetch: added.fetch }), "okta_add_user_to_group", { groupId: GROUP_ID, userId: USER_ID })).toEqual({ groupId: GROUP_ID, userId: USER_ID, added: true });
    expect(added.requests[0]).toMatchObject({ method: "PUT", body: undefined });
    expect(added.requests[0]!.url.pathname).toBe(`/api/v1/groups/${GROUP_ID}/users/${USER_ID}`);
    expect(added.requests[0]!.url.search).toBe("");

    const removed = fakeFetch(() => ({ status: 204 }));
    expect(await run(tools({ fetch: removed.fetch }), "okta_remove_user_from_group", { groupId: GROUP_ID, userId: USER_ID })).toEqual({ groupId: GROUP_ID, userId: USER_ID, removed: true });
    expect(removed.requests[0]).toMatchObject({ method: "DELETE" });
    expect(removed.requests[0]!.url.pathname).toBe(`/api/v1/groups/${GROUP_ID}/users/${USER_ID}`);

    const deactivated = fakeFetch(() => ({ status: 200, json: {} }));
    expect(await run(tools({ fetch: deactivated.fetch }), "okta_deactivate_user", { userId: USER_ID })).toEqual({ userId: USER_ID, deactivated: true });
    expect(deactivated.requests[0]).toMatchObject({ method: "POST", body: undefined });
    expect(deactivated.requests[0]!.url.pathname).toBe(`/api/v1/users/${USER_ID}/lifecycle/deactivate`);
    expect(deactivated.requests[0]!.url.search).toBe("?sendEmail=false");
    expect(deactivated.requests[0]!.headers.Prefer).toBeUndefined();
  });

  it("refuses an id or name that could change the request path, without calling Okta", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: {} }));
    const map = tools({ fetch });
    const badIds = [
      "", "me", "jane@example.com", "jane", `${USER_ID}/lifecycle`, `${USER_ID}%2F..`, "../groups", `${USER_ID.slice(0, 19)}`, `${USER_ID}0`,
      `${USER_ID.slice(0, 19)}.`, `${USER_ID.slice(0, 19)}%`, `${GROUP_ID}`, `${APP_ID}`, "00u".padEnd(21, "a"), 42, null, {}, "x".repeat(10_000)
    ];
    for (const bad of badIds) {
      await expect(run(map, "okta_get_user", { userId: bad as string })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "okta_deactivate_user", { userId: bad as string })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "okta_list_group_members", { groupId: USER_ID })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "okta_list_app_users", { appId: GROUP_ID })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "okta_add_user_to_group", { groupId: GROUP_ID, userId: GROUP_ID })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "okta_add_user_to_group", { groupId: USER_ID, userId: USER_ID })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "okta_remove_user_from_group", { groupId: `${GROUP_ID}/users`, userId: USER_ID })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "okta_create_user", { firstName: "", lastName: "Doe", email: "a@b.example" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "okta_create_user", { firstName: "A".repeat(101), lastName: "Doe", email: "a@b.example" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "okta_create_user", { firstName: "Jane", lastName: "Doe", email: `${"a".repeat(250)}@b.example` })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "okta_create_user", { firstName: "Jane\n", lastName: "Doe", email: "a@b.example" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "okta_create_user", { lastName: "Doe", email: "a@b.example" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "okta_search_users", { limit: 51 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "okta_search_users", { limit: 0 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "okta_list_groups", { limit: 1.5 })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const body = { errorCode: "E0000007", errorSummary: `Not found: Resource not found: ${TOKEN} (User)`, errorLink: "E0000007", errorId: "oaeSecret", errorCauses: [{ errorSummary: "leak" }] };
    const cases: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [400, "http_error"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => ({
        status, json: body, headers: { "x-rate-limit-limit": "600", "x-rate-limit-remaining": "0", "x-rate-limit-reset": "1700000000" }
      }));
      const error = await run(tools({ fetch }), "okta_get_user", { userId: USER_ID }).catch((e: unknown) => e) as InstanceType<typeof OktaModule.OktaToolError>;
      expect(error).toBeInstanceOf(okta.OktaToolError);
      expect(error).toMatchObject({ code, status, oktaCode: "E0000007" });
      const shown = `${error.message} ${JSON.stringify(error)}`;
      for (const secret of [TOKEN, "Resource not found", "oaeSecret", "leak", "600", "1700000000", USER_ID]) expect(shown).not.toContain(secret);
    }
    for (const bad of ["E000007", "E00000071", "e0000007", "E000000x", "E0000007\n", "", 7]) {
      const { fetch } = fakeFetch(() => ({ status: 400, json: { errorCode: bad } }));
      const error = await run(tools({ fetch }), "okta_get_user", { userId: USER_ID }).catch((e: unknown) => e) as InstanceType<typeof OktaModule.OktaToolError>;
      expect(error.oktaCode).toBeUndefined();
    }
    const html = fakeFetch(() => ({ status: 502, text: "<html>bad gateway</html>" }));
    await expect(run(tools({ fetch: html.fetch }), "okta_get_user", { userId: USER_ID })).rejects.toMatchObject({ code: "http_error", status: 502 });
    const notJson = fakeFetch(() => ({ status: 200, text: "<html></html>" }));
    await expect(run(tools({ fetch: notJson.fetch }), "okta_get_user", { userId: USER_ID })).rejects.toMatchObject({ code: "invalid_response" });
    const notList = fakeFetch(() => ({ json: { users: [] } }));
    await expect(run(tools({ fetch: notList.fetch }), "okta_list_groups")).rejects.toMatchObject({ code: "invalid_response" });
    const broken = okta.createOktaTools({ org: ORG, apiToken: TOKEN, fetch: async () => { throw new Error(`socket ${TOKEN} closed`); } });
    const failure = await broken.find((tool) => tool.name === "okta_get_user")!.execute({ userId: USER_ID }, CONTEXT).catch((e: unknown) => e);
    expect(failure).toMatchObject({ code: "http_error" });
    expect(String(failure)).not.toContain(TOKEN);
  });

  it("asks the credential getter on every call", async () => {
    let calls = 0;
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    const map = new Map(okta.createOktaTools({ org: ORG, fetch, getAccessToken: async () => `fixture-token-${++calls}` }).map((tool) => [tool.name, tool]));
    await run(map, "okta_list_groups");
    await run(map, "okta_list_groups");
    expect(calls).toBe(2);
    expect(requests.map((request) => request.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);

    const sswsCalls = fakeFetch(() => ({ json: [] }));
    const ssws = new Map(okta.createOktaTools({ org: ORG, fetch: sswsCalls.fetch, getApiToken: () => "fixture-okta-token-b" }).map((tool) => [tool.name, tool]));
    await run(ssws, "okta_list_groups");
    expect(sswsCalls.requests[0]!.headers.Authorization).toBe("SSWS fixture-okta-token-b");

    for (const getter of [async () => { throw new Error(`leak ${TOKEN}`); }, () => "", () => 5 as unknown as string, () => "bad token"]) {
      const unreachable = fakeFetch();
      const failing = new Map(okta.createOktaTools({ org: ORG, fetch: unreachable.fetch, getAccessToken: getter }).map((tool) => [tool.name, tool]));
      const error = await run(failing, "okta_list_groups").catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "credential_unavailable" });
      expect(String(error)).not.toContain(TOKEN);
      expect(unreachable.requests).toHaveLength(0);
    }
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const baseOptions = Object.create({ org: "evil", apiToken: "inherited-token", domain: "oktapreview.com", readOnly: true, allowDelete: false, maxResults: 1 }) as OktaToolsOptions;
    expect(() => okta.createOktaTools(baseOptions)).toThrow(TypeError);
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    const own = Object.assign(Object.create({ readOnly: true, allowDelete: false, domain: "oktapreview.com" }) as object, { org: ORG, apiToken: TOKEN, fetch }) as OktaToolsOptions;
    const map = new Map(okta.createOktaTools(own).map((tool) => [tool.name, tool]));
    expect([...map.keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    const input = Object.create({ email: "inherited@example.com", limit: 50, status: "LOCKED_OUT" }) as JsonObject;
    await run(map, "okta_search_users", input);
    expect(requests[0]!.url.origin).toBe(ORIGIN);
    expect(requests[0]!.url.searchParams.has("search")).toBe(false);
    expect(requests[0]!.url.searchParams.get("limit")).toBe("20");
    await expect(run(map, "okta_get_user", Object.create({ userId: USER_ID }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "okta_create_user", Object.create({ firstName: "a", lastName: "b", email: "c@d.example" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(1);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "okta_list_groups", {}, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);

    let seen: AbortSignal | undefined;
    const controller = new AbortController();
    const hanging: OktaFetch = (_url, init) => {
      seen = init.signal;
      return new Promise(() => undefined);
    };
    const pending = run(tools({ fetch: hanging }), "okta_list_groups", {}, { signal: controller.signal } as unknown as ToolExecutionContext);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    expect(seen?.aborted).toBe(true);

    const slow = run(tools({ fetch: hanging, timeoutMs: 20 }), "okta_list_groups");
    await expect(slow).rejects.toMatchObject({ code: "timeout" });
  });
});

describe("okta", () => {
  it("okta refuses an org label ending in -admin, a custom domain or a host outside okta.com, oktapreview.com and okta-emea.com", () => {
    const { fetch } = fakeFetch();
    for (const org of ["acme-admin", "-acme", "acme-", "Acme", "ac me", "acme.evil", "acme/evil", "acme@evil", "acme:443", "", "a".repeat(64), "acme_x", "acmé", 5, null, "acme.okta.com", "https://acme.okta.com"]) {
      expect(() => okta.createOktaTools({ org: org as string, apiToken: TOKEN, fetch })).toThrow(TypeError);
    }
    for (const domain of ["okta-gov.com", "okta.mil", "example.com", "okta.com.evil.example", "evil.okta.com", "OKTA.COM", "okta.com/", ".okta.com", "login.acme.com", "", 5, null]) {
      expect(() => okta.createOktaTools({ org: ORG, apiToken: TOKEN, domain: domain as string, fetch })).toThrow(TypeError);
    }
    for (const domain of ["okta.com", "oktapreview.com", "okta-emea.com"]) {
      expect(() => okta.createOktaTools({ org: ORG, apiToken: TOKEN, domain, fetch })).not.toThrow();
    }
    for (const org of ["a", "acme", "acme-eu", "a1-b2", "a".repeat(63), "adminx", "admin"]) {
      expect(() => okta.createOktaTools({ org, apiToken: TOKEN, fetch })).not.toThrow();
    }
    expect(() => okta.createOktaTools({ apiToken: TOKEN, fetch } as unknown as OktaToolsOptions)).toThrow(TypeError);
  });

  it("okta search_users builds search from structured fields and refuses quote, backslash, parenthesis and control characters", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    const map = tools({ fetch });
    await run(map, "okta_search_users", { status: "ACTIVE", email: "jane@example.com", login: "jdoe@example.com", firstName: "Ja", lastName: "Do", limit: 7 });
    expect(requests[0]!.url.searchParams.get("search")).toBe(
      'status eq "ACTIVE" and profile.email eq "jane@example.com" and profile.login eq "jdoe@example.com" and profile.firstName sw "Ja" and profile.lastName sw "Do"'
    );
    expect(requests[0]!.url.searchParams.get("limit")).toBe("7");
    expect([...requests[0]!.url.searchParams.keys()].sort()).toEqual(["limit", "search"]);
    await run(map, "okta_search_users", { lastName: "O'Neil" });
    expect(requests[1]!.url.searchParams.get("search")).toBe(`profile.lastName sw "O'Neil"`);
    await run(map, "okta_search_users", {});
    expect(requests[2]!.url.searchParams.has("search")).toBe(false);

    for (const bad of ['a"b', "a\\b", "a(b", "a)b", "a\nb", "a\tb", "a\u0000b", "a\u007fb", "", "x".repeat(255)]) {
      await expect(run(map, "okta_search_users", { email: bad })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "okta_search_users", { login: bad })).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const bad of ['a"b', "a\\b", "a(b", "a)b", "a\nb", "", "x".repeat(101)]) {
      await expect(run(map, "okta_search_users", { firstName: bad })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "okta_search_users", { lastName: bad })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "okta_list_groups", { nameStartsWith: bad })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "okta_search_users", { status: "ACTIVE or true" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "okta_search_users", { status: "active" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "okta_list_groups", { type: "ADMIN" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(3);
    // No raw search, filter or q reaches the API.
    await run(map, "okta_search_users", { search: 'profile.email pr', filter: "x", q: "y" } as JsonObject);
    expect([...requests[3]!.url.searchParams.keys()]).toEqual(["limit"]);
    expect(map.get("okta_search_users")!.inputSchema).toMatchObject({ additionalProperties: false });

    for (const status of ["STAGED", "PROVISIONED", "ACTIVE", "RECOVERY", "PASSWORD_EXPIRED", "LOCKED_OUT", "SUSPENDED", "DEPROVISIONED"]) {
      await run(map, "okta_search_users", { status });
    }
    expect(requests).toHaveLength(12);

    const groups = fakeFetch(() => ({ json: [] }));
    await run(tools({ fetch: groups.fetch }), "okta_list_groups", { nameStartsWith: "Eng", type: "OKTA_GROUP" });
    expect(groups.requests[0]!.url.searchParams.get("search")).toBe('profile.name sw "Eng" and type eq "OKTA_GROUP"');
    await run(tools({ fetch: groups.fetch }), "okta_list_groups", {});
    expect(groups.requests[1]!.url.searchParams.has("search")).toBe(false);
    expect(groups.requests[1]!.url.searchParams.has("q")).toBe(false);
  });

  it("okta follows a next link only on the pinned org origin and the tool's own path with only after, a capped limit and the tool's rebuilt search in its query, refuses a cursor carrying filter, q, expand or a foreign search, and refuses a login in place of a user id", async () => {
    const search = 'profile.email eq "jane@example.com"';
    const encoded = encodeURIComponent(search);
    const { fetch, requests } = fakeFetch((request) => ({
      json: [USER],
      headers: request.url.pathname === "/api/v1/users" && request.url.searchParams.has("search")
        ? { link: `<${ORIGIN}/api/v1/users?after=c2&limit=20&search=${encoded}>; rel="next"` }
        : {}
    }));
    const map = tools({ fetch });
    const first = await run(map, "okta_search_users", { email: "jane@example.com", limit: 1 }) as { nextPage?: string };
    expect(first.nextPage).toBe(`${ORIGIN}/api/v1/users?after=c2&limit=20&search=${encoded}`);
    // The cursor is checked, then rebuilt on the pinned base with its after, the call's own search and the call's limit.
    await run(map, "okta_search_users", { email: "jane@example.com", limit: 1, cursor: first.nextPage });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.rawUrl).toBe(`${ORIGIN}/api/v1/users?after=c2&limit=1&search=${encoded}`);
    expect(requests[1]!.headers.Authorization).toBe(`SSWS ${TOKEN}`);

    const good = `${ORIGIN}/api/v1/users?after=c2&limit=20`;
    await run(map, "okta_list_groups", { cursor: `${ORIGIN}/api/v1/groups?after=c2&limit=50` });
    await run(map, "okta_list_group_members", { groupId: GROUP_ID, cursor: `${ORIGIN}/api/v1/groups/${GROUP_ID}/users?after=c2` });
    await run(map, "okta_list_app_users", { appId: APP_ID, cursor: `${ORIGIN}/api/v1/apps/${APP_ID}/users?after=c2&limit=1` });
    await run(map, "okta_search_users", { cursor: good });
    expect(requests).toHaveLength(6);

    const refusedCursors: Array<[string, JsonObject, string]> = [
      ["okta_search_users", { cursor: "https://evil.example/api/v1/users?after=c2" }, "other host"],
      ["okta_search_users", { cursor: `${ORIGIN}/api/v1/users/${USER_ID}?after=c2` }, "other path"],
      ["okta_search_users", { cursor: `${ORIGIN}/api/v1/groups?after=c2` }, "other tool's path"],
      ["okta_search_users", { cursor: `${ORIGIN}/api/v1/users?after=c2&filter=status%20eq%20%22ACTIVE%22` }, "filter"],
      ["okta_search_users", { cursor: `${ORIGIN}/api/v1/users?after=c2&q=jane` }, "q"],
      ["okta_search_users", { cursor: `${ORIGIN}/api/v1/users?after=c2&expand=blocks` }, "expand"],
      ["okta_search_users", { cursor: `${ORIGIN}/api/v1/users?after=c2&fields=id` }, "fields"],
      ["okta_search_users", { cursor: `${ORIGIN}/api/v1/users?after=c2&sortBy=id` }, "sortBy"],
      ["okta_search_users", { cursor: `${ORIGIN}/api/v1/users?after=c2&after=c3` }, "repeated after"],
      ["okta_search_users", { cursor: `${ORIGIN}/api/v1/users?after=c2&limit=1&limit=2` }, "repeated limit"],
      ["okta_search_users", { cursor: `${ORIGIN}/api/v1/users?limit=20` }, "no after"],
      ["okta_search_users", { cursor: `${ORIGIN}/api/v1/users?after=c2&limit=51` }, "limit over 50"],
      ["okta_search_users", { cursor: `${ORIGIN}/api/v1/users?after=c2&limit=0` }, "limit zero"],
      ["okta_search_users", { cursor: `${ORIGIN}/api/v1/users?after=c2&limit=abc` }, "limit not a number"],
      ["okta_search_users", { cursor: `${ORIGIN}/api/v1/users?after=c2&search=${encoded}` }, "search the call did not build"],
      ["okta_search_users", { email: "jane@example.com", cursor: `${ORIGIN}/api/v1/users?after=c2&search=${encodeURIComponent('profile.email eq "other@example.com"')}` }, "foreign search"],
      ["okta_search_users", { email: "jane@example.com", cursor: `${ORIGIN}/api/v1/users?after=c2` }, "search missing from the cursor"],
      ["okta_search_users", { email: "jane@example.com", cursor: `${ORIGIN}/api/v1/users?after=c2&search=${encoded}&search=${encoded}` }, "repeated search"],
      ["okta_list_group_members", { groupId: GROUP_ID, cursor: `${ORIGIN}/api/v1/groups/${GROUP_ID}/users?after=c2&search=x` }, "search on a tool that sends none"],
      ["okta_list_group_members", { groupId: GROUP_ID, cursor: `${ORIGIN}/api/v1/groups/${OTHER_USER_ID.replace("00u", "00g")}/users?after=c2` }, "other group"],
      ["okta_list_app_users", { appId: APP_ID, cursor: `${ORIGIN}/api/v1/apps/${APP_ID}/users?after=c2&expand=user` }, "expand"],
      ["okta_list_groups", { cursor: `${ORIGIN}/api/v1/groups?after=c2&q=eng` }, "q on groups"],
      ["okta_list_groups", { cursor: "not a url" }, "not a url"],
      ["okta_list_groups", { cursor: `${ORIGIN}/api/v1/groups?after=c2#frag` }, "fragment"],
      ["okta_list_groups", { cursor: `https://user:pw@acme.okta.com/api/v1/groups?after=c2` }, "credentials in the url"],
      ["okta_list_groups", { cursor: `${ORIGIN}/api/v1/groups?after=%E0%A4%A` }, "bad escape"],
      ["okta_list_groups", { cursor: 5 as unknown as string }, "not a string"],
      ["okta_list_groups", { cursor: `${ORIGIN}/api/v1/groups?after=${"x".repeat(5000)}` }, "too long"]
    ];
    for (const [name, input] of refusedCursors) {
      await expect(run(map, name as OktaToolName, input), JSON.stringify(input)).rejects.toMatchObject({ code: "invalid_cursor" });
    }
    expect(requests).toHaveLength(6);

    // A login, a login shortname and `me` are not accepted for a user id.
    for (const userId of ["jane@example.com", "jane", "me"]) {
      await expect(run(map, "okta_get_user", { userId })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(6);

    // A next link that carries a query key the tool does not send is refused too.
    const hostile = fakeFetch(() => ({ json: [USER], headers: { link: `<${ORIGIN}/api/v1/users?after=c2&expand=blocks>; rel="next"` } }));
    await expect(run(tools({ fetch: hostile.fetch }), "okta_search_users", { limit: 1 })).rejects.toMatchObject({ code: "invalid_response" });
  });
});

describe("in a run", () => {
  function groupModel() {
    return scriptedModel({ id: "okta-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "okta_add_user_to_group", arguments: { groupId: GROUP_ID, userId: USER_ID } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Okta is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204 }));
    const model = groupModel();
    const output = await runAgent({ name: "Directory", model: model.id, tools: okta.createOktaTools({ org: ORG, apiToken: TOKEN, fetch }) }, "Add Jane to Engineering.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "okta_add_user_to_group", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the membership change's critical risk, and calls Okta only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204 }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = groupModel();
    const denied = await runAgent({ name: "Directory", model: model.id, tools: okta.createOktaTools({ org: ORG, apiToken: TOKEN, fetch }) }, "Add Jane to Engineering.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "okta_add_user_to_group", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = groupModel();
    const approved = await runAgent({ name: "Directory", model: model.id, tools: okta.createOktaTools({ org: ORG, apiToken: TOKEN, fetch }) }, "Add Jane to Engineering.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { groupId: GROUP_ID, userId: USER_ID, added: true } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });

  it("runs a read tool with no approval handler", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [GROUP] }));
    const model = scriptedModel({ id: "okta-read-model", turns: [
      { toolCalls: [{ id: "call-1", name: "okta_list_groups", arguments: { nameStartsWith: "Eng" } }] },
      "Listed."
    ] });
    const output = await runAgent({ name: "Directory", model: model.id, tools: okta.createOktaTools({ org: ORG, apiToken: TOKEN, fetch, readOnly: true }) }, "Which groups?", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { items: [{ id: GROUP_ID }] } });
    expect(requests).toHaveLength(1);
  });
});
