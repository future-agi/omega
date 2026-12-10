import { describe, expect, it } from "vitest";
import { OmegaRuntime, ProviderRegistry, ToolRegistry } from "../index.js";
import type { JsonObject, JsonValue, ModelProvider, ModelResponse, ToolCall, ToolDefinition, ToolExecutionContext } from "../types.js";
import type { GitHubFetch, GitHubToolsOptions } from "./github.js";

const TOKEN = "fixture-github-token-not-real";

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: unknown;
}

interface FakeReply {
  readonly status?: number;
  readonly body?: unknown;
  readonly link?: string;
}

/** A fetch stand-in that records each request and answers from a queue, one reply per call. */
function fakeFetch(replies: FakeReply[]): { fetch: GitHubFetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetch: GitHubFetch = async (url, init) => {
    requests.push({
      url,
      method: init?.method ?? "GET",
      headers: { ...(init?.headers ?? {}) },
      ...(init?.body === undefined ? {} : { body: JSON.parse(init.body) as unknown })
    });
    const reply = replies.shift() ?? { status: 500, body: {} };
    const status = reply.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name: string) => (name.toLowerCase() === "link" ? reply.link ?? null : null) },
      json: async () => reply.body,
      text: async () => JSON.stringify(reply.body ?? null)
    };
  };
  return { fetch, requests };
}

async function githubTools(options: GitHubToolsOptions): Promise<Map<string, ToolDefinition>> {
  const { createGitHubTools } = await import("./github.js");
  return new Map(createGitHubTools(options).map((tool) => [tool.name, tool]));
}

function context(signal?: AbortSignal): ToolExecutionContext {
  return (signal === undefined ? {} : { signal }) as unknown as ToolExecutionContext;
}

async function call(tools: Map<string, ToolDefinition>, name: string, input: JsonObject, signal?: AbortSignal): Promise<JsonValue> {
  const tool = tools.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return await tool.execute(input, context(signal));
}

const READ_TOOLS = [
  "github_get_repo",
  "github_list_issues",
  "github_list_pull_requests",
  "github_search_issues",
  "github_get_issue",
  "github_get_pull_request",
  "github_get_file",
  "github_search_code"
];
const WRITE_TOOLS = ["github_create_issue", "github_comment", "github_put_file", "github_create_pull_request"];

const ISSUE = {
  number: 7,
  title: "Crash on start",
  state: "open",
  user: { login: "ada" },
  labels: [{ name: "bug" }, "triage"],
  assignees: [{ login: "lin" }],
  comments: 2,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
  closed_at: null,
  html_url: "https://github.com/acme/app/issues/7",
  body: "It crashes.",
  node_id: "dropped",
  reactions: { total_count: 3 }
};

describe("createGitHubTools: tool set and annotations", () => {
  it("returns the read and write tools with their annotations", async () => {
    const tools = await githubTools({ token: TOKEN, fetch: fakeFetch([]).fetch });
    expect([...tools.keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    for (const name of READ_TOOLS) {
      const annotations = tools.get(name)?.annotations;
      expect(annotations, name).toMatchObject({ readOnly: true, openWorld: true, risk: "low" });
      expect(annotations?.destructive, name).toBeUndefined();
      expect(annotations?.auth, name).toEqual([{ type: "http", scheme: "bearer", name: "github" , description: expect.any(String) }]);
    }
    for (const name of WRITE_TOOLS) {
      const annotations = tools.get(name)?.annotations;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true, risk: "high" });
      expect(annotations?.readOnly, name).toBeUndefined();
      expect(annotations?.approval, name).toBeUndefined();
    }
    expect(tools.get("github_get_file")?.annotations?.dataClasses).toEqual(["source-code"]);
    expect(tools.get("github_put_file")?.annotations?.dataClasses).toEqual(["source-code"]);
  });

  it("gives every tool an object input schema that closes extra properties", async () => {
    const tools = await githubTools({ fetch: fakeFetch([]).fetch });
    for (const tool of tools.values()) {
      expect(tool.inputSchema.type, tool.name).toBe("object");
      expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
      expect(tool.description.length, tool.name).toBeGreaterThan(20);
    }
  });

  it("refuses both a token and getToken, and a non-https base URL", async () => {
    const { createGitHubTools } = await import("./github.js");
    expect(() => createGitHubTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(/token or getToken/);
    expect(() => createGitHubTools({ baseUrl: "http://github.example.com/api/v3" })).toThrow(/https/);
    expect(() => createGitHubTools({ baseUrl: "https://user:pw@github.example.com/api/v3" })).toThrow(/credentials/);
  });
});

describe("createGitHubTools: request shapes and projections", () => {
  it("github_get_repo sends GET with the bearer header and projects the repository", async () => {
    const { fetch, requests } = fakeFetch([{ body: {
      full_name: "acme/app", description: "An app", private: false, default_branch: "main", stargazers_count: 5,
      forks_count: 1, open_issues_count: 2, language: "TypeScript", topics: ["cli"], archived: false,
      html_url: "https://github.com/acme/app", pushed_at: "2026-01-03T00:00:00Z", owner: { login: "acme", id: 1 }
    } }]);
    const tools = await githubTools({ token: TOKEN, fetch });
    const result = await call(tools, "github_get_repo", { owner: "acme", repo: "app" });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ url: "https://api.github.com/repos/acme/app", method: "GET" });
    expect(requests[0]?.headers).toMatchObject({
      authorization: `Bearer ${TOKEN}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28"
    });
    expect(result).toEqual({
      fullName: "acme/app", description: "An app", private: false, defaultBranch: "main", stars: 5, forks: 1,
      openIssues: 2, language: "TypeScript", topics: ["cli"], archived: false, url: "https://github.com/acme/app",
      pushedAt: "2026-01-03T00:00:00Z"
    });
  });

  it("github_list_issues sends state, labels and capped paging and reports hasMore from the Link header", async () => {
    const { fetch, requests } = fakeFetch([{
      body: [ISSUE, { ...ISSUE, number: 8, pull_request: { url: "x" } }],
      link: '<https://api.github.com/repos/acme/app/issues?page=3>; rel="next"'
    }]);
    const tools = await githubTools({ token: TOKEN, fetch, maxPerPage: 50 });
    const result = await call(tools, "github_list_issues", { owner: "acme", repo: "app", state: "all", labels: ["bug", "p1"], perPage: 500, page: 2 });
    const url = new URL(requests[0]?.url ?? "");
    expect(url.pathname).toBe("/repos/acme/app/issues");
    expect(Object.fromEntries(url.searchParams)).toEqual({ state: "all", labels: "bug,p1", per_page: "50", page: "2" });
    expect(result).toEqual({
      items: [
        { number: 7, title: "Crash on start", state: "open", author: "ada", labels: ["bug", "triage"], assignees: ["lin"],
          comments: 2, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", closedAt: null,
          url: "https://github.com/acme/app/issues/7", isPullRequest: false },
        { number: 8, title: "Crash on start", state: "open", author: "ada", labels: ["bug", "triage"], assignees: ["lin"],
          comments: 2, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", closedAt: null,
          url: "https://github.com/acme/app/issues/7", isPullRequest: true }
      ],
      page: 2,
      perPage: 50,
      hasMore: true
    });
  });

  it("github_list_issues refuses a page past the page cap", async () => {
    const { fetch, requests } = fakeFetch([]);
    const tools = await githubTools({ fetch });
    await expect(call(tools, "github_list_issues", { owner: "acme", repo: "app", page: 11 })).rejects.toThrow(/page/);
    expect(requests).toHaveLength(0);
  });

  it("github_list_pull_requests sends state, base and head and projects branches", async () => {
    const { fetch, requests } = fakeFetch([{ body: [{
      number: 3, title: "Add x", state: "open", draft: true, user: { login: "ada" }, merged_at: null,
      head: { ref: "feat", sha: "abc", repo: { full_name: "ada/app" } }, base: { ref: "main", sha: "def" },
      created_at: "c", updated_at: "u", html_url: "https://github.com/acme/app/pull/3", body: "long"
    }] }]);
    const tools = await githubTools({ fetch });
    const result = await call(tools, "github_list_pull_requests", { owner: "acme", repo: "app", state: "open", base: "main", head: "ada:feat" });
    const url = new URL(requests[0]?.url ?? "");
    expect(url.pathname).toBe("/repos/acme/app/pulls");
    expect(Object.fromEntries(url.searchParams)).toEqual({ state: "open", base: "main", head: "ada:feat", per_page: "30", page: "1" });
    expect(requests[0]?.headers.authorization).toBeUndefined();
    expect(result).toEqual({
      items: [{ number: 3, title: "Add x", state: "open", draft: true, merged: false, author: "ada", head: "feat", base: "main",
        createdAt: "c", updatedAt: "u", url: "https://github.com/acme/app/pull/3" }],
      page: 1,
      perPage: 30,
      hasMore: false
    });
  });

  it("github_search_issues scopes the query by kind and projects the total", async () => {
    const { fetch, requests } = fakeFetch([{ body: { total_count: 41, incomplete_results: false, items: [ISSUE] } }]);
    const tools = await githubTools({ fetch });
    const result = await call(tools, "github_search_issues", { query: "repo:acme/app crash", kind: "pr", perPage: 5 });
    const url = new URL(requests[0]?.url ?? "");
    expect(url.pathname).toBe("/search/issues");
    expect(Object.fromEntries(url.searchParams)).toEqual({ q: "repo:acme/app crash is:pr", per_page: "5", page: "1" });
    expect(result).toMatchObject({ totalCount: 41, incompleteResults: false, page: 1, perPage: 5 });
    expect((result as { items: unknown[] }).items).toHaveLength(1);
  });

  it("github_get_issue fetches the issue and its comments, capping bodies and comments", async () => {
    const { fetch, requests } = fakeFetch([
      { body: { ...ISSUE, body: "x".repeat(50) } },
      { body: [
        { id: 11, user: { login: "lin" }, body: "y".repeat(50), created_at: "c1", html_url: "https://github.com/c/11", node_id: "n" },
        { id: 12, user: null, body: "short", created_at: "c2", html_url: "https://github.com/c/12" }
      ] }
    ]);
    const tools = await githubTools({ fetch, maxBodyChars: 10, maxComments: 2 });
    const result = await call(tools, "github_get_issue", { owner: "acme", repo: "app", number: 7 });
    expect(requests.map((request) => request.url)).toEqual([
      "https://api.github.com/repos/acme/app/issues/7",
      "https://api.github.com/repos/acme/app/issues/7/comments?per_page=2&page=1"
    ]);
    expect(result).toMatchObject({
      number: 7, body: "xxxxxxxxxx", bodyTruncated: true,
      commentList: [
        { id: 11, author: "lin", body: "yyyyyyyyyy", bodyTruncated: true, createdAt: "c1", url: "https://github.com/c/11" },
        { id: 12, author: null, body: "short", createdAt: "c2", url: "https://github.com/c/12" }
      ]
    });
  });

  it("github_get_issue skips the comments request when includeComments is false", async () => {
    const { fetch, requests } = fakeFetch([{ body: ISSUE }]);
    const tools = await githubTools({ fetch });
    const result = await call(tools, "github_get_issue", { owner: "acme", repo: "app", number: 7, includeComments: false });
    expect(requests).toHaveLength(1);
    expect((result as JsonObject).commentList).toBeUndefined();
  });

  it("github_get_pull_request fetches the pull request and its conversation comments", async () => {
    const { fetch, requests } = fakeFetch([
      { body: {
        number: 3, title: "Add x", state: "closed", draft: false, user: { login: "ada" }, merged_at: "m", merged: true,
        head: { ref: "feat", sha: "abc" }, base: { ref: "main", sha: "def" }, body: "Adds x", additions: 4, deletions: 1,
        changed_files: 2, mergeable: null, created_at: "c", updated_at: "u", html_url: "https://github.com/acme/app/pull/3"
      } },
      { body: [] }
    ]);
    const tools = await githubTools({ fetch });
    const result = await call(tools, "github_get_pull_request", { owner: "acme", repo: "app", number: 3 });
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual(["/repos/acme/app/pulls/3", "/repos/acme/app/issues/3/comments"]);
    expect(result).toEqual({
      number: 3, title: "Add x", state: "closed", draft: false, merged: true, author: "ada", head: "feat", headSha: "abc",
      base: "main", body: "Adds x", additions: 4, deletions: 1, changedFiles: 2, createdAt: "c", updatedAt: "u",
      url: "https://github.com/acme/app/pull/3", commentList: []
    });
  });

  it("github_get_file decodes a file, encodes the path and ref, and caps the content", async () => {
    const text = "line one\nline two\n";
    const { fetch, requests } = fakeFetch([{ body: {
      type: "file", path: "docs/read me.md", sha: "s1", size: text.length, encoding: "base64",
      content: Buffer.from(text).toString("base64").replace(/(.{8})/g, "$1\n")
    } }]);
    const tools = await githubTools({ fetch, maxFileBytes: 8 });
    const result = await call(tools, "github_get_file", { owner: "acme", repo: "app", path: "docs/read me.md", ref: "release/1" });
    expect(requests[0]?.url).toBe("https://api.github.com/repos/acme/app/contents/docs/read%20me.md?ref=release%2F1");
    expect(result).toEqual({ type: "file", path: "docs/read me.md", sha: "s1", size: text.length, content: "line one", truncated: true });
  });

  it("github_get_file lists a directory and withholds binary content", async () => {
    const { fetch } = fakeFetch([
      { body: [{ type: "file", name: "a.ts", path: "src/a.ts", size: 3, sha: "x", download_url: "d" }, { type: "dir", name: "lib", path: "src/lib", size: 0 }] },
      { body: { type: "file", path: "logo.png", sha: "s2", size: 4, encoding: "base64", content: Buffer.from([0x89, 0, 1, 2]).toString("base64") } }
    ]);
    const tools = await githubTools({ fetch });
    expect(await call(tools, "github_get_file", { owner: "acme", repo: "app", path: "src" })).toEqual({
      type: "dir", path: "src", entries: [{ name: "a.ts", path: "src/a.ts", type: "file", size: 3 }, { name: "lib", path: "src/lib", type: "dir", size: 0 }]
    });
    expect(await call(tools, "github_get_file", { owner: "acme", repo: "app", path: "logo.png" })).toEqual({
      type: "file", path: "logo.png", sha: "s2", size: 4, binary: true
    });
  });

  it("github_get_file refuses a path that climbs out of the repository", async () => {
    const { fetch, requests } = fakeFetch([]);
    const tools = await githubTools({ fetch });
    await expect(call(tools, "github_get_file", { owner: "acme", repo: "app", path: "a/../../secrets" })).rejects.toThrow(/path/);
    await expect(call(tools, "github_get_repo", { owner: "acme/../x", repo: "app" })).rejects.toThrow(/owner/);
    expect(requests).toHaveLength(0);
  });

  it("github_search_issues adds is:issue by default and keeps a qualifier the query has", async () => {
    const { fetch, requests } = fakeFetch([
      { body: { total_count: 0, incomplete_results: false, items: [] } },
      { body: { total_count: 0, incomplete_results: false, items: [] } }
    ]);
    const tools = await githubTools({ fetch });
    await call(tools, "github_search_issues", { query: "repo:acme/app crash" });
    await call(tools, "github_search_issues", { query: "repo:acme/app is:pr crash", kind: "issue" });
    expect(requests.map((request) => new URL(request.url).searchParams.get("q"))).toEqual(["repo:acme/app crash is:issue", "repo:acme/app is:pr crash"]);
  });

  it("caps list results, comments and page size whatever GitHub sends back", async () => {
    const many = [ISSUE, { ...ISSUE, number: 8 }, { ...ISSUE, number: 9 }];
    const comment = { id: 1, user: { login: "lin" }, body: "c", created_at: "c", html_url: "u" };
    const { fetch, requests } = fakeFetch([
      { body: many },
      { body: { total_count: 3, incomplete_results: false, items: many } },
      { body: ISSUE },
      { body: [comment, { ...comment, id: 2 }, { ...comment, id: 3 }] },
      { body: [] }
    ]);
    const tools = await githubTools({ fetch, maxComments: 2, maxPerPage: 1000 });
    expect((await call(tools, "github_list_issues", { owner: "acme", repo: "app", perPage: 2 }) as { items: unknown[] }).items).toHaveLength(2);
    expect((await call(tools, "github_search_issues", { query: "x", perPage: 2 }) as { items: unknown[] }).items).toHaveLength(2);
    expect((await call(tools, "github_get_issue", { owner: "acme", repo: "app", number: 7 }) as { commentList: unknown[] }).commentList).toHaveLength(2);
    await call(tools, "github_list_pull_requests", { owner: "acme", repo: "app" });
    expect(new URL(requests[4]?.url ?? "").searchParams.get("per_page")).toBe("100");
  });

  it("github_get_file cuts a long file on a UTF-8 character boundary", async () => {
    const { fetch } = fakeFetch([{ body: { type: "file", path: "a.txt", sha: "s", size: 3, encoding: "base64", content: Buffer.from("aé").toString("base64") } }]);
    const tools = await githubTools({ fetch, maxFileBytes: 2 });
    expect(await call(tools, "github_get_file", { owner: "acme", repo: "app", path: "a.txt" })).toMatchObject({ content: "a", truncated: true });
  });

  it("github_search_code sends the query and projects matches", async () => {
    const { fetch, requests } = fakeFetch([{ body: { total_count: 1, incomplete_results: false, items: [
      { name: "a.ts", path: "src/a.ts", sha: "x", html_url: "https://github.com/acme/app/blob/main/src/a.ts", repository: { full_name: "acme/app", id: 2 }, score: 1 }
    ] } }]);
    const tools = await githubTools({ token: TOKEN, fetch });
    const result = await call(tools, "github_search_code", { query: "createApp repo:acme/app" });
    expect(Object.fromEntries(new URL(requests[0]?.url ?? "").searchParams)).toEqual({ q: "createApp repo:acme/app", per_page: "30", page: "1" });
    expect(result).toEqual({
      totalCount: 1, incompleteResults: false, page: 1, perPage: 30, hasMore: false,
      items: [{ path: "src/a.ts", repository: "acme/app", sha: "x", url: "https://github.com/acme/app/blob/main/src/a.ts" }]
    });
  });

  it("github_create_issue POSTs the title, body, labels and assignees", async () => {
    const { fetch, requests } = fakeFetch([{ status: 201, body: { ...ISSUE, number: 9, title: "New" } }]);
    const tools = await githubTools({ token: TOKEN, fetch });
    const result = await call(tools, "github_create_issue", { owner: "acme", repo: "app", title: "New", body: "Details", labels: ["bug"], assignees: ["ada"] });
    expect(requests[0]).toMatchObject({
      url: "https://api.github.com/repos/acme/app/issues", method: "POST",
      body: { title: "New", body: "Details", labels: ["bug"], assignees: ["ada"] }
    });
    expect(requests[0]?.headers["content-type"]).toBe("application/json");
    expect(result).toEqual({ number: 9, title: "New", state: "open", url: "https://github.com/acme/app/issues/7" });
  });

  it("github_comment POSTs a comment on an issue or pull request", async () => {
    const { fetch, requests } = fakeFetch([{ status: 201, body: { id: 99, html_url: "https://github.com/c/99", body: "Thanks" } }]);
    const tools = await githubTools({ token: TOKEN, fetch });
    const result = await call(tools, "github_comment", { owner: "acme", repo: "app", number: 3, body: "Thanks" });
    expect(requests[0]).toMatchObject({ url: "https://api.github.com/repos/acme/app/issues/3/comments", method: "POST", body: { body: "Thanks" } });
    expect(result).toEqual({ id: 99, url: "https://github.com/c/99" });
  });

  it("github_put_file PUTs base64 content on the named branch with the message and sha", async () => {
    const { fetch, requests } = fakeFetch([{ status: 200, body: {
      content: { path: "README.md", sha: "new" }, commit: { sha: "c0ffee", html_url: "https://github.com/acme/app/commit/c0ffee" }
    } }]);
    const tools = await githubTools({ token: TOKEN, fetch });
    const result = await call(tools, "github_put_file", {
      owner: "acme", repo: "app", path: "README.md", content: "héllo\n", branch: "docs", message: "Update README", sha: "old"
    });
    expect(requests[0]).toMatchObject({
      url: "https://api.github.com/repos/acme/app/contents/README.md", method: "PUT",
      body: { message: "Update README", content: Buffer.from("héllo\n").toString("base64"), branch: "docs", sha: "old" }
    });
    expect(result).toEqual({ path: "README.md", sha: "new", commitSha: "c0ffee", commitUrl: "https://github.com/acme/app/commit/c0ffee", created: false });
  });

  it("github_put_file requires a branch and a message", async () => {
    const { fetch, requests } = fakeFetch([]);
    const tools = await githubTools({ token: TOKEN, fetch });
    await expect(call(tools, "github_put_file", { owner: "acme", repo: "app", path: "a", content: "x", message: "m" })).rejects.toThrow(/branch/);
    await expect(call(tools, "github_put_file", { owner: "acme", repo: "app", path: "a", content: "x", branch: "b" })).rejects.toThrow(/message/);
    expect(requests).toHaveLength(0);
  });

  it("github_create_pull_request POSTs head, base, title, body and draft", async () => {
    const { fetch, requests } = fakeFetch([{ status: 201, body: {
      number: 4, state: "open", draft: true, html_url: "https://github.com/acme/app/pull/4", head: { ref: "feat" }, base: { ref: "main" }
    } }]);
    const tools = await githubTools({ token: TOKEN, fetch });
    const result = await call(tools, "github_create_pull_request", { owner: "acme", repo: "app", title: "Add x", head: "feat", base: "main", body: "Why", draft: true });
    expect(requests[0]).toMatchObject({
      url: "https://api.github.com/repos/acme/app/pulls", method: "POST",
      body: { title: "Add x", head: "feat", base: "main", body: "Why", draft: true }
    });
    expect(result).toEqual({ number: 4, state: "open", draft: true, head: "feat", base: "main", url: "https://github.com/acme/app/pull/4" });
  });

  it("uses a GitHub Enterprise Server base URL and a getToken callback", async () => {
    const { fetch, requests } = fakeFetch([{ body: { full_name: "acme/app" } }]);
    let asked = 0;
    const tools = await githubTools({ baseUrl: "https://github.example.com/api/v3/", getToken: async () => { asked += 1; return TOKEN; }, fetch });
    await call(tools, "github_get_repo", { owner: "acme", repo: "app" });
    expect(requests[0]?.url).toBe("https://github.example.com/api/v3/repos/acme/app");
    expect(requests[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(asked).toBe(1);
  });
});

describe("createGitHubTools: errors carry no payload and no credential", () => {
  it("throws a GitHubApiError with only the status and vendor code", async () => {
    const { GitHubApiError } = await import("./github.js");
    const { fetch } = fakeFetch([{ status: 422, body: {
      message: `Validation Failed for ${TOKEN}`, errors: [{ resource: "Issue", code: "missing_field", field: "title" }],
      documentation_url: "https://docs.github.com/rest"
    } }]);
    const tools = await githubTools({ token: TOKEN, fetch });
    const error = await call(tools, "github_create_issue", { owner: "acme", repo: "app", title: "x" }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitHubApiError);
    expect(error).toMatchObject({ status: 422, code: "missing_field" });
    const text = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack ?? ""}`;
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("Validation Failed");
  });

  it("drops a vendor code that is not a plain identifier", async () => {
    const { fetch } = fakeFetch([{ status: 403, body: { message: "rate limited", errors: [{ code: TOKEN.toUpperCase() + " leak" }] } }]);
    const tools = await githubTools({ token: TOKEN, fetch });
    const error = await call(tools, "github_get_repo", { owner: "acme", repo: "app" }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toMatchObject({ status: 403, code: undefined });
    expect(String((error as Error).message)).toBe("GitHub request failed with HTTP 403.");
  });

  it("keeps the token out of a network error from fetch", async () => {
    const fetch: GitHubFetch = async (_url, init) => { throw new Error(`socket closed: ${init?.headers?.authorization ?? ""}`); };
    const tools = await githubTools({ token: TOKEN, fetch });
    const error = await call(tools, "github_get_repo", { owner: "acme", repo: "app" }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toMatchObject({ status: 0, code: "network_error" });
    expect(`${String(error)} ${(error as Error).stack ?? ""} ${JSON.stringify(error)}`).not.toContain(TOKEN);
  });

  it("keeps the token out of a failed getToken", async () => {
    const tools = await githubTools({ getToken: () => { throw new Error(`vault said ${TOKEN}`); }, fetch: fakeFetch([]).fetch });
    const error = await call(tools, "github_get_repo", { owner: "acme", repo: "app" }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toMatchObject({ status: 0, code: "credential_unavailable" });
    expect(`${String(error)} ${(error as Error).stack ?? ""}`).not.toContain(TOKEN);
  });

  it("aborts on the run's signal and on the timeout", async () => {
    let entered = (): void => undefined;
    const hanging: GitHubFetch = (_url, init) => new Promise((_resolve, reject) => {
      entered();
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    const timed = await githubTools({ fetch: hanging, timeoutMs: 20 });
    await expect(call(timed, "github_get_repo", { owner: "acme", repo: "app" })).rejects.toMatchObject({ code: "timeout" });
    const cancellable = await githubTools({ fetch: hanging, timeoutMs: 60_000 });
    const before = new AbortController();
    before.abort();
    await expect(call(cancellable, "github_get_repo", { owner: "acme", repo: "app" }, before.signal)).rejects.toMatchObject({ code: "aborted" });
    const during = new AbortController();
    const inFlight = new Promise<void>((resolve) => { entered = resolve; });
    const pending = call(cancellable, "github_get_repo", { owner: "acme", repo: "app" }, during.signal);
    await inFlight;
    during.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
  });

  it("times out a getToken that never answers and a body that never arrives", async () => {
    const neverToken = await githubTools({ getToken: () => new Promise<string>(() => undefined), fetch: fakeFetch([]).fetch, timeoutMs: 20 });
    await expect(call(neverToken, "github_get_repo", { owner: "acme", repo: "app" })).rejects.toMatchObject({ code: "timeout" });
    const stalledBody: GitHubFetch = async () => ({ ok: true, status: 200, json: () => new Promise<unknown>(() => undefined) });
    const stalled = await githubTools({ fetch: stalledBody, timeoutMs: 20 });
    await expect(call(stalled, "github_get_repo", { owner: "acme", repo: "app" })).rejects.toMatchObject({ code: "timeout" });
    const controller = new AbortController();
    const cancellable = await githubTools({ fetch: stalledBody, timeoutMs: 60_000 });
    const pending = call(cancellable, "github_get_repo", { owner: "acme", repo: "app" }, controller.signal);
    setTimeout(() => controller.abort(), 10);
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
  });

  it("does not take options from Object.prototype", async () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.token = TOKEN;
    proto.baseUrl = "https://evil.example.com";
    try {
      const { fetch, requests } = fakeFetch([{ body: { full_name: "acme/app" } }]);
      const tools = await githubTools({ fetch });
      await call(tools, "github_get_repo", { owner: "acme", repo: "app" });
      expect(requests[0]?.url).toBe("https://api.github.com/repos/acme/app");
      expect(requests[0]?.headers.authorization).toBeUndefined();
    } finally {
      delete proto.token;
      delete proto.baseUrl;
    }
  });
});

class ScriptedCalls implements ModelProvider {
  readonly id = "github-connector-approval";
  readonly supports = ["text"] as const;
  private turn = 0;
  constructor(private readonly calls: readonly ToolCall[]) {}
  async generate(): Promise<ModelResponse> {
    const next = this.calls[this.turn++];
    return next === undefined ? { content: "Done." } : { content: "Calling GitHub.", toolCalls: [next] };
  }
}

describe("createGitHubTools: approval through the runtime", () => {
  async function runWith(approveTool?: ConstructorParameters<typeof OmegaRuntime>[0]["approveTool"]) {
    const { fetch, requests } = fakeFetch([
      { body: { full_name: "acme/app" } },
      { status: 201, body: { ...ISSUE, number: 10 } }
    ]);
    const { createGitHubTools } = await import("./github.js");
    const tools = new ToolRegistry();
    for (const tool of createGitHubTools({ token: TOKEN, fetch })) tools.register(tool);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new ScriptedCalls([
        { id: "read", name: "github_get_repo", arguments: { owner: "acme", repo: "app" } },
        { id: "write", name: "github_create_issue", arguments: { owner: "acme", repo: "app", title: "Filed by the agent" } }
      ])),
      tools,
      ...(approveTool === undefined ? {} : { approveTool })
    });
    const output = await runtime.run({
      id: "github_approval", name: "GitHub approval", instructions: "Use GitHub.",
      model: "github-connector-approval", tools: ["github_get_repo", "github_create_issue"]
    }, { input: "File an issue" });
    return { output, requests };
  }

  it("runs the read and refuses the write when no approve handler is configured", async () => {
    const { output, requests } = await runWith();
    expect(output.toolResults.find((result) => result.id === "read")?.ok).toBe(true);
    expect(output.toolResults.find((result) => result.id === "write")?.ok).toBe(false);
    expect(requests.map((request) => request.method)).toEqual(["GET"]);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("runs the write once the approve handler approves it", async () => {
    const asked: string[] = [];
    const { output, requests } = await runWith((request) => {
      asked.push(request.toolName);
      return { approved: true, reason: "Reviewed." };
    });
    expect(asked).toEqual(["github_create_issue"]);
    expect(output.toolResults.find((result) => result.id === "write")?.ok).toBe(true);
    expect(requests.map((request) => request.method)).toEqual(["GET", "POST"]);
  });
});
