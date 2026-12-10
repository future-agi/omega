import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as VercelModule from "./vercel.js";
import type { VercelFetch, VercelToolName, VercelToolsOptions } from "./vercel.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let vercel: typeof VercelModule;
beforeEach(async () => {
  vercel ??= await import("./vercel.js");
});

const TOKEN = "fixture-vercel-token";
const PRJ = "prj_abc123";
const DPL = "dpl_xyz789";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  readonly signal: AbortSignal;
  readonly redirect: string | undefined;
}

function fakeFetch(reply: (request: Recorded) => { status?: number; json?: unknown; text?: string; headers?: Record<string, string> } = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: VercelFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body,
      signal: init.signal,
      redirect: init.redirect
    };
    requests.push(request);
    const answer = reply(request);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    const headers = answer.headers ?? {};
    return { status, ok: status >= 200 && status < 300, headers: { get: (name: string) => headers[name] ?? headers[name.toLowerCase()] ?? null }, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<VercelToolsOptions> & { fetch: VercelFetch }): Map<string, ToolDefinition> {
  return new Map(vercel.createVercelTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: VercelToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: VercelToolName[] = [
  "vercel_list_projects", "vercel_list_deployments", "vercel_get_deployment", "vercel_get_deployment_events", "vercel_list_env_names"
];
const WRITE_TOOLS: VercelToolName[] = ["vercel_redeploy_deployment", "vercel_promote_deployment", "vercel_cancel_deployment"];
const DELETE_TOOLS: VercelToolName[] = ["vercel_delete_deployment"];

const DEPLOYMENT = {
  id: DPL, name: "docs", projectId: PRJ, url: "docs-abc.vercel.app", inspectorUrl: "https://vercel.com/acme/docs/xyz", readyState: "READY",
  readySubstate: "PROMOTED", target: "production", createdAt: 1700000000000, buildingAt: 1700000001000, ready: 1700000060000,
  meta: { githubCommitMessage: "secret commit" }, env: ["SECRET=1"], build: { env: ["SECRET=2"] }, creator: { email: "a@example.com" }
};

describe("createVercelTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => vercel.createVercelTools({})).toThrow(TypeError);
    expect(() => vercel.createVercelTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => vercel.createVercelTools({ token: "" })).toThrow(TypeError);
    for (const token of ["fixture\u0000token", "fixture token", "fixtureétoken", 42 as unknown as string]) {
      try {
        vercel.createVercelTools({ token });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(token);
      }
    }
    try {
      vercel.createVercelTools({ token: TOKEN, teamId: "team/../x" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(TypeError);
      expect(String(error)).not.toContain(TOKEN);
    }
    expect(() => vercel.createVercelTools({ token: TOKEN, teamId: "" })).toThrow(TypeError);
    expect(() => vercel.createVercelTools({ token: TOKEN, teamId: "a".repeat(65) })).toThrow(TypeError);
    expect(() => vercel.createVercelTools({ token: TOKEN, teamId: "team_abc123" })).not.toThrow();
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    for (const bad of ["false", 0, 1, null, "true", {}]) {
      expect(() => vercel.createVercelTools({ token: TOKEN, readOnly: bad as unknown as boolean })).toThrow(TypeError);
      expect(() => vercel.createVercelTools({ token: TOKEN, allowDelete: bad as unknown as boolean })).toThrow(TypeError);
    }
    for (const bad of [0, -1, 1.5, 2147483648, Number.NaN, Number.POSITIVE_INFINITY, "5", null]) {
      expect(() => vercel.createVercelTools({ token: TOKEN, timeoutMs: bad as unknown as number })).toThrow(TypeError);
    }
    expect(() => vercel.createVercelTools({ token: TOKEN, timeoutMs: 1 })).not.toThrow();
    expect(() => vercel.createVercelTools({ token: TOKEN, timeoutMs: 2147483647 })).not.toThrow();
    expect(() => vercel.createVercelTools({ token: TOKEN, maxResults: 0 })).toThrow(TypeError);
    expect(() => vercel.createVercelTools({ token: TOKEN, maxResults: vercel.VERCEL_MAX_RESULTS + 1 })).toThrow(TypeError);
    expect(vercel.VERCEL_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(annotations.destructive, name).toBeUndefined();
      expect(annotations.auth, name).toEqual([expect.objectContaining({ type: "http", scheme: "bearer" })]);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly, name).toBeUndefined();
      expect(annotations.approval, name).toBeUndefined();
      expect(["high", "critical"], name).toContain(annotations.risk);
    }
    expect(map.get("vercel_redeploy_deployment")!.annotations!.risk).toBe("critical");
    expect(map.get("vercel_promote_deployment")!.annotations!.risk).toBe("critical");
    expect(map.get("vercel_delete_deployment")!.annotations!.risk).toBe("critical");
    expect(map.get("vercel_cancel_deployment")!.annotations!.risk).toBe("high");
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { projects: [], pagination: { next: null } } }));
    const inherited = Object.create({ token: TOKEN, readOnly: true }) as VercelToolsOptions;
    expect(() => vercel.createVercelTools(inherited)).toThrow(/exactly one/);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, teamId: "team_evil", timeoutMs: "x" }) as VercelToolsOptions, { token: TOKEN, fetch });
    const map = new Map(vercel.createVercelTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("vercel_redeploy_deployment")).toBe(true);
    expect(map.has("vercel_delete_deployment")).toBe(true);
    const input = Object.assign(Object.create({ search: "evil", limit: 1 }) as JsonObject, {});
    await run(map, "vercel_list_projects", input);
    expect(requests[0]!.url.searchParams.get("search")).toBeNull();
    expect(requests[0]!.url.searchParams.get("teamId")).toBeNull();
    expect(requests[0]!.url.searchParams.get("limit")).toBe("20");
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: DEPLOYMENT }));
    const result = await run(tools({ fetch }), "vercel_get_deployment", { deploymentId: DPL });
    const request = requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.url.origin).toBe("https://api.vercel.com");
    expect(request.url.pathname).toBe(`/v13/deployments/${DPL}`);
    expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(request.headers["Content-Type"]).toBeUndefined();
    expect(request.redirect).toBe("manual");
    expect(request.url.href).not.toContain(TOKEN);
    expect(request.body).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    const withTeam = fakeFetch(() => ({ json: { projects: [], pagination: { next: null } } }));
    await run(tools({ fetch: withTeam.fetch, teamId: "team_abc1" }), "vercel_list_projects");
    expect(withTeam.requests[0]!.url.searchParams.get("teamId")).toBe("team_abc1");
    expect(withTeam.requests[0]!.url.searchParams.has("slug")).toBe(false);
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { projects: [] } }));
    let n = 0;
    const map = new Map(vercel.createVercelTools({ getToken: async () => `fixture-rotated-${++n}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "vercel_list_projects");
    await run(map, "vercel_list_projects");
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-rotated-1", "Bearer fixture-rotated-2"]);
    const failing = new Map(vercel.createVercelTools({ getToken: () => { throw new Error(`vault said ${TOKEN}`); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "vercel_list_projects").catch((e: unknown) => e) as VercelModule.VercelToolError;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain(TOKEN);
    expect(requests).toHaveLength(2);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const context = { signal: AbortSignal.abort() } as unknown as ToolExecutionContext;
    await expect(run(tools({ fetch }), "vercel_get_deployment", { deploymentId: DPL }, context)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const controller = new AbortController();
    const hang: VercelFetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: hang }), "vercel_list_projects", {}, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
    vi.useFakeTimers();
    try {
      const deaf: VercelFetch = () => new Promise(() => {});
      const timed = run(tools({ fetch: deaf, timeoutMs: 50 }), "vercel_list_projects").catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await timed).toMatchObject({ code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("paging", () => {
  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const pages = [
      { deployments: [{ uid: "dpl_1" }, { uid: "dpl_2" }], pagination: { next: 1700000000300 } },
      { deployments: [{ uid: "dpl_3" }, { uid: "dpl_4" }], pagination: { next: 1700000000200 } },
      { deployments: [{ uid: "dpl_5" }], pagination: { next: null } }
    ];
    let n = 0;
    const { fetch, requests } = fakeFetch(() => ({ json: pages[n++] }));
    const map = tools({ fetch, maxResults: 4 });
    const capped = await run(map, "vercel_list_deployments", { limit: 50 }) as { deployments: JsonObject[]; truncated: boolean; nextCursor?: string };
    expect(capped.deployments.map((d) => d.id)).toEqual(["dpl_1", "dpl_2", "dpl_3", "dpl_4"]);
    expect(capped.truncated).toBe(true);
    expect(capped.nextCursor).toBe("1700000000200");
    expect(requests).toHaveLength(2);
    expect(requests[0]!.url.searchParams.get("limit")).toBe("4");
    expect(requests[1]!.url.searchParams.get("limit")).toBe("2");
    expect(requests[1]!.url.searchParams.get("until")).toBe("1700000000300");

    n = 0;
    const small = fakeFetch(() => ({ json: { deployments: [{ uid: `dpl_${++n}` }], pagination: { next: 1000 - n } } }));
    const limited = await run(tools({ fetch: small.fetch, maxPages: 3 }), "vercel_list_deployments", { limit: 20 }) as { deployments: JsonObject[]; truncated: boolean; nextCursor?: string };
    expect(small.requests).toHaveLength(3);
    expect(limited.deployments).toHaveLength(3);
    expect(limited).toMatchObject({ truncated: true, nextCursor: "997" });

    n = 2;
    const last = fakeFetch(() => ({ json: pages[n] }));
    const done = await run(tools({ fetch: last.fetch }), "vercel_list_deployments", { cursor: "1700000000200" }) as JsonObject;
    expect(last.requests[0]!.url.searchParams.get("until")).toBe("1700000000200");
    expect(done).toEqual({ deployments: [{ id: "dpl_5" }], truncated: false });
  });

  it("refuses a next page link on another origin", async () => {
    for (const next of ["https://evil.example/v7/deployments?until=1", "//evil.example", "/v7/deployments?until=1", "1e3", "-5", 1.5, 9007199254740993, {}]) {
      const { fetch, requests } = fakeFetch(() => ({
        json: { deployments: [{ uid: "dpl_1" }], pagination: { next, prev: "https://evil.example" }, links: { next: "https://evil.example/x" }, next: "https://evil.example/y" }
      }));
      await expect(run(tools({ fetch }), "vercel_list_deployments"), String(next)).rejects.toMatchObject({ code: "invalid_response" });
      expect(requests.every((r) => r.url.origin === "https://api.vercel.com")).toBe(true);
      expect(requests).toHaveLength(1);
    }
    const { fetch, requests } = fakeFetch(() => ({ json: { projects: [{ id: PRJ }], pagination: { next: "https://evil.example/x" } } }));
    await expect(run(tools({ fetch }), "vercel_list_projects")).rejects.toMatchObject({ code: "invalid_response" });
    expect(requests).toHaveLength(1);
    await expect(run(tools({ fetch }), "vercel_list_deployments", { cursor: "https://evil.example" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(1);
  });

  it("vercel paging sends numeric pagination.next as until and a projects token as from, on api.vercel.com only", async () => {
    let n = 0;
    const replies = [
      { projects: [{ id: "prj_1" }], pagination: { next: "tok+/=_.-Zz9" } },
      { projects: [{ id: "prj_2" }], pagination: { next: 1700000000500 } },
      { projects: [{ id: "prj_3" }], pagination: { next: null } }
    ];
    const { fetch, requests } = fakeFetch(() => ({ json: replies[n++] }));
    const result = await run(tools({ fetch, teamId: "team_abc1" }), "vercel_list_projects", { limit: 3 }) as { projects: JsonObject[] };
    expect(result.projects.map((p) => p.id)).toEqual(["prj_1", "prj_2", "prj_3"]);
    expect(requests).toHaveLength(3);
    expect(requests[0]!.url.searchParams.has("from")).toBe(false);
    expect(requests[0]!.url.searchParams.has("until")).toBe(false);
    expect(requests[1]!.url.searchParams.get("from")).toBe("tok+/=_.-Zz9");
    expect(requests[1]!.url.search).toContain("from=tok%2B%2F%3D_.-Zz9");
    expect(requests[2]!.url.searchParams.get("until")).toBe("1700000000500");
    expect(requests[2]!.url.searchParams.has("from")).toBe(false);
    for (const request of requests) {
      expect(request.url.origin).toBe("https://api.vercel.com");
      expect(request.url.pathname).toBe("/v10/projects");
      expect(request.url.searchParams.get("teamId")).toBe("team_abc1");
    }
    const bare = fakeFetch(() => ({ json: [{ id: "prj_1" }] }));
    expect(await run(tools({ fetch: bare.fetch }), "vercel_list_projects")).toEqual({ projects: [{ id: "prj_1" }], truncated: false });
    await run(tools({ fetch: bare.fetch }), "vercel_list_projects", { cursor: "abc_DEF-1.2" });
    expect(bare.requests[1]!.url.searchParams.get("from")).toBe("abc_DEF-1.2");
    await expect(run(tools({ fetch: bare.fetch }), "vercel_list_projects", { cursor: "a b" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(tools({ fetch: bare.fetch }), "vercel_list_projects", { cursor: "x".repeat(1025) })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("cuts a list result to 256 KiB of UTF-8 bytes, not characters", async () => {
    const wide = "€".repeat(1_000);
    const projects = Array.from({ length: 100 }, (_, i) => ({ id: `prj_${i}`, framework: wide }));
    const { fetch } = fakeFetch(() => ({ json: { projects, pagination: { next: null } } }));
    const result = await run(tools({ fetch, maxResults: 100 }), "vercel_list_projects", { limit: 100 }) as { projects: JsonObject[]; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(result.projects.length).toBeGreaterThan(0);
    expect(result.projects.length).toBeLessThan(100);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(256 * 1024);
  });
});

describe("read tools", () => {
  it("read tools project compact JSON", async () => {
    const replies: Record<string, unknown> = {
      "/v10/projects": {
        projects: [{
          id: PRJ, name: "docs", framework: "nextjs", nodeVersion: "20.x", createdAt: 1, updatedAt: 2, paused: false, live: true,
          env: [{ key: "A", value: "SECRET_VALUE" }], link: { deployHooks: [{ url: "https://hook.example/secret" }] }, passwordProtection: { deploymentType: "all" },
          ssoProtection: {}, trustedSources: [], security: {}, oidcTokenConfig: {}, meta: { x: "y" }, comment: "private note",
          latestDeployments: [
            { id: "dpl_1", readyState: "READY", target: "production", url: "a.vercel.app", createdAt: 3, meta: { x: 1 } },
            { id: "dpl_2", readyState: "ERROR", target: null, url: "b.vercel.app", createdAt: 4 },
            { id: "dpl_3", readyState: "READY", target: null, url: "c.vercel.app", createdAt: 5 },
            { id: "dpl_4", readyState: "READY", target: null, url: "d.vercel.app", createdAt: 6 }
          ]
        }],
        pagination: { next: null }
      },
      "/v7/deployments": {
        deployments: [{
          uid: DPL, name: "docs", projectId: PRJ, url: "docs-abc.vercel.app", state: "READY", readyState: "READY", readySubstate: "STAGED", target: "preview",
          source: "git", created: 10, buildingAt: 11, ready: 12, errorCode: "BUILD_FAILED", inspectorUrl: "https://vercel.com/x", meta: { githubCommitMessage: "secret" }, creator: { uid: "u" }
        }],
        pagination: { next: null }
      },
      [`/v13/deployments/${DPL}`]: { ...DEPLOYMENT, readyState: "ERROR", errorCode: "BUILD_FAILED", errorMessage: "x".repeat(900), aliasError: { code: "ALIAS_X", message: "no" } }
    };
    const { fetch } = fakeFetch((request) => ({ json: replies[request.url.pathname] }));
    const map = tools({ fetch });
    const list = await run(map, "vercel_list_projects") as { projects: JsonObject[] };
    expect(list.projects[0]).toEqual({
      id: PRJ, name: "docs", framework: "nextjs", nodeVersion: "20.x", createdAt: 1, updatedAt: 2, paused: false, live: true,
      latestDeployments: [
        { id: "dpl_1", readyState: "READY", target: "production", url: "a.vercel.app", createdAt: 3 },
        { id: "dpl_2", readyState: "ERROR", target: null, url: "b.vercel.app", createdAt: 4 },
        { id: "dpl_3", readyState: "READY", target: null, url: "c.vercel.app", createdAt: 5 }
      ]
    });
    const text = JSON.stringify(list);
    for (const secret of ["SECRET_VALUE", "hook.example", "private note", "deployHooks", "passwordProtection", "oidc"]) expect(text).not.toContain(secret);
    const deployments = await run(map, "vercel_list_deployments") as { deployments: JsonObject[] };
    expect(deployments.deployments[0]).toEqual({
      id: DPL, name: "docs", projectId: PRJ, url: "docs-abc.vercel.app", state: "READY", readyState: "READY", readySubstate: "STAGED", target: "preview",
      source: "git", created: 10, buildingAt: 11, ready: 12, errorCode: "BUILD_FAILED", inspectorUrl: "https://vercel.com/x"
    });
    const one = await run(map, "vercel_get_deployment", { deploymentId: DPL }) as JsonObject;
    expect(one).toMatchObject({ id: DPL, name: "docs", projectId: PRJ, readyState: "ERROR", errorCode: "BUILD_FAILED", aliasError: { code: "ALIAS_X" } });
    expect((one.errorMessage as string).length).toBeLessThanOrEqual(500);
    const oneText = JSON.stringify(one);
    for (const secret of ["SECRET", "githubCommitMessage", "a@example.com", "no\""]) expect(oneText).not.toContain(secret);

    const events = fakeFetch(() => ({
      json: [
        { type: "stdout", created: 1, payload: { text: "building", date: 1, level: "info", serial: "9" } },
        { type: "stderr", created: 2, text: "y".repeat(1500), date: 2 }
      ]
    }));
    const log = await run(tools({ fetch: events.fetch }), "vercel_get_deployment_events", { deploymentId: DPL }) as { events: JsonObject[]; truncated: boolean };
    expect(events.requests[0]!.url.pathname).toBe(`/v3/deployments/${DPL}/events`);
    expect(Object.fromEntries(events.requests[0]!.url.searchParams)).toEqual({ follow: "0", limit: "100", direction: "backward" });
    expect(log.events[0]).toEqual({ type: "stdout", created: 1, date: 1, level: "info", text: "building" });
    expect((log.events[1]!.text as string).length).toBeLessThanOrEqual(1000);
    expect(log.truncated).toBe(false);
    await run(tools({ fetch: events.fetch }), "vercel_get_deployment_events", { deploymentId: DPL, limit: 200, direction: "forward" });
    expect(Object.fromEntries(events.requests[1]!.url.searchParams)).toEqual({ follow: "0", limit: "200", direction: "forward" });
    for (const bad of [{ limit: 0 }, { limit: -1 }, { limit: 201 }, { direction: "sideways" }]) {
      await expect(run(tools({ fetch: events.fetch }), "vercel_get_deployment_events", { deploymentId: DPL, ...bad })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(events.requests).toHaveLength(2);
    const many = fakeFetch(() => ({ json: Array.from({ length: 3 }, (_, i) => ({ type: "stdout", created: i, text: "x" })) }));
    const capped = await run(tools({ fetch: many.fetch }), "vercel_get_deployment_events", { deploymentId: DPL, limit: 3 }) as { truncated: boolean };
    expect(capped.truncated).toBe(true);
  });

  it("vercel_list_env_names always sends decrypt=false and never returns a value field in any response shape", async () => {
    const env = (key: string) => ({
      id: `env_${key}`, key, value: "SECRET_VALUE_1", decrypted: true, comment: "note", contentHint: { type: "redis-url", storeId: "s" },
      type: "encrypted", target: ["production", "preview"], gitBranch: "main", updatedAt: 5, system: false, configurationId: "c"
    });
    const shapes: unknown[] = [
      { envs: [env("A"), { ...env("B"), target: ["development"] }] },
      { envs: [env("A"), { ...env("B"), target: "development" }], pagination: { next: null } },
      [env("A"), { ...env("B"), target: ["development"] }],
      env("A")
    ];
    for (const shape of shapes) {
      const { fetch, requests } = fakeFetch(() => ({ json: shape }));
      const result = await run(tools({ fetch }), "vercel_list_env_names", { projectId: PRJ }) as { envs: JsonObject[] };
      expect(requests[0]!.url.pathname).toBe(`/v10/projects/${PRJ}/env`);
      expect(requests[0]!.url.searchParams.get("decrypt")).toBe("false");
      expect(requests[0]!.url.searchParams.has("target")).toBe(false);
      expect(result.envs[0]).toEqual({ id: "env_A", key: "A", type: "encrypted", target: ["production", "preview"], gitBranch: "main", updatedAt: 5, system: false });
      const text = JSON.stringify(result);
      for (const secret of ["SECRET_VALUE_1", "\"value\"", "decrypted", "note", "contentHint", "redis-url", "configurationId"]) expect(text, secret).not.toContain(secret);
    }
    const { fetch } = fakeFetch(() => ({ json: shapes[0] }));
    const filtered = await run(tools({ fetch }), "vercel_list_env_names", { projectId: PRJ, target: "development" }) as { envs: JsonObject[] };
    expect(filtered.envs.map((e) => e.key)).toEqual(["B"]);
    const more = fakeFetch(() => ({ json: { envs: [env("A")], pagination: { next: 123 }, hiddenProductionEnvCount: 4 } }));
    expect(await run(tools({ fetch: more.fetch }), "vercel_list_env_names", { projectId: PRJ })).toMatchObject({ truncated: true, hiddenProductionEnvCount: 4 });
    const lots = fakeFetch(() => ({ json: { envs: Array.from({ length: 250 }, (_, i) => env(`K${i}`)) } }));
    const capped = await run(tools({ fetch: lots.fetch }), "vercel_list_env_names", { projectId: PRJ }) as { envs: JsonObject[]; truncated: boolean };
    expect(capped.envs).toHaveLength(200);
    expect(capped.truncated).toBe(true);
    await expect(run(tools({ fetch }), "vercel_list_env_names", { projectId: PRJ, target: "staging" })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("sends list filters as the vendor's query parameters, with states joined by the tool", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: request.url.pathname === "/v10/projects" ? { projects: [], pagination: { next: null } } : { deployments: [], pagination: { next: null } } }));
    const map = tools({ fetch });
    await run(map, "vercel_list_deployments", { projectId: PRJ, target: "preview", states: ["ERROR", "READY", "ERROR"], limit: 5 });
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toEqual({ limit: "5", projectId: PRJ, target: "preview", state: "ERROR,READY" });
    expect(requests[0]!.url.pathname).toBe("/v7/deployments");
    await run(map, "vercel_list_projects", { search: "my-docs_1.x", limit: 7 });
    expect(Object.fromEntries(requests[1]!.url.searchParams)).toEqual({ limit: "7", search: "my-docs_1.x" });
    for (const input of [
      { states: ["DONE"] }, { states: ["ERROR", "BUILDING", "INITIALIZING", "QUEUED", "READY", "CANCELED", "BLOCKED", "ERROR2"] }, { states: "ERROR" },
      { target: "staging" }, { projectId: "Qm123" }, { limit: 0 }, { limit: 1.5 }, { limit: "x" }
    ]) {
      await expect(run(map, "vercel_list_deployments", input as JsonObject), JSON.stringify(input)).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const search of ["", "Docs", "a&b=c", "a/b", "a b", "a%20b", "a#b", "x".repeat(101)]) {
      await expect(run(map, "vercel_list_projects", { search }), search).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(2);
  });
});

describe("write tools", () => {
  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.method === "GET") return { json: { ...DEPLOYMENT, readyState: "READY" } };
      if (request.url.pathname.includes("/promote/")) return { status: 201, text: "" };
      if (request.method === "POST") return { json: { id: "dpl_new", url: "docs-new.vercel.app", readyState: "QUEUED", target: "production", inspectorUrl: "https://vercel.com/n", env: ["SECRET=1"] } };
      if (request.method === "PATCH") return { json: { id: DPL, readyState: "CANCELED", url: "docs-abc.vercel.app", meta: { x: 1 } } };
      return { json: { uid: DPL, state: "DELETED", extra: 1 } };
    });
    const map = tools({ fetch, teamId: "team_abc1" });
    const redeploy = await run(map, "vercel_redeploy_deployment", { deploymentId: DPL, target: "production" });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([`GET /v13/deployments/${DPL}`, "POST /v13/deployments"]);
    expect(requests[0]!.headers["Content-Type"]).toBeUndefined();
    expect(requests[1]!.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(requests[1]!.body!)).toEqual({ name: "docs", project: PRJ, deploymentId: DPL, target: "production" });
    expect(requests[1]!.url.searchParams.get("teamId")).toBe("team_abc1");
    expect(redeploy).toEqual({ id: "dpl_new", url: "docs-new.vercel.app", readyState: "QUEUED", target: "production", inspectorUrl: "https://vercel.com/n" });

    await run(map, "vercel_redeploy_deployment", { deploymentId: DPL, target: "preview" });
    expect(JSON.parse(requests[3]!.body!)).toEqual({ name: "docs", project: PRJ, deploymentId: DPL });
    await run(map, "vercel_redeploy_deployment", { deploymentId: DPL });
    expect(JSON.parse(requests[5]!.body!)).toEqual({ name: "docs", project: PRJ, deploymentId: DPL });

    const promoted = await run(map, "vercel_promote_deployment", { projectId: PRJ, deploymentId: DPL });
    const promote = requests[6]!;
    expect(`${promote.method} ${promote.url.pathname}`).toBe(`POST /v10/projects/${PRJ}/promote/${DPL}`);
    expect(promote.body).toBeUndefined();
    expect(promoted).toEqual({ promoted: true, status: 201 });

    const cancelled = await run(map, "vercel_cancel_deployment", { deploymentId: DPL });
    expect(`${requests[7]!.method} ${requests[7]!.url.pathname}`).toBe(`PATCH /v12/deployments/${DPL}/cancel`);
    expect(requests[7]!.body).toBeUndefined();
    expect(cancelled).toEqual({ id: DPL, readyState: "CANCELED", url: "docs-abc.vercel.app" });

    const deleted = await run(map, "vercel_delete_deployment", { deploymentId: DPL });
    expect(`${requests[8]!.method} ${requests[8]!.url.pathname}`).toBe(`DELETE /v13/deployments/${DPL}`);
    expect(deleted).toEqual({ uid: DPL, state: "DELETED" });
  });

  it("refuses a redeploy whose read-back lacks a project id or names an unsafe project, before any POST", async () => {
    const cases: unknown[] = [
      { id: DPL, name: "docs" },
      { id: DPL, name: "docs", projectId: "Qm123abc" },
      { id: DPL, name: "docs", projectId: "prj_a/b" },
      { id: DPL, name: "Docs", projectId: PRJ },
      { id: DPL, name: "a---b", projectId: PRJ },
      { id: DPL, name: "", projectId: PRJ },
      { id: DPL, name: "a".repeat(101), projectId: PRJ },
      { id: DPL, name: "a/b", projectId: PRJ },
      { id: DPL, projectId: PRJ }
    ];
    for (const readBack of cases) {
      const { fetch, requests } = fakeFetch(() => ({ json: readBack }));
      await expect(run(tools({ fetch }), "vercel_redeploy_deployment", { deploymentId: DPL }), JSON.stringify(readBack)).rejects.toMatchObject({ code: "invalid_response" });
      expect(requests.map((r) => r.method)).toEqual(["GET"]);
    }
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "vercel_redeploy_deployment", { deploymentId: DPL, target: "staging" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("refuses an id or name that could change the request path, without calling Vercel", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const bad = [
      "", "dpl_", "docs", "docs-abc.vercel.app", "dpl_a/b", "dpl_a?x=1", "dpl_a#x", "dpl_a%2e", "dpl_..", "dpl_a.b", "dpl_a&b", "dpl_a=b", "dpl_a b", "dpl_a\n", "dpl_a\u0000",
      "../v1", "dpl_é", `dpl_${"a".repeat(65)}`, "prj_abc", 7, null
    ];
    for (const deploymentId of bad) {
      for (const name of ["vercel_get_deployment", "vercel_get_deployment_events", "vercel_cancel_deployment", "vercel_delete_deployment", "vercel_redeploy_deployment"] as const) {
        await expect(run(map, name, { deploymentId } as JsonObject), `${name} ${String(deploymentId)}`).rejects.toMatchObject({ name: "VercelToolError", code: "invalid_input" });
      }
      await expect(run(map, "vercel_promote_deployment", { projectId: PRJ, deploymentId } as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const projectId of ["", "prj_", "Qm123", "my-project", "prj_a/b", "prj_a.b", "prj_a?b", "prj_a%b", "prj_a b", `prj_${"a".repeat(65)}`, "dpl_abc"]) {
      await expect(run(map, "vercel_list_env_names", { projectId }), projectId).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "vercel_promote_deployment", { projectId, deploymentId: DPL }), projectId).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "vercel_list_deployments", { projectId }), projectId).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
    const ok = fakeFetch(() => ({ json: DEPLOYMENT }));
    await run(tools({ fetch: ok.fetch }), "vercel_get_deployment", { deploymentId: `dpl_${"A".repeat(64)}` });
    expect(ok.requests).toHaveLength(1);
  });

  it("vercel_delete_deployment never sends the url query param and refuses a hostname or dot-segment id before any fetch", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { uid: DPL, state: "DELETED" } }));
    const map = tools({ fetch });
    for (const deploymentId of ["docs-abc.vercel.app", "..", ".", "dpl_..", "dpl_.", "https://docs-abc.vercel.app", "dpl_a/../b"]) {
      await expect(run(map, "vercel_delete_deployment", { deploymentId, url: "docs-abc.vercel.app" }), deploymentId).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
    await run(map, "vercel_delete_deployment", { deploymentId: DPL, url: "other.vercel.app" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.searchParams.has("url")).toBe(false);
    expect(requests[0]!.url.search).toBe("");
    expect(requests[0]!.url.pathname).toBe(`/v13/deployments/${DPL}`);
  });
});

describe("errors", () => {
  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const { fetch } = fakeFetch(() => ({
      status: 400,
      json: { error: { code: "env_value_invalid_length", message: `value for ${TOKEN} bad`, key: "DATABASE_URL", value: "postgres://secret", limit: 4096 } }
    }));
    const error = await run(tools({ fetch }), "vercel_get_deployment", { deploymentId: DPL }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(vercel.VercelToolError);
    expect(error).toMatchObject({ code: "http_error", status: 400, vendorCode: "env_value_invalid_length" });
    const text = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack ?? ""}`;
    for (const leak of [TOKEN, "DATABASE_URL", "postgres://", "4096", " bad", DPL]) expect(text, leak).not.toContain(leak);
    expect((error as Error).message).toBe("Vercel vercel_get_deployment failed: HTTP 400 (env_value_invalid_length).");

    const byStatus: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of byStatus) {
      const answer = fakeFetch(() => ({ status, json: { error: { code: "Bad Code!", message: "m" } } }));
      const e = await run(tools({ fetch: answer.fetch }), "vercel_list_projects").catch((x: unknown) => x) as VercelModule.VercelToolError;
      expect(e).toMatchObject({ code, status });
      expect(e.vendorCode).toBeUndefined();
      expect(e.message).toBe(`Vercel vercel_list_projects failed: HTTP ${status}.`);
    }
    const limited = fakeFetch(() => ({
      status: 429, json: { error: { code: "rate_limit_exceeded", message: "slow down" } },
      headers: { "X-RateLimit-Limit": "500", "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": "1700000123" }
    }));
    const hinted = await run(tools({ fetch: limited.fetch }), "vercel_list_projects").catch((x: unknown) => x) as VercelModule.VercelToolError;
    expect(hinted).toMatchObject({ code: "rate_limited", status: 429, vendorCode: "rate_limit_exceeded", rateLimitReset: 1700000123 });
    expect(hinted.message).not.toContain("slow down");
    const junk = fakeFetch(() => ({ status: 429, json: { error: { code: "rate_limited" } }, headers: { "X-RateLimit-Reset": "soon, see https://evil.example" } }));
    const unhinted = await run(tools({ fetch: junk.fetch }), "vercel_list_projects").catch((x: unknown) => x) as VercelModule.VercelToolError;
    expect(unhinted.rateLimitReset).toBeUndefined();
    expect(unhinted.message).not.toContain("evil");

    const dropped: VercelFetch = async (url) => { throw new Error(`connect ECONNREFUSED ${url} Bearer ${TOKEN}`); };
    const lost = await run(tools({ fetch: dropped }), "vercel_list_projects").catch((x: unknown) => x) as VercelModule.VercelToolError;
    expect(lost.message).not.toContain(TOKEN);
    expect(lost.message).not.toContain("ECONNREFUSED");
    const html = fakeFetch(() => ({ text: "<html>gateway</html>" }));
    await expect(run(tools({ fetch: html.fetch }), "vercel_list_projects")).rejects.toMatchObject({ code: "invalid_response" });
  });
});

describe("in a run", () => {
  function redeployModel() {
    return scriptedModel({ id: "vercel-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "vercel_redeploy_deployment", arguments: { deploymentId: DPL } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Vercel is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: DEPLOYMENT }));
    const model = redeployModel();
    const output = await runAgent({ name: "Deployer", model: model.id, tools: vercel.createVercelTools({ token: TOKEN, fetch }) }, "Redeploy the docs.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "vercel_redeploy_deployment", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the critical risk, and calls Vercel only once approved", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: request.method === "GET" ? DEPLOYMENT : { id: "dpl_new", readyState: "QUEUED" } }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = redeployModel();
    const denied = await runAgent({ name: "Deployer", model: model.id, tools: vercel.createVercelTools({ token: TOKEN, fetch }) }, "Redeploy the docs.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "vercel_redeploy_deployment", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);
    model = redeployModel();
    const approved = await runAgent({ name: "Deployer", model: model.id, tools: vercel.createVercelTools({ token: TOKEN, fetch }) }, "Redeploy the docs.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { id: "dpl_new" } });
    expect(requests.map((r) => r.method)).toEqual(["GET", "POST"]);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });
});
