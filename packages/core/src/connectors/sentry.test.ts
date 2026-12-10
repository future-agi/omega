import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as SentryModule from "./sentry.js";
import type { SentryFetch, SentryToolName, SentryToolsOptions } from "./sentry.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let sentry: typeof SentryModule;
beforeEach(async () => {
  sentry ??= await import("./sentry.js");
});

const TOKEN = "fixture-sentry-token";
const ORG = "acme";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly rawUrl: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal;
  readonly redirect: string | undefined;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
  readonly link?: string;
}

function fakeFetch(reply: (request: Recorded) => Reply = () => ({ json: [] })) {
  const requests: Recorded[] = [];
  const fetch: SentryFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      rawUrl: url,
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      signal: init.signal,
      redirect: init.redirect
    };
    requests.push(request);
    const answer = reply(request);
    const status = answer.status ?? 200;
    const text = answer.text ?? (answer.json === undefined ? "" : JSON.stringify(answer.json));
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

function tools(options: Partial<SentryToolsOptions> & { fetch: SentryFetch }): Map<string, ToolDefinition> {
  return new Map(sentry.createSentryTools({ token: TOKEN, organization: ORG, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: SentryToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: SentryToolName[] = ["sentry_list_projects", "sentry_list_issues", "sentry_get_issue", "sentry_get_latest_event"];
const WRITE_TOOLS: SentryToolName[] = ["sentry_update_issue"];
const DELETE_TOOLS: SentryToolName[] = ["sentry_delete_issue"];

const ISSUE = {
  id: "1001", shortId: "WEB-1A", title: "TypeError: x is undefined", culprit: "app/main in render", level: "error", status: "unresolved",
  count: "42", userCount: 7, firstSeen: "2026-11-01T10:00:00Z", lastSeen: "2026-11-19T10:00:00Z",
  permalink: "https://sentry.io/organizations/acme/issues/1001/", project: { id: "11", slug: "web", name: "Web", platform: "javascript" },
  assignedTo: { type: "user", id: "5", name: "Ada" },
  stats: { "24h": [[1, 2]] }, annotations: [], logger: null, metadata: { type: "TypeError", value: "x is undefined", filename: "/srv/secret/app.js" },
  hasSeen: true, isBookmarked: false, subscriptionDetails: null, participants: [{ id: "5" }]
};

const EVENT = {
  id: "abc", eventID: "e1e1", dateCreated: "2026-11-19T10:00:00Z", message: "x", user: { email: "ada@example.com", ip_address: "10.0.0.1" },
  request: { url: "https://app.example.com/?token=secret", headers: [["Cookie", "sid=1"]] }, contexts: { os: { name: "Linux" } },
  tags: [{ key: "environment", value: "prod" }, { key: "release", value: "1.2.3" }],
  entries: [
    {
      type: "exception",
      data: {
        values: [{
          type: "TypeError", value: "x is undefined",
          stacktrace: {
            frames: [
              { filename: "node_modules/lib.js", function: "lib", lineNo: 5, inApp: false, vars: { secret: "s" }, context: [[1, "code"]] },
              { filename: "app/main.js", function: "render", lineNo: 10, inApp: true, vars: { password: "hunter2" }, context: [[1, "code"]] },
              { filename: "app/view.js", function: "draw", lineNo: 20, inApp: true, vars: {} }
            ]
          }
        }]
      }
    },
    { type: "breadcrumbs", data: { values: [{ message: "clicked" }] } }
  ]
};

describe("createSentryTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("is exported from the package root with its error class and constants", async () => {
    const root: Record<string, unknown> = await import("../index.js");
    expect(Object.hasOwn(root, "createSentryTools") ? root.createSentryTools : undefined).toBe(sentry.createSentryTools);
    expect(Object.hasOwn(root, "SentryToolError") ? root.SentryToolError : undefined).toBe(sentry.SentryToolError);
    expect(Object.hasOwn(root, "SENTRY_MAX_RESULTS") ? root.SENTRY_MAX_RESULTS : undefined).toBe(sentry.SENTRY_MAX_RESULTS);
  }, 60_000); // a cold import of the whole package root can pass 5 s on a loaded runner

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => sentry.createSentryTools({ organization: ORG })).toThrow(TypeError);
    expect(() => sentry.createSentryTools({ organization: ORG, token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => sentry.createSentryTools({ organization: ORG, token: "" })).toThrow(TypeError);
    expect(() => sentry.createSentryTools({ organization: ORG, token: "bad token" })).toThrow(TypeError);
    expect(() => sentry.createSentryTools({ organization: ORG, getToken: "nope" as unknown as () => string })).toThrow(TypeError);
    for (const bad of [{ token: TOKEN, maxResults: 100_000 }, { token: TOKEN, timeoutMs: 0 }, { token: `${TOKEN}\u0000` }]) {
      try {
        sentry.createSentryTools({ organization: ORG, ...bad });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(TOKEN);
      }
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const value of ["false", "true", 0, 1, null, "off", {}]) {
        expect(() => sentry.createSentryTools({ organization: ORG, token: TOKEN, [key]: value } as unknown as SentryToolsOptions)).toThrow(TypeError);
      }
    }
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, "100", null]) {
      expect(() => sentry.createSentryTools({ organization: ORG, token: TOKEN, timeoutMs } as unknown as SentryToolsOptions)).toThrow(TypeError);
    }
    for (const timeoutMs of [1, 30_000, 2_147_483_647]) {
      expect(() => sentry.createSentryTools({ organization: ORG, token: TOKEN, timeoutMs })).not.toThrow();
    }
    for (const maxResults of [0, -1, 1.5, "5", null, sentry.SENTRY_MAX_RESULTS + 1]) {
      expect(() => sentry.createSentryTools({ organization: ORG, token: TOKEN, maxResults } as unknown as SentryToolsOptions)).toThrow(TypeError);
    }
    expect(sentry.SENTRY_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("refuses a baseUrl that is not an https origin and an organization slug of the wrong shape", () => {
    for (const baseUrl of ["http://sentry.io", "https://sentry.io/api/0", "https://sentry.io/path", "https://user:pw@sentry.io", "https://sentry.io?x=1",
      "https://sentry.io#frag", "sentry.io", "ftp://sentry.io", "", "https://", 5]) {
      expect(() => sentry.createSentryTools({ organization: ORG, token: TOKEN, baseUrl } as unknown as SentryToolsOptions)).toThrow(TypeError);
    }
    for (const baseUrl of ["https://sentry.io", "https://de.sentry.io", "https://sentry.example.com:8443", "https://sentry.io/"]) {
      expect(() => sentry.createSentryTools({ organization: ORG, token: TOKEN, baseUrl })).not.toThrow();
    }
    for (const organization of [undefined, "", "Acme", "a b", "acme/evil", "acme?x=1", "a".repeat(51), "acme%2f", "../x", 5]) {
      expect(() => sentry.createSentryTools({ organization, token: TOKEN } as unknown as SentryToolsOptions)).toThrow(TypeError);
    }
    for (const organization of ["a", "acme-co_2", "a".repeat(50)]) {
      expect(() => sentry.createSentryTools({ organization, token: TOKEN })).not.toThrow();
    }
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    const inherited = Object.create({ token: TOKEN, organization: ORG }) as SentryToolsOptions;
    expect(() => sentry.createSentryTools(inherited)).toThrow(TypeError);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, baseUrl: "https://attacker.example", organization: "evil" }) as SentryToolsOptions,
      { token: TOKEN, organization: ORG, fetch });
    const map = new Map(sentry.createSentryTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("sentry_update_issue")).toBe(true);
    expect(map.has("sentry_delete_issue")).toBe(true);
    await run(map, "sentry_list_projects");
    expect(requests[0]!.url.origin).toBe("https://sentry.io");
    expect(requests[0]!.url.pathname).toBe(`/api/0/organizations/${ORG}/projects/`);
    const input = Object.assign(Object.create({ query: "inherited", project: "99", statsPeriod: "1h", issueId: "7" }) as JsonObject, {});
    await run(map, "sentry_list_issues", input);
    expect(requests[1]!.url.searchParams.get("query")).toBe("is:unresolved");
    expect(requests[1]!.url.searchParams.get("project")).toBeNull();
    expect(requests[1]!.url.searchParams.get("statsPeriod")).toBeNull();
    await expect(run(map, "sentry_get_issue", input)).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(2);
  });
});

describe("annotations", () => {
  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(map.get(name)!.annotations?.destructive).not.toBe(true);
      expect(map.get(name)!.annotations?.auth?.length).toBeGreaterThan(0);
      expect(map.get(name)!.annotations?.dataClasses?.length).toBeGreaterThan(0);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly).not.toBe(true);
      expect(["high", "critical"]).toContain(annotations.risk);
      expect(annotations.approval?.mode).not.toBe("never");
    }
    expect(map.get("sentry_update_issue")!.annotations?.risk).toBe("high");
    expect(map.get("sentry_delete_issue")!.annotations?.risk).toBe("critical");
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: request.url.pathname.endsWith("/1001/") ? {} : [] }));
    const map = tools({ fetch, baseUrl: "https://de.sentry.io" });
    await run(map, "sentry_list_projects");
    await run(map, "sentry_list_issues", { query: "is:unresolved level:error", project: "11", statsPeriod: "24h" });
    await run(map, "sentry_get_issue", { issueId: "1001" });
    for (const request of requests) {
      expect(request.url.origin).toBe("https://de.sentry.io");
      expect(request.url.pathname.startsWith(`/api/0/organizations/${ORG}/`)).toBe(true);
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.rawUrl).not.toContain(TOKEN);
      expect(JSON.stringify(request.headers).split(TOKEN)).toHaveLength(2);
      expect(request.redirect).toBe("manual");
      expect(request.method).toBe("GET");
    }
    expect(requests[1]!.url.searchParams.get("query")).toBe("is:unresolved level:error");
    expect(requests[1]!.url.searchParams.get("project")).toBe("11");
    expect(requests[1]!.url.searchParams.get("statsPeriod")).toBe("24h");
    expect(requests[2]!.url.pathname).toBe(`/api/0/organizations/${ORG}/issues/1001/`);
  });

  it("sends the issue list query default when none is given, and one page-size limit", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    await run(tools({ fetch, maxResults: 7 }), "sentry_list_issues");
    expect(requests[0]!.url.searchParams.get("query")).toBe("is:unresolved");
    expect(requests[0]!.url.searchParams.get("limit")).toBe("7");
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    let n = 0;
    const getToken = vi.fn(() => `fixture-rotating-${++n}`);
    const map = new Map(sentry.createSentryTools({ organization: ORG, getToken, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "sentry_list_projects");
    await run(map, "sentry_list_projects");
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(requests.map((request) => request.headers.Authorization)).toEqual(["Bearer fixture-rotating-1", "Bearer fixture-rotating-2"]);
    const failing = new Map(sentry.createSentryTools({
      organization: ORG, fetch, getToken: async () => { throw new Error("vault says fixture-secret-detail"); }
    }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "sentry_list_projects").catch((e: unknown) => e) as SentryModule.SentryToolError;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain("fixture-secret-detail");
    expect(requests).toHaveLength(2);
    const unusable = new Map(sentry.createSentryTools({ organization: ORG, fetch, getToken: () => "bad token" }).map((tool) => [tool.name, tool]));
    await expect(run(unusable, "sentry_list_projects")).rejects.toMatchObject({ code: "credential_unavailable" });
    expect(requests).toHaveLength(2);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    const controller = new AbortController();
    controller.abort();
    const error = await run(tools({ fetch }), "sentry_list_projects", {}, { signal: controller.signal } as ToolExecutionContext).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
  });

  it("answers a timeout when the request never completes", async () => {
    const never: SentryFetch = () => new Promise(() => {});
    const map = new Map(sentry.createSentryTools({ organization: ORG, token: TOKEN, fetch: never, timeoutMs: 20 }).map((tool) => [tool.name, tool]));
    await expect(run(map, "sentry_list_projects")).rejects.toMatchObject({ code: "timeout" });
  });
});

describe("paging", () => {
  const next = (cursor: string, origin = "https://sentry.io") =>
    `<${origin}/api/0/organizations/${ORG}/projects/?cursor=0:0:1>; rel="previous"; results="false"; cursor="0:0:1", `
    + `<${origin}/api/0/organizations/${ORG}/projects/?cursor=${cursor}>; rel="next"; results="true"; cursor="${cursor}"`;
  const project = (id: number) => ({ id: String(id), slug: `p${id}`, name: `P${id}`, platform: "node", organization: { id: "1" }, teams: [{ slug: "t" }] });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      const cursor = request.url.searchParams.get("cursor");
      const page = cursor === null ? 0 : Number(cursor.split(":")[1]) / 2;
      return { json: [project(page * 2 + 1), project(page * 2 + 2)], link: next(`0:${(page + 1) * 2}:0`) };
    });
    const three = await run(tools({ fetch, maxResults: 3 }), "sentry_list_projects") as { projects: JsonObject[]; truncated: boolean };
    expect(three.projects.map((p) => p.id)).toEqual(["1", "2", "3"]);
    expect(three.truncated).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.url.searchParams.get("cursor")).toBe("0:2:0");

    requests.length = 0;
    const pages = await run(tools({ fetch, maxPages: 2, maxResults: 100 }), "sentry_list_projects") as { projects: JsonObject[]; truncated: boolean };
    expect(pages.projects).toHaveLength(4);
    expect(pages.truncated).toBe(true);
    expect(requests).toHaveLength(2);
    for (const request of requests) expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("does not mark truncated when the last page says there are no more results", async () => {
    const { fetch, requests } = fakeFetch(() => ({
      json: [project(1), project(2)],
      link: `<https://sentry.io/api/0/organizations/${ORG}/projects/?cursor=0:2:0>; rel="next"; results="false"; cursor="0:2:0"`
    }));
    const result = await run(tools({ fetch, maxResults: 2 }), "sentry_list_projects") as { projects: JsonObject[]; truncated: boolean };
    expect(result.projects).toHaveLength(2);
    expect(result.truncated).toBe(false);
    expect(requests).toHaveLength(1);
  });

  it("refuses a next page link on another origin", async () => {
    for (const origin of ["https://attacker.example", "http://sentry.io", "https://sentry.io.attacker.example", "https://de.sentry.io"]) {
      const { fetch, requests } = fakeFetch(() => ({ json: [project(1)], link: next("0:1:0", origin) }));
      const result = await run(tools({ fetch }), "sentry_list_projects") as { projects: JsonObject[]; truncated: boolean };
      expect(requests).toHaveLength(1);
      expect(result.projects).toHaveLength(1);
      expect(result.truncated).toBe(true);
    }
    const { fetch, requests } = fakeFetch(() => ({
      json: [project(1)],
      link: `<https://sentry.io/elsewhere/0/projects/?cursor=1>; rel="next"; results="true"; cursor="1"`
    }));
    await run(tools({ fetch }), "sentry_list_projects");
    expect(requests).toHaveLength(1);
  });
});

describe("projection", () => {
  it("read tools project compact JSON", async () => {
    const { fetch } = fakeFetch((request) => {
      if (request.url.pathname.endsWith("/projects/")) return { json: [{ id: "11", slug: "web", name: "Web", platform: "javascript", organization: { id: "1" }, teams: [{ slug: "t" }], dsn: "https://key@o1.ingest.sentry.io/1" }] };
      if (request.url.pathname.endsWith("/issues/")) return { json: [ISSUE] };
      return { json: ISSUE };
    });
    const map = tools({ fetch });
    const projects = await run(map, "sentry_list_projects") as { projects: JsonObject[]; truncated: boolean };
    expect(projects).toEqual({ projects: [{ id: "11", slug: "web", name: "Web", platform: "javascript" }], truncated: false });
    const list = await run(map, "sentry_list_issues") as { issues: JsonObject[]; truncated: boolean };
    expect(list.truncated).toBe(false);
    expect(list.issues[0]).toEqual({
      id: "1001", shortId: "WEB-1A", title: "TypeError: x is undefined", culprit: "app/main in render", level: "error", status: "unresolved",
      count: "42", userCount: 7, firstSeen: "2026-11-01T10:00:00Z", lastSeen: "2026-11-19T10:00:00Z",
      permalink: "https://sentry.io/organizations/acme/issues/1001/", project: { id: "11", slug: "web" }, assignedTo: "Ada"
    });
    const issue = await run(map, "sentry_get_issue", { issueId: "1001" });
    expect(issue).toEqual(list.issues[0]);
    expect(JSON.stringify([projects, list, issue])).not.toMatch(/secret|stats|participants|dsn|key@/);
  });

  it("caps long text fields and the size of a result, and returns whole records only", async () => {
    const long = "x".repeat(5000);
    const many = Array.from({ length: 100 }, (_, i) => ({ ...ISSUE, id: String(i), title: long, culprit: long }));
    const { fetch } = fakeFetch(() => ({ json: many }));
    const result = await run(tools({ fetch, maxResults: 100 }), "sentry_list_issues") as { issues: JsonObject[]; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues.length).toBeLessThan(100);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(sentry.SENTRY_MAX_RESULT_BYTES);
    for (const issue of result.issues) {
      expect((issue.title as string).length).toBeLessThanOrEqual(500);
      expect(issue.id).toBeDefined();
      expect(issue.shortId).toBe("WEB-1A");
    }
  });

  it("get_latest_event returns the projected exception and frames, not the raw event", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: EVENT }));
    const result = await run(tools({ fetch }), "sentry_get_latest_event", { issueId: "1001" });
    expect(requests[0]!.url.pathname).toBe(`/api/0/organizations/${ORG}/issues/1001/events/latest/`);
    expect(result).toEqual({
      eventId: "e1e1", dateCreated: "2026-11-19T10:00:00Z",
      exceptions: [{
        type: "TypeError", value: "x is undefined",
        frames: [{ filename: "app/main.js", function: "render", lineNo: 10 }, { filename: "app/view.js", function: "draw", lineNo: 20 }]
      }],
      tags: [{ key: "environment", value: "prod" }, { key: "release", value: "1.2.3" }]
    });
    expect(JSON.stringify(result)).not.toMatch(/hunter2|ada@example|10\.0\.0\.1|Cookie|token=secret|breadcrumbs|vars|node_modules/);
  });

  it("caps frames, exceptions and tags in the latest event", async () => {
    const frames = Array.from({ length: 50 }, (_, i) => ({ filename: `app/f${i}.js`, function: `fn${i}`, lineNo: i, inApp: true }));
    const event = {
      eventID: "e2", tags: Array.from({ length: 80 }, () => ({ key: "environment", value: "v".repeat(900) })),
      entries: [{ type: "exception", data: { values: Array.from({ length: 9 }, () => ({ type: "E", value: "m".repeat(4000), stacktrace: { frames } })) } }]
    };
    const { fetch } = fakeFetch(() => ({ json: event }));
    const result = await run(tools({ fetch }), "sentry_get_latest_event", { issueId: "1001" }) as {
      exceptions: Array<{ value: string; frames: Array<{ filename: string }> }>; tags: Array<{ value: string }>;
    };
    expect(result.exceptions.length).toBeLessThanOrEqual(5);
    expect(result.exceptions[0]!.value.length).toBeLessThanOrEqual(500);
    expect(result.exceptions[0]!.frames.length).toBeLessThanOrEqual(10);
    expect(result.exceptions[0]!.frames.at(-1)!.filename).toBe("app/f49.js");
    expect(result.tags.length).toBeLessThanOrEqual(20);
    expect(result.tags[0]!.value.length).toBeLessThanOrEqual(200);
  });

  it("get_latest_event keeps only allowlisted tags and drops the user, url, ip and server_name tags", async () => {
    const event = {
      ...EVENT,
      tags: [
        { key: "environment", value: "prod" },
        { key: "user", value: "email:ada@example.com" },
        { key: "user.email", value: "ada@example.com" },
        { key: "url", value: "https://app.example.com/reset?token=query-secret" },
        { key: "ip", value: "10.0.0.1" },
        { key: "server_name", value: "db-internal-7" },
        { key: "release", value: "1.2.3" },
        { key: "browser.name", value: "Firefox" }
      ]
    };
    const { fetch } = fakeFetch(() => ({ json: event }));
    const result = await run(tools({ fetch }), "sentry_get_latest_event", { issueId: "1001" }) as { tags: JsonObject[] };
    expect(result.tags).toEqual([
      { key: "environment", value: "prod" },
      { key: "release", value: "1.2.3" },
      { key: "browser.name", value: "Firefox" }
    ]);
    expect(JSON.stringify(result)).not.toMatch(/ada@example|query-secret|10\.0\.0\.1|db-internal/);
  });
});

describe("writes", () => {
  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => (request.method === "DELETE" ? { status: 202, text: "" } : { json: { ...ISSUE, status: "resolved" } }));
    const map = tools({ fetch });
    const updated = await run(map, "sentry_update_issue", { issueId: "1001", status: "resolved", assignedTo: "user:5" }) as JsonObject;
    expect(updated).toMatchObject({ id: "1001", status: "resolved" });
    expect(requests[0]).toMatchObject({ method: "PUT", body: { status: "resolved", assignedTo: "user:5" } });
    expect(requests[0]!.url.pathname).toBe(`/api/0/organizations/${ORG}/issues/1001/`);
    expect(requests[0]!.url.search).toBe("");
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");

    await run(map, "sentry_update_issue", { issueId: "1001", status: "ignored" });
    expect(requests[1]!.body).toEqual({ status: "ignored" });
    await run(map, "sentry_update_issue", { issueId: "1001", assignedTo: "" });
    expect(requests[2]!.body).toEqual({ assignedTo: "" });

    const deleted = await run(map, "sentry_delete_issue", { issueId: "1001" });
    expect(deleted).toEqual({ deleted: true, issueId: "1001" });
    expect(requests[3]).toMatchObject({ method: "DELETE", body: undefined });
    expect(requests[3]!.url.pathname).toBe(`/api/0/organizations/${ORG}/issues/1001/`);
  });

  it("refuses a write that carries nothing to change or a value outside the allowed set, without calling Sentry", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const input of [
      { issueId: "1001" }, { issueId: "1001", status: "deleted" }, { issueId: "1001", status: 5 }, { issueId: "1001", assignedTo: 5 },
      { issueId: "1001", assignedTo: "x".repeat(200) }, { issueId: "1001", assignedTo: "a\nb" }
    ] as JsonObject[]) {
      await expect(run(map, "sentry_update_issue", input)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
  });
});

describe("validation", () => {
  it("refuses an id or name that could change the request path, without calling Sentry", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: {} }));
    const map = tools({ fetch });
    const bad = ["", "../1", "1/2", "1?x=1", "1#f", "1%2f2", "a b", "1\n", "x".repeat(65), "..", ".", "1;2", "1\u0000", "é", "1\\2"];
    for (const issueId of bad) {
      for (const name of ["sentry_get_issue", "sentry_get_latest_event", "sentry_update_issue", "sentry_delete_issue"] as const) {
        await expect(run(map, name, { issueId, status: "resolved" })).rejects.toMatchObject({ code: "invalid_input" });
      }
    }
    for (const issueId of [5, null, ["1"], { a: 1 }, undefined]) {
      await expect(run(map, "sentry_get_issue", { issueId } as unknown as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const input of [{ project: "1/2" }, { project: "abc" }, { project: "1".repeat(30) }, { project: 5.5 }, { query: 5 }, { query: "q".repeat(2000) },
      { statsPeriod: "forever" }, { statsPeriod: "24" }, { statsPeriod: "1h&x=1" }, { statsPeriod: 24 }] as JsonObject[]) {
      await expect(run(map, "sentry_list_issues", input)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
    await run(map, "sentry_get_issue", { issueId: "WEB-1A" });
    expect(requests[0]!.url.pathname).toBe(`/api/0/organizations/${ORG}/issues/WEB-1A/`);
  });

  it("encodes a query so it cannot add a parameter", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    await run(tools({ fetch }), "sentry_list_issues", { query: "a&project=99&limit=1000 #x", project: 11 });
    const url = requests[0]!.url;
    expect(url.searchParams.get("query")).toBe("a&project=99&limit=1000 #x");
    expect(url.searchParams.getAll("project")).toEqual(["11"]);
    expect(url.searchParams.getAll("limit")).toHaveLength(1);
  });
});

describe("errors", () => {
  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const cases: Array<[number, string, unknown]> = [
      [401, "unauthorized", { detail: `Invalid token ${TOKEN}` }],
      [403, "forbidden", { detail: { code: "superuser-required", message: `no, ${TOKEN}` } }],
      [404, "not_found", { detail: "The requested resource does not exist" }],
      [429, "rate_limited", { detail: "Request was throttled. Expected available in 3 seconds. sentinel-secret-query" }],
      [500, "http_error", { detail: "boom sentinel-secret-query" }],
      [302, "http_error", {}],
      [400, "http_error", { detail: { code: "Not A Code!", message: "m" } }]
    ];
    for (const [status, code, body] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: body }));
      const error = await run(tools({ fetch }), "sentry_list_issues", { query: "sentinel-secret-query" }).catch((e: unknown) => e) as SentryModule.SentryToolError;
      expect(error).toBeInstanceOf(sentry.SentryToolError);
      expect(error).toMatchObject({ code, status });
      expect(error.message).toContain(`HTTP ${status}`);
      for (const secret of [TOKEN, "sentinel-secret-query", "Invalid token", "does not exist", "throttled", "boom", "no,", "Not A Code"]) {
        expect(error.message).not.toContain(secret);
        expect(JSON.stringify(error)).not.toContain(secret);
      }
    }
    const { fetch } = fakeFetch(() => ({ status: 403, json: { detail: { code: "superuser-required" } } }));
    const error = await run(tools({ fetch }), "sentry_get_issue", { issueId: "1" }).catch((e: unknown) => e) as SentryModule.SentryToolError;
    expect(error.sentryCode).toBe("superuser-required");
    expect(error.message).toContain("superuser-required");
  });

  it("answers invalid_response for a body that is not the expected JSON, and drops a throwing fetch's message", async () => {
    for (const text of ["not json", "\"string\"", "{}"]) {
      const { fetch } = fakeFetch(() => ({ text }));
      await expect(run(tools({ fetch }), "sentry_list_projects")).rejects.toMatchObject({ code: "invalid_response" });
    }
    const { fetch } = fakeFetch(() => ({ json: [] }));
    const throwing: SentryFetch = async () => { throw new Error(`connect ECONNREFUSED ${TOKEN}`); };
    const error = await run(tools({ fetch: throwing }), "sentry_list_projects").catch((e: unknown) => e) as SentryModule.SentryToolError;
    expect(error).toBeInstanceOf(sentry.SentryToolError);
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain("ECONNREFUSED");
    expect(fetch).toBeDefined();
  });
});

describe("approval", () => {
  function resolveModel() {
    return scriptedModel({ id: "sentry-write-model", turns: [
      { toolCalls: [{ id: "call-1", name: "sentry_update_issue", arguments: { issueId: "1001", status: "resolved" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Sentry is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: ISSUE }));
    const model = resolveModel();
    const output = await runAgent({ name: "Triage", model: model.id, tools: sentry.createSentryTools({ token: TOKEN, organization: ORG, fetch }) }, "Resolve 1001.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "sentry_update_issue", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the write's risk, and calls Sentry only once approved; a delete asks at critical risk", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { ...ISSUE, status: "resolved" } }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = resolveModel();
    const denied = await runAgent({ name: "Triage", model: model.id, tools: sentry.createSentryTools({ token: TOKEN, organization: ORG, fetch }) }, "Resolve 1001.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "sentry_update_issue", risk: "high" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = resolveModel();
    const approved = await runAgent({ name: "Triage", model: model.id, tools: sentry.createSentryTools({ token: TOKEN, organization: ORG, fetch }) }, "Resolve 1001.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { id: "1001", status: "resolved" } });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: "PUT" });

    const deleteModel = scriptedModel({ id: "sentry-delete-model", turns: [
      { toolCalls: [{ id: "call-1", name: "sentry_delete_issue", arguments: { issueId: "1001" } }] },
      "Done."
    ] });
    const asked = vi.fn(() => ({ approved: false }));
    await runAgent({ name: "Triage", model: deleteModel.id, tools: sentry.createSentryTools({ token: TOKEN, organization: ORG, fetch }) }, "Delete 1001.", {
      providers: [deleteModel], autoTracing: false, approveTool: asked
    });
    expect(asked.mock.calls[0]![0]).toMatchObject({ toolName: "sentry_delete_issue", risk: "critical" });
    expect(requests).toHaveLength(1);
  });

  it("runs a read tool with no approval handler", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [{ id: "11", slug: "web", name: "Web" }] }));
    const model = scriptedModel({ id: "sentry-read-model", turns: [
      { toolCalls: [{ id: "call-1", name: "sentry_list_projects", arguments: {} }] },
      "Projects read."
    ] });
    const output = await runAgent({ name: "Triage", model: model.id, tools: sentry.createSentryTools({ token: TOKEN, organization: ORG, fetch, readOnly: true }) }, "Projects?", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { projects: [{ id: "11", slug: "web", name: "Web" }] } });
    expect(requests).toHaveLength(1);
  });
});
