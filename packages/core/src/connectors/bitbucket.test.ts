import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as BitbucketModule from "./bitbucket.js";
import type { BitbucketFetch, BitbucketToolName, BitbucketToolsOptions } from "./bitbucket.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let bitbucket: typeof BitbucketModule;
beforeEach(async () => {
  bitbucket ??= await import("./bitbucket.js");
});

const TOKEN = "fixture-bitbucket-token";
const API = "https://api.bitbucket.org/2.0";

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
  const fetch: BitbucketFetch = async (url, init) => {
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

function tools(options: Partial<BitbucketToolsOptions> & { fetch: BitbucketFetch }): Map<string, ToolDefinition> {
  return new Map(bitbucket.createBitbucketTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: BitbucketToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: BitbucketToolName[] = [
  "bitbucket_list_repositories", "bitbucket_list_pull_requests", "bitbucket_get_pull_request", "bitbucket_get_file", "bitbucket_list_issues"
];
const WRITE_TOOLS: BitbucketToolName[] = ["bitbucket_comment_pull_request", "bitbucket_approve_pull_request", "bitbucket_create_issue"];
const DELETE_TOOLS: BitbucketToolName[] = ["bitbucket_decline_pull_request"];

const REPO = {
  slug: "widgets", name: "Widgets", full_name: "acme/widgets", description: "Widget service", is_private: true, language: "typescript",
  updated_on: "2026-01-02T03:04:05Z", mainbranch: { name: "main", type: "branch" },
  links: { self: { href: "https://api.bitbucket.org/2.0/repositories/acme/widgets" }, clone: [{ href: "https://bitbucket.org/acme/widgets.git" }] },
  owner: { display_name: "Acme", uuid: "{owner-uuid}" }, uuid: "{repo-uuid}"
};

const PULL_REQUEST = {
  id: 1001, title: "Add widget", description: "Adds the widget.", state: "OPEN", created_on: "2026-01-01T00:00:00Z", updated_on: "2026-01-02T00:00:00Z",
  author: { display_name: "Ada", uuid: "{ada-uuid}", links: { avatar: { href: "https://example.invalid/a.png" } } },
  source: { branch: { name: "feature" }, commit: { hash: "abc123" } },
  destination: { branch: { name: "main" }, commit: { hash: "def456" } },
  reviewers: [{ display_name: "Grace", uuid: "{grace-uuid}" }],
  participants: [{ user: { display_name: "Grace" }, role: "REVIEWER", approved: true }, { user: { display_name: "Ada" }, role: "PARTICIPANT", approved: false }],
  comment_count: 3, links: { self: { href: "https://api.bitbucket.org/2.0/x" }, diff: { href: "https://api.bitbucket.org/2.0/diff" } }
};

describe("createBitbucketTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => bitbucket.createBitbucketTools({})).toThrow(TypeError);
    expect(() => bitbucket.createBitbucketTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => bitbucket.createBitbucketTools({ token: "" })).toThrow(TypeError);
    for (const token of ["a b", "tok\u0000en", "tokén"]) {
      try {
        bitbucket.createBitbucketTools({ token });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(token);
      }
    }
    try {
      bitbucket.createBitbucketTools({ token: TOKEN, maxResults: 0 });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(TOKEN);
    }
    expect(() => bitbucket.createBitbucketTools({ token: TOKEN, maxResults: bitbucket.BITBUCKET_MAX_RESULTS + 1 })).toThrow(TypeError);
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const value of ["false", "true", 0, 1, null, "off"]) {
        expect(() => bitbucket.createBitbucketTools({ token: TOKEN, [key]: value } as unknown as BitbucketToolsOptions), `${key}=${String(value)}`).toThrow(TypeError);
      }
    }
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648, "100", null]) {
      expect(() => bitbucket.createBitbucketTools({ token: TOKEN, timeoutMs } as unknown as BitbucketToolsOptions), String(timeoutMs)).toThrow(TypeError);
    }
    expect(() => bitbucket.createBitbucketTools({ token: TOKEN, timeoutMs: 1 })).not.toThrow();
    expect(() => bitbucket.createBitbucketTools({ token: TOKEN, timeoutMs: 2147483647 })).not.toThrow();
    expect(bitbucket.BITBUCKET_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { values: [] } }));
    const inherited = Object.create({ token: TOKEN, readOnly: true }) as BitbucketToolsOptions;
    expect(() => bitbucket.createBitbucketTools(inherited)).toThrow(/exactly one/);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1 }) as BitbucketToolsOptions, { token: TOKEN, fetch });
    const map = new Map(bitbucket.createBitbucketTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("bitbucket_decline_pull_request")).toBe(true);
    expect(map.has("bitbucket_comment_pull_request")).toBe(true);
    const input = Object.assign(Object.create({ workspace: "evil", query: "name ~ \"x\"" }) as JsonObject, { workspace: "acme" });
    await run(map, "bitbucket_list_repositories", input);
    expect(requests[0]!.url.pathname).toBe("/2.0/repositories/acme");
    expect(requests[0]!.url.searchParams.get("q")).toBeNull();
    await expect(run(map, "bitbucket_list_repositories", Object.create({ workspace: "acme" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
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
      expect(annotations.dataClasses, name).toBeDefined();
      expect(annotations.auth, name).toEqual([expect.objectContaining({ type: "http", scheme: "bearer" })]);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly, name).toBeUndefined();
      expect(annotations.approval?.mode, name).not.toBe("never");
      expect(["high", "critical"], name).toContain(annotations.risk);
      expect(annotations.auth, name).toEqual([expect.objectContaining({ type: "http", scheme: "bearer" })]);
    }
    for (const name of WRITE_TOOLS) expect(map.get(name)!.annotations!.risk, name).toBe("high");
    expect(map.get("bitbucket_decline_pull_request")!.annotations!.risk).toBe("critical");
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { values: [REPO] } }));
    const result = await run(tools({ fetch }), "bitbucket_list_repositories", { workspace: "acme", query: "name ~ \"wid\"" });
    const request = requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.url.origin + request.url.pathname).toBe(`${API}/repositories/acme`);
    expect(request.url.searchParams.get("q")).toBe("name ~ \"wid\"");
    expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(request.redirect).toBe("manual");
    expect(request.url.href).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(Object.values(request.headers).filter((value) => value.includes(TOKEN))).toEqual([`Bearer ${TOKEN}`]);
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { values: [] } }));
    let n = 0;
    const map = new Map(bitbucket.createBitbucketTools({ getToken: async () => `fixture-rotated-${++n}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "bitbucket_list_repositories", { workspace: "acme" });
    await run(map, "bitbucket_list_repositories", { workspace: "acme" });
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-rotated-1", "Bearer fixture-rotated-2"]);
    const failing = new Map(bitbucket.createBitbucketTools({ getToken: () => Promise.reject(new Error(`vault says ${TOKEN}`)), fetch }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "bitbucket_list_repositories", { workspace: "acme" }).catch((e: unknown) => e) as BitbucketModule.BitbucketToolError;
    expect(error).toMatchObject({ name: "BitbucketToolError", code: "credential_unavailable" });
    expect(error.message).not.toContain("vault");
    expect(error.message).not.toContain(TOKEN);
    expect(requests).toHaveLength(2);
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const page = (n: number) => ({ values: [{ slug: `r${n}a` }, { slug: `r${n}b` }], next: `${API}/repositories/acme?page=${n + 1}` });
    const { fetch, requests } = fakeFetch((request) => ({ json: page(Number(request.url.searchParams.get("page") ?? "1")) }));
    const byPages = await run(tools({ fetch, maxPages: 2 }), "bitbucket_list_repositories", { workspace: "acme" }) as JsonObject;
    expect(requests.map((r) => r.url.searchParams.get("page"))).toEqual([null, "2"]);
    expect((byPages.values as JsonObject[]).map((r) => r.slug)).toEqual(["r1a", "r1b", "r2a", "r2b"]);
    expect(byPages.truncated).toBe(true);

    requests.length = 0;
    const byResults = await run(tools({ fetch, maxResults: 3 }), "bitbucket_list_repositories", { workspace: "acme" }) as JsonObject;
    expect((byResults.values as JsonObject[]).map((r) => r.slug)).toEqual(["r1a", "r1b", "r2a"]);
    expect(byResults.truncated).toBe(true);
    expect(requests).toHaveLength(2);

    const last = fakeFetch(() => ({ json: { values: [{ slug: "only" }] } }));
    const complete = await run(tools({ fetch: last.fetch }), "bitbucket_list_repositories", { workspace: "acme" }) as JsonObject;
    expect(complete.values).toEqual([{ slug: "only" }]);
    expect(complete.truncated).toBe(false);
  });

  it("refuses a next page link on another origin", async () => {
    for (const next of [
      "https://attacker.example/2.0/repositories/acme?page=2",
      "http://api.bitbucket.org/2.0/repositories/acme?page=2",
      "https://api.bitbucket.org.attacker.example/2.0/repositories/acme",
      "https://user@api.bitbucket.org/2.0/repositories/acme",
      "https://api.bitbucket.org/1.0/repositories/acme",
      "https://api.bitbucket.org/2.0/../1.0/repositories/acme",
      "not a url"
    ]) {
      const { fetch, requests } = fakeFetch(() => ({ json: { values: [{ slug: "a" }], next } }));
      await expect(run(tools({ fetch }), "bitbucket_list_repositories", { workspace: "acme" }), next).rejects.toMatchObject({ code: "invalid_response" });
      expect(requests, next).toHaveLength(1);
      expect(JSON.stringify(requests.map((r) => r.headers))).not.toContain("attacker");
    }
  });

  it("read tools project compact JSON", async () => {
    const replies: Record<string, unknown> = {
      "/2.0/repositories/acme": { values: [REPO] },
      "/2.0/repositories/acme/widgets/pullrequests": { values: [PULL_REQUEST] },
      "/2.0/repositories/acme/widgets/pullrequests/1001": PULL_REQUEST,
      "/2.0/repositories/acme/widgets/issues": { values: [{
        id: 7, title: "Broken", state: "new", kind: "bug", priority: "major", reporter: { display_name: "Ada", uuid: "{u}" },
        created_on: "2026-01-01T00:00:00Z", updated_on: "2026-01-02T00:00:00Z", votes: 2, content: { raw: "It breaks.", html: "<p>It breaks.</p>" }, links: { self: { href: "x" } }
      }] }
    };
    const { fetch } = fakeFetch((request) => ({ json: replies[request.url.pathname] }));
    const map = tools({ fetch });
    const repos = await run(map, "bitbucket_list_repositories", { workspace: "acme" }) as JsonObject;
    expect(repos.values).toEqual([{
      slug: "widgets", name: "Widgets", fullName: "acme/widgets", description: "Widget service", isPrivate: true, language: "typescript",
      updatedOn: "2026-01-02T03:04:05Z", mainBranch: "main"
    }]);
    const list = await run(map, "bitbucket_list_pull_requests", { workspace: "acme", repoSlug: "widgets", state: "OPEN" }) as JsonObject;
    expect((list.values as JsonObject[])[0]).toMatchObject({ id: 1001, title: "Add widget", state: "OPEN", author: "Ada", sourceBranch: "feature", destinationBranch: "main" });
    const one = await run(map, "bitbucket_get_pull_request", { workspace: "acme", repoSlug: "widgets", id: "1001" });
    expect(one).toMatchObject({
      id: 1001, title: "Add widget", description: "Adds the widget.", state: "OPEN", author: "Ada", sourceBranch: "feature", destinationBranch: "main",
      reviewers: ["Grace"], participants: [{ displayName: "Grace", approved: true }, { displayName: "Ada", approved: false }]
    });
    const issues = await run(map, "bitbucket_list_issues", { workspace: "acme", repoSlug: "widgets" }) as JsonObject;
    expect((issues.values as JsonObject[])[0]).toMatchObject({ id: 7, title: "Broken", state: "new", kind: "bug", priority: "major", reporter: "Ada" });
    for (const value of [repos, list, one, issues]) {
      const text = JSON.stringify(value);
      for (const noise of ["uuid", "links", "href", "avatar", "html", "abc123", "clone"]) expect(text, noise).not.toContain(noise);
    }
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname.endsWith("/comments")) return { status: 201, json: { id: 55, created_on: "2026-01-03T00:00:00Z", content: { raw: "LGTM", html: "<p>LGTM</p>" } } };
      if (request.url.pathname.endsWith("/approve")) return { json: { approved: true, role: "PARTICIPANT", user: { display_name: "Bot" } } };
      if (request.url.pathname.endsWith("/issues")) return { status: 201, json: { id: 8, title: "New issue", state: "new" } };
      return { json: { ...PULL_REQUEST, state: "DECLINED" } };
    });
    const map = tools({ fetch });
    const base = { workspace: "acme", repoSlug: "widgets" };
    const comment = await run(map, "bitbucket_comment_pull_request", { ...base, id: "1001", body: "LGTM" });
    expect(comment).toMatchObject({ id: 55 });
    const approve = await run(map, "bitbucket_approve_pull_request", { ...base, id: "1001" });
    expect(approve).toMatchObject({ approved: true });
    const issue = await run(map, "bitbucket_create_issue", { ...base, title: "New issue", content: "Details" });
    expect(issue).toMatchObject({ id: 8, title: "New issue" });
    const decline = await run(map, "bitbucket_decline_pull_request", { ...base, id: "1001" });
    expect(decline).toMatchObject({ id: 1001, state: "DECLINED" });
    expect(requests.map((r) => [r.method, r.url.pathname, r.body])).toEqual([
      ["POST", "/2.0/repositories/acme/widgets/pullrequests/1001/comments", { content: { raw: "LGTM" } }],
      ["POST", "/2.0/repositories/acme/widgets/pullrequests/1001/approve", undefined],
      ["POST", "/2.0/repositories/acme/widgets/issues", { title: "New issue", content: { raw: "Details" } }],
      ["POST", "/2.0/repositories/acme/widgets/pullrequests/1001/decline", undefined]
    ]);
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    for (const request of requests) expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("refuses an id or name that could change the request path, without calling Bitbucket", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const workspace of ["../x", "a/b", "a b", "", ".", "..", "a?b=1", "a#b", "a%2Fb", "x".repeat(101), "café"]) {
      await expect(run(map, "bitbucket_list_repositories", { workspace }), workspace).rejects.toMatchObject({ name: "BitbucketToolError", code: "invalid_input" });
    }
    for (const repoSlug of ["../x", "a/b", "..", ".", "a;b", "x".repeat(101), 7]) {
      await expect(run(map, "bitbucket_list_pull_requests", { workspace: "acme", repoSlug } as JsonObject), String(repoSlug)).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const id of ["../approve", "1/comments", "abc", "", "-1", "1 ", "1".repeat(20), 1.5]) {
      await expect(run(map, "bitbucket_get_pull_request", { workspace: "acme", repoSlug: "widgets", id } as JsonObject), String(id)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "bitbucket_list_pull_requests", { workspace: "acme", repoSlug: "widgets", state: "OPEN&x=1" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bitbucket_list_repositories", { workspace: "acme", query: "q".repeat(10_000) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bitbucket_comment_pull_request", { workspace: "acme", repoSlug: "widgets", id: "1", body: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bitbucket_comment_pull_request", { workspace: "acme", repoSlug: "widgets", id: "1", body: "b".repeat(100_000) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "bitbucket_create_issue", { workspace: "acme", repoSlug: "widgets", title: "" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const secretText = `needle-detail ${TOKEN}`;
    const cases: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: { type: "error", error: { message: secretText, detail: secretText, code: "vendor_code_9" } } }));
      const error = await run(tools({ fetch }), "bitbucket_list_repositories", { workspace: "acme", query: "needle-query" }).catch((e: unknown) => e) as BitbucketModule.BitbucketToolError;
      expect(error, String(status)).toMatchObject({ name: "BitbucketToolError", code, status });
      expect(error.message).toContain(String(status));
      for (const leak of ["needle-detail", "needle-query", TOKEN]) expect(error.message, `${status} ${leak}`).not.toContain(leak);
    }
    const { fetch: broken } = fakeFetch(() => ({ text: "not json" }));
    await expect(run(tools({ fetch: broken }), "bitbucket_list_repositories", { workspace: "acme" })).rejects.toMatchObject({ code: "invalid_response" });
    const failing: BitbucketFetch = async () => { throw new Error(`socket ${TOKEN}`); };
    const error = await run(tools({ fetch: failing }), "bitbucket_list_repositories", { workspace: "acme" }).catch((e: unknown) => e) as Error;
    expect(error.message).not.toContain(TOKEN);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "bitbucket_list_repositories", { workspace: "acme" }, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext))
      .rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const controller = new AbortController();
    const hanging: BitbucketFetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: hanging }), "bitbucket_list_repositories", { workspace: "acme" }, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
  });

  it("times out a request that never answers", async () => {
    const hanging: BitbucketFetch = () => new Promise(() => undefined);
    await expect(run(tools({ fetch: hanging, timeoutMs: 20 }), "bitbucket_list_repositories", { workspace: "acme" })).rejects.toMatchObject({ code: "timeout" });
  });

  it("get_file refuses a path with dot segments and encodes each path segment", async () => {
    const { fetch, requests } = fakeFetch(() => ({ text: "hello\n" }));
    const map = tools({ fetch });
    const base = { workspace: "acme", repoSlug: "widgets", ref: "main" };
    for (const path of ["../secret", "a/../b", "/etc/passwd", "a/./b", "a//b", "", "a/..", "a\\..\\b", "a\u0000b"]) {
      await expect(run(map, "bitbucket_get_file", { ...base, path }), path).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const ref of ["", "..", "a/b", "a b", "x".repeat(101)]) {
      await expect(run(map, "bitbucket_get_file", { ...base, ref, path: "README.md" }), ref).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
    const result = await run(map, "bitbucket_get_file", { ...base, path: "docs/my file#1?.md" }) as JsonObject;
    expect(requests[0]!.url.pathname).toBe("/2.0/repositories/acme/widgets/src/main/docs/my%20file%231%3F.md");
    expect(requests[0]!.url.search).toBe("");
    expect(result).toMatchObject({ path: "docs/my file#1?.md", ref: "main", content: "hello\n", truncated: false });
  });

  it("get_file caps the content at the byte limit, marks truncated, and refuses binary content", async () => {
    const big = "é".repeat(200_000);
    const { fetch } = fakeFetch(() => ({ text: big }));
    const result = await run(tools({ fetch }), "bitbucket_get_file", { workspace: "acme", repoSlug: "widgets", ref: "main", path: "big.txt" }) as { content: string; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(new TextEncoder().encode(result.content).length).toBeLessThanOrEqual(bitbucket.BITBUCKET_MAX_FILE_BYTES);
    expect(result.content).not.toContain("�");
    const binary = fakeFetch(() => ({ text: "PNG\u0000\u0001data" }));
    await expect(run(tools({ fetch: binary.fetch }), "bitbucket_get_file", { workspace: "acme", repoSlug: "widgets", ref: "main", path: "a.png" }))
      .rejects.toMatchObject({ code: "invalid_response" });
  });

  it("asks for a page size Bitbucket accepts: 10 to 50 pull requests or issues, 10 to 100 repositories", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { values: [] } }));
    const wide = tools({ fetch, maxResults: 100 });
    await run(wide, "bitbucket_list_pull_requests", { workspace: "acme", repoSlug: "widgets" });
    await run(wide, "bitbucket_list_issues", { workspace: "acme", repoSlug: "widgets" });
    await run(wide, "bitbucket_list_repositories", { workspace: "acme" });
    await run(tools({ fetch, maxResults: 3 }), "bitbucket_list_pull_requests", { workspace: "acme", repoSlug: "widgets" });
    expect(requests.map((r) => r.url.searchParams.get("pagelen"))).toEqual(["50", "50", "100", "10"]);
  });

  it("marks a cut pull request description, issue content or repository description", async () => {
    const long = "d".repeat(2500);
    const replies: Record<string, unknown> = {
      "/2.0/repositories/acme": { values: [{ ...REPO, description: long }] },
      "/2.0/repositories/acme/widgets/pullrequests/1001": { ...PULL_REQUEST, description: long },
      "/2.0/repositories/acme/widgets/issues": { values: [{ id: 7, title: "Broken", content: { raw: long } }] }
    };
    const { fetch } = fakeFetch((request) => ({ json: replies[request.url.pathname] }));
    const map = tools({ fetch });
    const one = await run(map, "bitbucket_get_pull_request", { workspace: "acme", repoSlug: "widgets", id: "1001" }) as JsonObject;
    expect((one.description as string).length).toBe(2000);
    expect(one.descriptionTruncated).toBe(true);
    const issue = ((await run(map, "bitbucket_list_issues", { workspace: "acme", repoSlug: "widgets" }) as JsonObject).values as JsonObject[])[0]!;
    expect((issue.content as string).length).toBe(2000);
    expect(issue.contentTruncated).toBe(true);
    const repo = ((await run(map, "bitbucket_list_repositories", { workspace: "acme" }) as JsonObject).values as JsonObject[])[0]!;
    expect((repo.description as string).length).toBe(500);
    expect(repo.descriptionTruncated).toBe(true);
    const short = await run(tools({ fetch: fakeFetch(() => ({ json: PULL_REQUEST })).fetch }), "bitbucket_get_pull_request", { workspace: "acme", repoSlug: "widgets", id: "1001" }) as JsonObject;
    expect(short.description).toBe("Adds the widget.");
    expect(short.descriptionTruncated).toBeUndefined();
  });

  it("refuses a pull request id of zero written as digits, without calling Bitbucket", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: PULL_REQUEST }));
    const map = tools({ fetch });
    for (const id of ["0", "0000"]) {
      await expect(run(map, "bitbucket_get_pull_request", { workspace: "acme", repoSlug: "widgets", id }), id).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
    await run(map, "bitbucket_get_pull_request", { workspace: "acme", repoSlug: "widgets", id: "0007" });
    expect(requests[0]!.url.pathname).toBe("/2.0/repositories/acme/widgets/pullrequests/7");
  });

  it("refuses a next page link with a mixed percent-encoded dot segment", async () => {
    for (const next of [`${API}/repositories/.%2e/acme?page=2`, `${API}/repositories/%2E./acme?page=2`]) {
      const { fetch, requests } = fakeFetch(() => ({ json: { values: [{ slug: "a" }], next } }));
      await expect(run(tools({ fetch }), "bitbucket_list_repositories", { workspace: "acme" }), next).rejects.toMatchObject({ code: "invalid_response" });
      expect(requests, next).toHaveLength(1);
    }
  });
});

describe("in a run", () => {
  function commentModel() {
    return scriptedModel({ id: "bitbucket-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "bitbucket_comment_pull_request", arguments: { workspace: "acme", repoSlug: "widgets", id: "1001", body: "Looks good." } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Bitbucket is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 201, json: { id: 55 } }));
    const model = commentModel();
    const output = await runAgent({ name: "Reviewer", model: model.id, tools: bitbucket.createBitbucketTools({ token: TOKEN, fetch }) }, "Comment on PR 1001.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "bitbucket_comment_pull_request", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool and calls Bitbucket only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 201, json: { id: 55, created_on: "2026-01-03T00:00:00Z" } }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    const denied = await runAgent({ name: "Reviewer", model: commentModel().id, tools: bitbucket.createBitbucketTools({ token: TOKEN, fetch }) }, "Comment on PR 1001.", {
      providers: [commentModel()], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "bitbucket_comment_pull_request", risk: "high" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);
    const approved = await runAgent({ name: "Reviewer", model: commentModel().id, tools: bitbucket.createBitbucketTools({ token: TOKEN, fetch }) }, "Comment on PR 1001.", {
      providers: [commentModel()], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { id: 55 } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });
});
