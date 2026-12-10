import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as GitLabModule from "./gitlab.js";
import type { GitLabFetch, GitLabToolName, GitLabToolsOptions } from "./gitlab.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let gitlab: typeof GitLabModule;
beforeEach(async () => {
  gitlab ??= await import("./gitlab.js");
});

const TOKEN = "fixture-gitlab-token";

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
  const fetch: GitLabFetch = async (url, init) => {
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

function tools(options: Partial<GitLabToolsOptions> & { fetch: GitLabFetch }): Map<string, ToolDefinition> {
  return new Map(gitlab.createGitLabTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: GitLabToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: GitLabToolName[] = [
  "gitlab_search_projects", "gitlab_list_issues", "gitlab_get_issue", "gitlab_list_merge_requests", "gitlab_get_merge_request", "gitlab_get_file"
];
const WRITE_TOOLS: GitLabToolName[] = ["gitlab_create_issue", "gitlab_comment_issue", "gitlab_comment_merge_request", "gitlab_close_issue"];
const DELETE_TOOLS: GitLabToolName[] = ["gitlab_delete_issue"];

const ISSUE = {
  id: 90001, iid: 7, project_id: 1001, title: "Crash on start", description: "It crashes.", state: "opened",
  labels: ["bug", "p1"], author: { id: 5, username: "ada", name: "Ada L", avatar_url: "https://secure.example/avatar.png", email: "ada@example.com" },
  assignees: [{ username: "grace", id: 6, avatar_url: "x" }], created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z",
  closed_at: null, web_url: "https://gitlab.com/acme/app/-/issues/7", user_notes_count: 2, confidential: false,
  _links: { self: "https://gitlab.com/api/v4/projects/1001/issues/7" }, time_stats: { time_estimate: 0 }, references: { short: "#7" }
};

describe("createGitLabTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => gitlab.createGitLabTools({})).toThrow(TypeError);
    expect(() => gitlab.createGitLabTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => gitlab.createGitLabTools({ token: "" })).toThrow(TypeError);
    expect(() => gitlab.createGitLabTools({ token: 42 as unknown as string })).toThrow(TypeError);
    expect(() => gitlab.createGitLabTools({ getToken: "nope" as unknown as () => string })).toThrow(TypeError);
    for (const bad of [{ maxResults: 100_000 }, { maxResults: 0 }, { maxPages: 0 }, { baseUrl: `http://${TOKEN}.example` }]) {
      try {
        gitlab.createGitLabTools({ token: TOKEN, ...bad } as GitLabToolsOptions);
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
        expect(() => gitlab.createGitLabTools({ token: TOKEN, [key]: bad } as unknown as GitLabToolsOptions)).toThrow(TypeError);
      }
      expect(() => gitlab.createGitLabTools({ token: TOKEN, [key]: true })).not.toThrow();
      expect(() => gitlab.createGitLabTools({ token: TOKEN, [key]: false })).not.toThrow();
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity, 2_147_483_648, "5", null]) {
      expect(() => gitlab.createGitLabTools({ token: TOKEN, timeoutMs: bad } as unknown as GitLabToolsOptions)).toThrow(TypeError);
    }
    expect(() => gitlab.createGitLabTools({ token: TOKEN, timeoutMs: 1 })).not.toThrow();
    expect(() => gitlab.createGitLabTools({ token: TOKEN, timeoutMs: 2_147_483_647 })).not.toThrow();
    expect(gitlab.GITLAB_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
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
    expect(map.get("gitlab_delete_issue")!.annotations?.risk).toBe("critical");
    expect(map.get("gitlab_create_issue")!.annotations?.risk).toBe("high");
  });

  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    await run(tools({ fetch }), "gitlab_search_projects", { search: "app" });
    await run(tools({ fetch, baseUrl: "https://git.example.com:8443/" }), "gitlab_search_projects", { search: "app" });
    expect(requests[0]!.headers["PRIVATE-TOKEN"]).toBe(TOKEN);
    expect(requests[0]!.url.origin).toBe("https://gitlab.com");
    expect(requests[0]!.url.pathname).toBe("/api/v4/projects");
    expect(requests[1]!.url.origin).toBe("https://git.example.com:8443");
    expect(requests[1]!.url.pathname).toBe("/api/v4/projects");
    for (const request of requests) {
      expect(request.rawUrl).not.toContain(TOKEN);
      expect(Object.entries(request.headers).filter(([, value]) => value.includes(TOKEN)).map(([key]) => key)).toEqual(["PRIVATE-TOKEN"]);
      expect(request.redirect).toBe("manual");
      expect(request.method).toBe("GET");
    }
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toMatchObject({ search: "app", membership: "true", simple: "true" });
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const record = (n: number) => ({ id: n, path_with_namespace: `acme/p${n}`, name: `p${n}` });
    const { fetch, requests } = fakeFetch((request) => {
      const page = Number(request.url.searchParams.get("page") ?? "1");
      return { json: [record(page * 10), record(page * 10 + 1)], headers: { "x-next-page": String(page + 1) } };
    });
    const capped = await run(tools({ fetch, maxPages: 2 }), "gitlab_search_projects", { search: "p" }) as { items: unknown[]; truncated: boolean };
    expect(requests).toHaveLength(2);
    expect(capped.items).toHaveLength(4);
    expect(capped.truncated).toBe(true);

    const few = fakeFetch((request) => {
      const page = Number(request.url.searchParams.get("page") ?? "1");
      return { json: [record(page * 10), record(page * 10 + 1)], headers: { "x-next-page": String(page + 1) } };
    });
    const limited = await run(tools({ fetch: few.fetch, maxResults: 3 }), "gitlab_search_projects", { search: "p" }) as { items: unknown[]; truncated: boolean };
    expect(limited.items).toHaveLength(3);
    expect(limited.truncated).toBe(true);
    expect(few.requests).toHaveLength(2);

    const link = fakeFetch((request) => request.url.searchParams.get("page") === "2"
      ? { json: [record(3)] }
      : { json: [record(1), record(2)], headers: { link: `<https://gitlab.com/api/v4/projects?page=2&search=p>; rel="next", <https://gitlab.com/api/v4/projects?page=1>; rel="first"` } });
    const whole = await run(tools({ fetch: link.fetch }), "gitlab_search_projects", { search: "p" }) as { items: unknown[]; truncated: boolean };
    expect(link.requests).toHaveLength(2);
    expect(whole.items).toHaveLength(3);
    expect(whole.truncated).toBe(false);
    expect(link.requests[1]!.headers["PRIVATE-TOKEN"]).toBe(TOKEN);
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch(() => ({
      json: [{ id: 1, name: "p" }],
      headers: { link: `<https://evil.example/api/v4/projects?page=2>; rel="next"` }
    }));
    await expect(run(tools({ fetch }), "gitlab_search_projects", { search: "p" })).rejects.toMatchObject({ code: "invalid_response" });
    expect(requests).toHaveLength(1);
    const http = fakeFetch(() => ({ json: [{ id: 1 }], headers: { link: `<http://gitlab.com/api/v4/projects?page=2>; rel="next"` } }));
    await expect(run(tools({ fetch: http.fetch }), "gitlab_search_projects", { search: "p" })).rejects.toMatchObject({ code: "invalid_response" });
    expect(http.requests).toHaveLength(1);
  });

  it("read tools project compact JSON", async () => {
    const { fetch } = fakeFetch((request) => {
      const path = request.url.pathname;
      if (path === "/api/v4/projects") {
        return { json: [{ id: 1001, path_with_namespace: "acme/app", name: "app", description: "An app", web_url: "https://gitlab.com/acme/app", default_branch: "main", visibility: "private", namespace: { id: 3 }, _links: { self: "x" }, runners_token: "secret-runner" }] };
      }
      if (path === "/api/v4/projects/acme%2Fapp/issues") return { json: [ISSUE] };
      if (path === "/api/v4/projects/1001/issues/7") return { json: ISSUE };
      if (path === "/api/v4/projects/1001/issues/7/notes") {
        return { json: [{ id: 1, body: "first", author: { username: "grace", email: "g@example.com" }, created_at: "2026-01-03T00:00:00Z", system: false, noteable_id: 9, _x: 1 }] };
      }
      if (path === "/api/v4/projects/1001/merge_requests") {
        return { json: [{ iid: 3, title: "Fix", state: "opened", source_branch: "fix", target_branch: "main", author: { username: "ada" }, web_url: "u", diff_refs: { base_sha: "x" } }] };
      }
      if (path === "/api/v4/projects/1001/merge_requests/3") {
        return { json: { iid: 3, title: "Fix", description: "Fixes it", state: "opened", source_branch: "fix", target_branch: "main", author: { username: "ada" }, changes_count: "4", diff_refs: { base_sha: "x" }, changes: [{ diff: "SECRET DIFF" }] } };
      }
      return { status: 404, json: { message: "404 Not Found" } };
    });
    const map = tools({ fetch });
    const projects = await run(map, "gitlab_search_projects", { search: "app" });
    expect(projects).toEqual({ items: [{ id: 1001, pathWithNamespace: "acme/app", name: "app", description: "An app", webUrl: "https://gitlab.com/acme/app", defaultBranch: "main", visibility: "private" }], truncated: false });
    const issues = await run(map, "gitlab_list_issues", { projectId: "acme/app", state: "opened", labels: ["bug"] }) as { items: JsonObject[] };
    expect(issues.items[0]).toMatchObject({ iid: 7, title: "Crash on start", state: "opened", labels: ["bug", "p1"], author: "ada", assignees: ["grace"] });
    expect(JSON.stringify(issues)).not.toMatch(/avatar|email|_links|time_stats|references/);
    const issue = await run(map, "gitlab_get_issue", { projectId: 1001, issueIid: 7 }) as { notes: JsonObject[] } & JsonObject;
    expect(issue).toMatchObject({ iid: 7, description: "It crashes." });
    expect(issue.notes).toEqual([{ id: 1, body: "first", author: "grace", createdAt: "2026-01-03T00:00:00Z", system: false }]);
    expect(JSON.stringify(issue)).not.toMatch(/avatar|email|noteable_id/);
    const mrs = await run(map, "gitlab_list_merge_requests", { projectId: 1001 }) as { items: JsonObject[] };
    expect(mrs.items[0]).toMatchObject({ iid: 3, sourceBranch: "fix", targetBranch: "main", author: "ada" });
    const mr = await run(map, "gitlab_get_merge_request", { projectId: 1001, mergeRequestIid: 3 });
    expect(mr).toMatchObject({ iid: 3, description: "Fixes it", changesCount: "4" });
    expect(JSON.stringify(mr)).not.toMatch(/SECRET DIFF|diff_refs|runners_token/);
    expect(JSON.stringify(projects)).not.toContain("secret-runner");
  });

  it("caps text, notes and the JSON result and returns whole records only", async () => {
    const long = "x".repeat(50_000);
    const { fetch } = fakeFetch((request) => request.url.pathname.endsWith("/notes")
      ? { json: Array.from({ length: 100 }, (_, n) => ({ id: n, body: long, author: { username: "a" } })) }
      : request.url.pathname.endsWith("/raw")
        ? { text: "é".repeat(100_000) }
        : request.url.pathname.endsWith("/issues")
          ? { json: Array.from({ length: 25 }, (_, n) => ({ ...ISSUE, iid: n + 1, title: `t${n}`, description: long })) }
          : { json: { ...ISSUE, description: long } });
    const map = tools({ fetch });
    const issue = await run(map, "gitlab_get_issue", { projectId: 1001, issueIid: 7 }) as { description: string; notes: Array<{ body: string }> };
    expect(issue.description.length).toBeLessThan(10_000);
    expect(issue.notes.length).toBeLessThanOrEqual(20);
    expect(issue.notes.every((note) => note.body.length <= 2_000)).toBe(true);
    const list = await run(map, "gitlab_list_issues", { projectId: 1001 }) as { items: Array<{ iid: number }>; truncated: boolean };
    expect(JSON.stringify(list).length).toBeLessThanOrEqual(65_536);
    expect(list.items.length).toBeGreaterThan(0);
    list.items.forEach((item, index) => expect(item.iid).toBe(index + 1));
    const file = await run(map, "gitlab_get_file", { projectId: 1001, filePath: "src/a.txt", ref: "main" }) as { content: string; truncated: boolean };
    expect(file.truncated).toBe(true);
    expect(new TextEncoder().encode(file.content).length).toBeLessThanOrEqual(32_768);
    expect(file.content.includes("�")).toBe(false);
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "DELETE" ? { status: 204 } : { json: request.url.pathname.endsWith("/notes") ? { id: 55, body: "hi", author: { username: "bot" } } : ISSUE });
    const map = tools({ fetch });
    await run(map, "gitlab_create_issue", { projectId: "acme/app", title: "T", description: "D", labels: ["bug", "p1"] });
    await run(map, "gitlab_comment_issue", { projectId: 1001, issueIid: 7, body: "hi" });
    await run(map, "gitlab_comment_merge_request", { projectId: 1001, mergeRequestIid: 3, body: "lgtm" });
    await run(map, "gitlab_close_issue", { projectId: 1001, issueIid: 7 });
    const deleted = await run(map, "gitlab_delete_issue", { projectId: 1001, issueIid: 7 });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
      "POST /api/v4/projects/acme%2Fapp/issues",
      "POST /api/v4/projects/1001/issues/7/notes",
      "POST /api/v4/projects/1001/merge_requests/3/notes",
      "PUT /api/v4/projects/1001/issues/7",
      "DELETE /api/v4/projects/1001/issues/7"
    ]);
    expect(requests[0]!.rawUrl).toContain("/projects/acme%2Fapp/issues");
    expect(requests[0]!.body).toEqual({ title: "T", description: "D", labels: "bug,p1" });
    expect(requests[1]!.body).toEqual({ body: "hi" });
    expect(requests[2]!.body).toEqual({ body: "lgtm" });
    expect(requests[3]!.body).toEqual({ state_event: "close" });
    expect(requests[4]!.body).toBeUndefined();
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(deleted).toMatchObject({ deleted: true });
  });

  it("refuses an id or name that could change the request path, without calling GitLab", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const badProjects = ["", "a", "../x", "a/../b", "a//b", "a/b/", "/a/b", "a/b?x=1", "a/b#f", "a\\b", "a/b c", "a/%2e%2e", "a/b\n", "x".repeat(300), "a/.", "a/..", 0, -1, 1.5, {}, null, ["a/b"]];
    for (const projectId of badProjects) {
      await expect(run(map, "gitlab_list_issues", { projectId: projectId as never })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "gitlab_comment_issue", { projectId: projectId as never, issueIid: 1, body: "x" })).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const iid of ["1/../2", "1", "7?x", -1, 0, 1.5, 2 ** 60, null, {}]) {
      await expect(run(map, "gitlab_get_issue", { projectId: 1, issueIid: iid as never })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "gitlab_delete_issue", { projectId: 1, issueIid: iid as never })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "gitlab_get_merge_request", { projectId: 1, mergeRequestIid: iid as never })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "gitlab_list_issues", { projectId: 1, state: "bogus" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "gitlab_list_merge_requests", { projectId: 1, state: "bogus" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "gitlab_search_projects", { search: "x".repeat(1000) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "gitlab_search_projects", {})).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "gitlab_create_issue", { projectId: 1, title: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "gitlab_create_issue", { projectId: 1, title: "t".repeat(300) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "gitlab_create_issue", { projectId: 1, title: "t", labels: ["a,b"] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "gitlab_comment_issue", { projectId: 1, issueIid: 1, body: "x".repeat(100_000) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "gitlab_comment_issue", { projectId: 1, issueIid: 1, body: "" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const cases: Array<[number, string, JsonObject]> = [
      [401, "unauthorized", { message: `401 Unauthorized ${TOKEN}` }],
      [403, "forbidden", { error: "insufficient_scope", error_description: `leaks ${TOKEN}` }],
      [404, "not_found", { message: "404 Project Not Found: SECRET-QUERY" }],
      [429, "rate_limited", { message: "Retry later" }],
      [500, "http_error", { message: "boom SECRET-BODY" }],
      [302, "http_error", { message: "moved" }]
    ];
    for (const [status, code, body] of cases) {
      const { fetch, requests } = fakeFetch(() => ({ status, json: body }));
      const error = await run(tools({ fetch }), "gitlab_search_projects", { search: "SECRET-QUERY" }).catch((e: unknown) => e) as InstanceType<typeof GitLabModule.GitLabToolError>;
      expect(error).toBeInstanceOf(gitlab.GitLabToolError);
      expect(error.code).toBe(code);
      expect(error.status).toBe(status);
      expect(error.message).toContain(String(status));
      expect(error.message).not.toMatch(/SECRET|fixture-gitlab-token|Retry later|moved|boom/);
      expect(requests).toHaveLength(1);
    }
    const scoped = fakeFetch(() => ({ status: 403, json: { error: "insufficient_scope", error_description: "x" } }));
    const error = await run(tools({ fetch: scoped.fetch }), "gitlab_search_projects", { search: "a" }).catch((e: unknown) => e) as InstanceType<typeof GitLabModule.GitLabToolError>;
    expect(error.gitlabCode).toBe("insufficient_scope");
    expect(error.message).toContain("insufficient_scope");
    const notJson = fakeFetch(() => ({ text: "<html>" }));
    await expect(run(tools({ fetch: notJson.fetch }), "gitlab_get_issue", { projectId: 1, issueIid: 1 })).rejects.toMatchObject({ code: "invalid_response" });
    const wrongShape = fakeFetch(() => ({ json: { not: "a list" } }));
    await expect(run(tools({ fetch: wrongShape.fetch }), "gitlab_search_projects", { search: "a" })).rejects.toMatchObject({ code: "invalid_response" });
    const hung: GitLabFetch = (_url, init) => new Promise((_resolve, reject) => { init.signal.addEventListener("abort", () => reject(new Error("aborted"))); });
    await expect(run(tools({ fetch: hung, timeoutMs: 20 }), "gitlab_search_projects", { search: "a" })).rejects.toMatchObject({ code: "timeout" });
    const broken: GitLabFetch = async () => { throw new Error(`connect failed ${TOKEN}`); };
    const failure = await run(tools({ fetch: broken }), "gitlab_search_projects", { search: "a" }).catch((e: unknown) => e) as Error;
    expect(failure.message).not.toContain(TOKEN);
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    let n = 0;
    const getToken = vi.fn(async () => `fixture-token-${++n}`);
    const map = new Map(gitlab.createGitLabTools({ getToken, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "gitlab_search_projects", { search: "a" });
    await run(map, "gitlab_search_projects", { search: "b" });
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(requests.map((r) => r.headers["PRIVATE-TOKEN"])).toEqual(["fixture-token-1", "fixture-token-2"]);
    const rejecting = new Map(gitlab.createGitLabTools({ getToken: async () => { throw new Error("vault says SECRET-VAULT"); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(rejecting, "gitlab_search_projects", { search: "a" }).catch((e: unknown) => e) as Error & { code: string };
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("SECRET-VAULT");
    const unusable = new Map(gitlab.createGitLabTools({ getToken: () => "has space", fetch }).map((tool) => [tool.name, tool]));
    await expect(run(unusable, "gitlab_search_projects", { search: "a" })).rejects.toMatchObject({ code: "credential_unavailable" });
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    const base = { token: TOKEN, readOnly: true, allowDelete: false, baseUrl: "https://evil.example", maxResults: 1, timeoutMs: -5 };
    const inherited = Object.create(base) as GitLabToolsOptions;
    expect(() => gitlab.createGitLabTools(inherited)).toThrow(/exactly one/);
    const own = Object.assign(Object.create(base) as object, { token: TOKEN, fetch }) as GitLabToolsOptions;
    const map = new Map(gitlab.createGitLabTools(own).map((tool) => [tool.name, tool]));
    expect([...map.keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    await run(map, "gitlab_search_projects", Object.create({ search: "inherited" }) as JsonObject).then(
      () => expect.unreachable(),
      (error: unknown) => expect(error).toMatchObject({ code: "invalid_input" })
    );
    await run(map, "gitlab_list_issues", Object.assign(Object.create({ state: "bogus" }) as object, { projectId: 1 }) as JsonObject);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.origin).toBe("https://gitlab.com");
    expect(requests[0]!.url.searchParams.get("state")).toBeNull();
    await expect(run(map, "gitlab_create_issue", Object.create({ projectId: 1, title: "t" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(1);
  });

  it("refuses a write when no approveTool handler is configured, and GitLab is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: 55, body: "hi" } }));
    const model = scriptedModel({ id: "gitlab-write-model", turns: [
      { toolCalls: [{ id: "call-1", name: "gitlab_comment_issue", arguments: { projectId: 1001, issueIid: 7, body: "hi" } }] },
      "Done."
    ] });
    const output = await runAgent({ name: "Triage", model: model.id, tools: gitlab.createGitLabTools({ token: TOKEN, fetch }) }, "Comment on issue 7.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "gitlab_comment_issue", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool before a delete, and calls GitLab only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204 }));
    const turns = () => scriptedModel({ id: `gitlab-delete-model-${requests.length}`, turns: [
      { toolCalls: [{ id: "call-1", name: "gitlab_delete_issue", arguments: { projectId: 1001, issueIid: 7 } }] },
      "Done."
    ] });
    const refused = vi.fn(() => ({ approved: false, reason: "no" }));
    let model = turns();
    await runAgent({ name: "Triage", model: model.id, tools: gitlab.createGitLabTools({ token: TOKEN, fetch }) }, "Delete issue 7.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "gitlab_delete_issue", risk: "critical" });
    expect(requests).toHaveLength(0);
    model = turns();
    const approved = await runAgent({ name: "Triage", model: model.id, tools: gitlab.createGitLabTools({ token: TOKEN, fetch }) }, "Delete issue 7.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true });
    expect(requests.map((r) => r.method)).toEqual(["DELETE"]);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const controller = new AbortController();
    controller.abort();
    await expect(run(tools({ fetch }), "gitlab_search_projects", { search: "a" }, { signal: controller.signal } as ToolExecutionContext))
      .rejects.toMatchObject({ code: "aborted" });
    await expect(run(tools({ fetch }), "gitlab_comment_issue", { projectId: 1, issueIid: 1, body: "x" }, { signal: controller.signal } as ToolExecutionContext))
      .rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const live = new AbortController();
    const slow: GitLabFetch = (_url, init) => new Promise((_resolve, reject) => { init.signal.addEventListener("abort", () => reject(new Error("x"))); });
    const pending = run(tools({ fetch: slow }), "gitlab_search_projects", { search: "a" }, { signal: live.signal } as ToolExecutionContext);
    live.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
  });

  it("refuses a baseUrl that is not an https origin", () => {
    for (const bad of [
      "http://gitlab.example.com", "ftp://gitlab.example.com", "gitlab.example.com", "https://gitlab.example.com/api/v4", "https://gitlab.example.com/sub",
      "https://user:pass@gitlab.example.com", "https://gitlab.example.com?x=1", "https://gitlab.example.com/#frag", "https://", "", 5, null
    ]) {
      expect(() => gitlab.createGitLabTools({ token: TOKEN, baseUrl: bad as string })).toThrow(TypeError);
    }
    for (const good of ["https://gitlab.com", "https://gitlab.com/", "https://git.example.com:8443"]) {
      expect(() => gitlab.createGitLabTools({ token: TOKEN, baseUrl: good })).not.toThrow();
    }
  });

  it("get_file refuses a path with dot segments and encodes the file path as one segment", async () => {
    const { fetch, requests } = fakeFetch(() => ({ text: "hello\n" }));
    const map = tools({ fetch });
    for (const filePath of ["../etc/passwd", "a/../b", "a/./b", "/etc/passwd", "a//b", "..", ".", "a/b/..", "", "a\\b", "a\0b", "x".repeat(2000)]) {
      await expect(run(map, "gitlab_get_file", { projectId: 1001, filePath, ref: "main" })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "gitlab_get_file", { projectId: 1001, filePath: "a.txt" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "gitlab_get_file", { projectId: 1001, filePath: "a.txt", ref: "a\nb" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
    const file = await run(map, "gitlab_get_file", { projectId: "acme/app", filePath: "docs/my file#1.md", ref: "feature/x" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.rawUrl).toContain("/projects/acme%2Fapp/repository/files/docs%2Fmy%20file%231.md/raw?ref=feature%2Fx");
    expect(file).toMatchObject({ filePath: "docs/my file#1.md", ref: "feature/x", content: "hello\n", truncated: false });
    const binary = fakeFetch(() => ({ text: "PNG\0\u0001data" }));
    await expect(run(tools({ fetch: binary.fetch }), "gitlab_get_file", { projectId: 1, filePath: "a.png", ref: "main" })).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("reads a file or an error body from its stream only up to the cap, cancels the rest and does not call text()", async () => {
    const streamed = (status: number) => {
      const counts = { reads: 0, cancels: 0, texts: 0 };
      const chunk = new TextEncoder().encode("a".repeat(16_384));
      const fetch: GitLabFetch = async () => ({
        status,
        ok: status >= 200 && status < 300,
        headers: { get: () => null },
        body: {
          getReader: () => {
            let cancelled = false;
            return {
              read: async () => {
                counts.reads += 1;
                // Finite: stops after cancel, or after 200 chunks (about 3 MB) when nothing cancels.
                return cancelled || counts.reads > 200 ? { done: true } : { done: false, value: chunk };
              },
              cancel: async () => { counts.cancels += 1; cancelled = true; }
            };
          }
        },
        text: async () => { counts.texts += 1; return "a".repeat(2_000_000); }
      });
      return { fetch, counts };
    };
    const file = streamed(200);
    const result = await run(tools({ fetch: file.fetch }), "gitlab_get_file", { projectId: 1001, filePath: "big.txt", ref: "main" }) as { content: string; truncated: boolean };
    expect(file.counts.texts).toBe(0);
    expect(file.counts.reads).toBeLessThanOrEqual(4);
    expect(file.counts.cancels).toBe(1);
    expect(result.truncated).toBe(true);
    expect(new TextEncoder().encode(result.content).length).toBeLessThanOrEqual(32_768);
    const failing = streamed(500);
    await expect(run(tools({ fetch: failing.fetch }), "gitlab_get_issue", { projectId: 1001, issueIid: 7 })).rejects.toMatchObject({ code: "http_error", status: 500 });
    expect(failing.counts.texts).toBe(0);
    expect(failing.counts.reads).toBeLessThanOrEqual(6);
    expect(failing.counts.cancels).toBe(1);
  });

  it("refuses a numeric-string project id of 0 or with a leading zero, without calling GitLab", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    const map = tools({ fetch });
    for (const projectId of ["0", "007", "00"]) {
      await expect(run(map, "gitlab_list_issues", { projectId })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
    await run(map, "gitlab_list_issues", { projectId: "1001" });
    expect(requests[0]!.url.pathname).toBe("/api/v4/projects/1001/issues");
  });
});
