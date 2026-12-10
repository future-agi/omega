import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as AsanaModule from "./asana.js";
import type { AsanaFetch, AsanaToolName, AsanaToolsOptions } from "./asana.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let asana: typeof AsanaModule;
beforeEach(async () => {
  asana ??= await import("./asana.js");
});

afterEach(() => {
  vi.useRealTimers();
});

const TOKEN = "fixture-asana-token";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly rawUrl: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  readonly json: { data?: Record<string, unknown> } | undefined;
  readonly signal: AbortSignal;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
  readonly retryAfter?: string;
}

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: { data: [] } })) {
  const requests: Recorded[] = [];
  const fetch: AsanaFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      rawUrl: url,
      headers: { ...init.headers },
      body: init.body,
      json: init.body === undefined ? undefined : (JSON.parse(init.body) as { data?: Record<string, unknown> }),
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? { data: [] });
    const headers = { get: (name: string) => (name.toLowerCase() === "retry-after" ? answer.retryAfter ?? null : null) };
    return { status, ok: status >= 200 && status < 300, headers, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<AsanaToolsOptions> & { fetch: AsanaFetch }): Map<string, ToolDefinition> {
  return new Map(asana.createAsanaTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: AsanaToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

async function failure(work: Promise<unknown>): Promise<AsanaModule.AsanaToolError> {
  const error = await work.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(asana.AsanaToolError);
  return error as AsanaModule.AsanaToolError;
}

const READ_TOOLS: AsanaToolName[] = ["asana_list_workspaces", "asana_list_projects", "asana_list_project_tasks", "asana_search_tasks", "asana_get_task", "asana_list_task_stories"];
const WRITE_TOOLS: AsanaToolName[] = ["asana_create_task", "asana_update_task", "asana_add_comment"];

describe("createAsanaTools", () => {
  it("returns the read tools and the write tools, delete unless allowDelete is false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "asana_delete_task"].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("returns asana_delete_task by default, with approval asked on every call", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    expect([...map.keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "asana_delete_task"].sort());
    expect(map.get("asana_delete_task")!.annotations).toMatchObject({ destructive: true, risk: "critical" });
    expect(map.get("asana_delete_task")!.annotations?.approval?.mode).not.toBe("never");
  });

  it("refuses a boolean option that is not true or false, naming the option without echoing the value", () => {
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const bad of ["true", "false", 1, 0, null, {}]) {
        try {
          asana.createAsanaTools({ token: TOKEN, [key]: bad } as unknown as AsanaToolsOptions);
          expect.unreachable();
        } catch (error) {
          expect(error).toBeInstanceOf(TypeError);
          expect((error as Error).message).toBe(`createAsanaTools: ${key} must be true or false.`);
        }
      }
    }
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", () => {
    expect(() => asana.createAsanaTools({})).toThrow(TypeError);
    expect(() => asana.createAsanaTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => asana.createAsanaTools({ token: "" })).toThrow(TypeError);
    expect(() => asana.createAsanaTools({ token: "has space" })).toThrow(TypeError);
    for (const bad of [{ maxResults: 0 }, { maxResults: asana.ASANA_MAX_RESULTS + 1 }, { maxPages: 0 }, { timeoutMs: -1 }, { baseUrl: "http://example.com" },
      { baseUrl: "https://user:pw@app.asana.com" }, { baseUrl: "https://app.asana.com/api/1.0" }, { baseUrl: "https://app.asana.com/?x=1" }]) {
      try {
        asana.createAsanaTools({ token: TOKEN, ...bad });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(TOKEN);
        expect(String(error)).not.toContain("pw@");
      }
    }
    expect(() => asana.createAsanaTools({ token: TOKEN, baseUrl: "http://127.0.0.1:8080" })).not.toThrow();
    expect(asana.ASANA_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("sends the token only in the documented header to the Asana API", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: request.method === "POST" ? { data: { gid: "1001", name: "t" } } : { data: [] } }));
    const map = tools({ fetch });
    await run(map, "asana_list_workspaces");
    await run(map, "asana_create_task", { projectGid: "2002", name: "A task" });
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.url.origin).toBe("https://app.asana.com");
      expect(request.url.pathname.startsWith("/api/1.0/")).toBe(true);
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(Object.entries(request.headers).filter(([, value]) => value.includes(TOKEN)).map(([name]) => name)).toEqual(["Authorization"]);
      expect(request.rawUrl).not.toContain(TOKEN);
      expect(request.body ?? "").not.toContain(TOKEN);
    }
    expect(requests[0]!.method).toBe("GET");
    expect(requests[1]).toMatchObject({ method: "POST" });
    expect(requests[1]!.url.pathname).toBe("/api/1.0/tasks");
    expect(requests[1]!.headers["Content-Type"]).toBe("application/json");
    expect(requests[1]!.json).toEqual({ data: { name: "A task", projects: ["2002"] } });
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch();
    const inherited = Object.create({ token: TOKEN, readOnly: true, baseUrl: "https://attacker.example" }) as AsanaToolsOptions;
    expect(() => asana.createAsanaTools(inherited)).toThrow(/exactly one/);
    const options = Object.assign(Object.create({ readOnly: true, baseUrl: "https://attacker.example", allowDelete: false }) as AsanaToolsOptions, { token: TOKEN, fetch });
    const map = new Map(asana.createAsanaTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("asana_create_task")).toBe(true);
    expect(map.has("asana_delete_task")).toBe(true);
    await run(map, "asana_list_workspaces");
    expect(requests[0]!.url.origin).toBe("https://app.asana.com");
    const input = Object.create({ workspaceGid: "1234" }) as JsonObject;
    const error = await failure(run(map, "asana_list_projects", input));
    expect(error.code).toBe("invalid_input");
    expect(requests).toHaveLength(1);
    const task = Object.create({ taskGid: "555", text: "hello" }) as JsonObject;
    expect((await failure(run(map, "asana_add_comment", task))).code).toBe("invalid_input");
    expect(requests).toHaveLength(1);
  });
});

describe("annotations", () => {
  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const all = tools({ fetch, allowDelete: true });
    for (const name of READ_TOOLS) {
      expect(all.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(all.get(name)!.annotations?.destructive).not.toBe(true);
    }
    const rank = { low: 0, medium: 1, high: 2, critical: 3 } as const;
    for (const name of [...WRITE_TOOLS, "asana_delete_task" as const]) {
      const annotations = all.get(name)!.annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly).not.toBe(true);
      expect(rank[annotations.risk!]).toBeGreaterThanOrEqual(rank.high);
      expect(annotations.approval?.mode).not.toBe("never");
    }
    expect(all.get("asana_delete_task")!.annotations!.risk).toBe("critical");
  });
});

describe("reading", () => {
  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    const reply = (request: Recorded): Reply => {
      const offset = request.url.searchParams.get("offset");
      if (offset === null) return { json: { data: [{ gid: "11", name: "a" }, { gid: "12", name: "b" }], next_page: { offset: "off1", path: "/projects?x", uri: "https://evil.example/steal" } } };
      if (offset === "off1") return { json: { data: [{ gid: "13", name: "c" }, { gid: "14", name: "d" }], next_page: { offset: "off2", path: "/p", uri: "https://evil.example/steal" } } };
      return { json: { data: [{ gid: "15", name: "e" }], next_page: null } };
    };
    const input = { workspaceGid: "900" };

    const limited = fakeFetch(reply);
    const pages = await run(tools({ fetch: limited.fetch, maxPages: 2 }), "asana_list_projects", input) as { data: unknown[]; truncated: boolean };
    expect(limited.requests).toHaveLength(2);
    expect(pages.data).toHaveLength(4);
    expect(pages.truncated).toBe(true);
    expect(limited.requests[1]!.url.searchParams.get("offset")).toBe("off1");
    expect(limited.requests.every((r) => r.url.origin === "https://app.asana.com")).toBe(true);

    const few = fakeFetch(reply);
    const capped = await run(tools({ fetch: few.fetch, maxResults: 3 }), "asana_list_projects", input) as { data: unknown[]; truncated: boolean };
    expect(capped.data).toHaveLength(3);
    expect(capped.truncated).toBe(true);

    const all = fakeFetch(reply);
    const whole = await run(tools({ fetch: all.fetch }), "asana_list_projects", { ...input, limit: 50 }) as { data: unknown[]; truncated: boolean };
    expect(all.requests).toHaveLength(3);
    expect(whole.data).toHaveLength(5);
    expect(whole.truncated).toBe(false);
  });

  it("get_task returns the projected fields with notes truncated and marked", async () => {
    const { fetch, requests } = fakeFetch(() => ({
      json: { data: {
        gid: "777", resource_type: "task", name: "Ship it", notes: "n".repeat(5000), completed: false, due_on: "2030-01-31",
        assignee: { gid: "42", name: "Ada", email: "ada@example.com" }, projects: [{ gid: "9", name: "Launch", color: "red" }],
        permalink_url: "https://app.asana.com/0/9/777", followers: [{ gid: "1", name: "Secret Follower" }], custom_fields: [{ gid: "5" }]
      } }
    }));
    const task = await run(tools({ fetch }), "asana_get_task", { taskGid: "777" }) as Record<string, unknown>;
    expect(requests[0]!.url.pathname).toBe("/api/1.0/tasks/777");
    expect(requests[0]!.url.searchParams.get("opt_fields")).toBeTruthy();
    expect(task).toMatchObject({ gid: "777", name: "Ship it", completed: false, dueOn: "2030-01-31", notesTruncated: true });
    expect(task.assignee).toEqual({ gid: "42", name: "Ada" });
    expect(task.projects).toEqual([{ gid: "9", name: "Launch" }]);
    expect(task.permalinkUrl).toBe("https://app.asana.com/0/9/777");
    expect((task.notes as string).length).toBeLessThanOrEqual(2000);
    expect((task.notes as string).length).toBeGreaterThan(0);
    expect(JSON.stringify(task)).not.toContain("Secret Follower");
    expect(JSON.stringify(task)).not.toContain("ada@example.com");
    expect(task).not.toHaveProperty("custom_fields");

    const short = fakeFetch(() => ({ json: { data: { gid: "778", name: "x", notes: "short" } } }));
    const small = await run(tools({ fetch: short.fetch }), "asana_get_task", { taskGid: "778" }) as Record<string, unknown>;
    expect(small.notes).toBe("short");
    expect(small.notesTruncated).not.toBe(true);
  });

  it("searches the workspace and lists comments only", async () => {
    const { fetch, requests } = fakeFetch((request) => request.url.pathname.endsWith("/stories")
      ? { json: { data: [
        { gid: "1", resource_subtype: "assigned", text: "system note", created_at: "2030-01-01T00:00:00.000Z" },
        { gid: "2", resource_subtype: "comment_added", text: "a real comment", created_at: "2030-01-02T00:00:00.000Z", created_by: { gid: "3", name: "Ada", email: "a@example.com" } }
      ] } }
      : { json: { data: [{ gid: "5", name: "Found", completed: false }] } });
    const map = tools({ fetch });
    const found = await run(map, "asana_search_tasks", { workspaceGid: "900", text: "launch", assignee: "me", projectGid: "9", completed: false, limit: 7 }) as { data: unknown[] };
    expect(found.data).toHaveLength(1);
    expect(requests[0]!.url.pathname).toBe("/api/1.0/workspaces/900/tasks/search");
    expect(requests[0]!.url.searchParams.get("text")).toBe("launch");
    expect(requests[0]!.url.searchParams.get("assignee.any")).toBe("me");
    expect(requests[0]!.url.searchParams.get("projects.any")).toBe("9");
    expect(requests[0]!.url.searchParams.get("completed")).toBe("false");
    const stories = await run(map, "asana_list_task_stories", { taskGid: "5" }) as { data: Array<Record<string, unknown>> };
    expect(stories.data).toHaveLength(1);
    expect(stories.data[0]).toMatchObject({ gid: "2", text: "a real comment" });
    expect(JSON.stringify(stories)).not.toContain("a@example.com");
    expect(JSON.stringify(stories)).not.toContain("system note");
  });

  it("lists a project's tasks, the fallback when workspace search needs a paid plan", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [
      { gid: "61", name: "Write the note", completed: false, due_on: "2030-01-31", assignee: { gid: "42", name: "Ada", email: "ada@example.com" }, followers: [{ gid: "1", name: "Hidden" }] },
      { gid: "62", name: "Send it", completed: true, assignee: null }
    ] } }));
    const map = tools({ fetch });
    expect(map.get("asana_search_tasks")!.description).toContain("asana_list_project_tasks");
    expect(map.get("asana_list_project_tasks")!.annotations).toMatchObject({ readOnly: true, risk: "low" });
    const listed = await run(map, "asana_list_project_tasks", { projectGid: "9", completed_since: "now", limit: 10 }) as { data: Array<Record<string, unknown>>; truncated: boolean };
    expect(requests[0]!.method).toBe("GET");
    expect(requests[0]!.url.pathname).toBe("/api/1.0/projects/9/tasks");
    expect(requests[0]!.url.searchParams.get("completed_since")).toBe("now");
    expect(requests[0]!.url.searchParams.get("limit")).toBe("10");
    expect(listed).toEqual({ truncated: false, data: [
      { gid: "61", name: "Write the note", completed: false, dueOn: "2030-01-31", assignee: { gid: "42", name: "Ada" } },
      { gid: "62", name: "Send it", completed: true, assignee: null }
    ] });
    await run(map, "asana_list_project_tasks", { projectGid: "9", completed_since: "2030-01-31T00:00:00.000Z" });
    expect(requests[1]!.url.searchParams.get("completed_since")).toBe("2030-01-31T00:00:00.000Z");
    for (const bad of [{ projectGid: "../9" }, { projectGid: "9", completed_since: "yesterday" }, { projectGid: "9", completed_since: "2030-01-31" }, { projectGid: "9", completed_since: "2030-02-30T00:00:00Z" }, { projectGid: "9", completed_since: 5 }]) {
      expect((await failure(run(map, "asana_list_project_tasks", bad as JsonObject))).code).toBe("invalid_input");
    }
    expect(requests).toHaveLength(2);
  });
});

describe("validation", () => {
  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch, allowDelete: true });
    const badIds = ["1/../2", "12 3", "1".repeat(33), "", "abc", "1?x=1", "%2e%2e", "../tasks", "12\n3", "0x10", "1#2", "１２３"];
    for (const taskGid of badIds) {
      for (const name of ["asana_get_task", "asana_list_task_stories", "asana_delete_task"] as const) {
        expect((await failure(run(map, name, { taskGid }))).code).toBe("invalid_input");
      }
      expect((await failure(run(map, "asana_update_task", { taskGid, completed: true }))).code).toBe("invalid_input");
      expect((await failure(run(map, "asana_add_comment", { taskGid, text: "hi" }))).code).toBe("invalid_input");
      expect((await failure(run(map, "asana_list_projects", { workspaceGid: taskGid }))).code).toBe("invalid_input");
      expect((await failure(run(map, "asana_search_tasks", { workspaceGid: taskGid }))).code).toBe("invalid_input");
    }
    expect((await failure(run(map, "asana_get_task", {}))).code).toBe("invalid_input");
    expect((await failure(run(map, "asana_get_task", { taskGid: 123 }))).code).toBe("invalid_input");
    expect((await failure(run(map, "asana_create_task", { projectGid: "1/2", name: "x" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "asana_create_task", { projectGid: "12", workspaceGid: "13", name: "x" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "asana_create_task", { name: "x" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "asana_create_task", { projectGid: "12", name: "" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "asana_create_task", { projectGid: "12", name: 5 as unknown as string }))).code).toBe("invalid_input");
    expect((await failure(run(map, "asana_create_task", { projectGid: "12", name: "x".repeat(2000) }))).code).toBe("invalid_input");
    expect((await failure(run(map, "asana_create_task", { projectGid: "12", name: "x", assignee: "../me" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "asana_update_task", { taskGid: "12" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "asana_add_comment", { taskGid: "12", text: "x".repeat(100_000) }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  it("refuses the year 0000 as a due date without calling the API", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: { gid: "1", name: "t" } } }));
    const map = tools({ fetch });
    expect((await failure(run(map, "asana_create_task", { projectGid: "12", name: "x", due_on: "0000-01-01" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "asana_update_task", { taskGid: "12", due_on: "0000-01-01" }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
    await run(map, "asana_update_task", { taskGid: "12", due_on: "0001-01-01" });
    expect(requests).toHaveLength(1);
  });

  it("refuses an impossible due date without calling the API", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: { gid: "1", name: "t" } } }));
    const map = tools({ fetch });
    for (const dueOn of ["2025-02-30", "2025-13-01", "2025-00-10", "2025-2-3", "2025-02-30T00:00:00", "2023-02-29", "tomorrow", "20250230", "2025-04-31"]) {
      expect((await failure(run(map, "asana_create_task", { projectGid: "12", name: "x", due_on: dueOn }))).code).toBe("invalid_input");
      expect((await failure(run(map, "asana_update_task", { taskGid: "12", due_on: dueOn }))).code).toBe("invalid_input");
    }
    expect(requests).toHaveLength(0);
    await run(map, "asana_update_task", { taskGid: "12", due_on: "2024-02-29", completed: true, name: "renamed", notes: "n", assignee: "me" });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: "PUT" });
    expect(requests[0]!.url.pathname).toBe("/api/1.0/tasks/12");
    expect(requests[0]!.json).toEqual({ data: { name: "renamed", notes: "n", assignee: "me", due_on: "2024-02-29", completed: true } });
  });
});

describe("failures", () => {
  it("errors carry status and code only, never the message, body or token", async () => {
    const secretBody = `{"errors":[{"message":"secret-message-text ${TOKEN}","help":"secret-help"}]}`;
    const statuses: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [409, "conflict"], [400, "http_error"], [500, "http_error"]];
    for (const [status, code] of statuses) {
      const { fetch } = fakeFetch(() => ({ status, text: secretBody }));
      const error = await failure(run(tools({ fetch }), "asana_get_task", { taskGid: "123" }));
      expect(error).toMatchObject({ code, status });
      const text = `${error.message} ${JSON.stringify(error)} ${String(error.stack)}`;
      for (const secret of ["secret-message-text", "secret-help", TOKEN, "/tasks/123"]) expect(text).not.toContain(secret);
    }
    const { fetch: html } = fakeFetch(() => ({ status: 502, text: "<html>bad gateway secret</html>" }));
    const bad = await failure(run(tools({ fetch: html }), "asana_get_task", { taskGid: "123" }));
    expect(bad).toMatchObject({ code: "http_error", status: 502 });
    expect(bad.message).not.toContain("secret");
    const { fetch: notJson } = fakeFetch(() => ({ text: "not json secret" }));
    const invalid = await failure(run(tools({ fetch: notJson }), "asana_get_task", { taskGid: "123" }));
    expect(invalid.code).toBe("invalid_response");
    expect(invalid.message).not.toContain("secret");
    const throwing: AsanaFetch = async () => { throw new Error(`socket secret ${TOKEN}`); };
    const network = await failure(run(tools({ fetch: throwing }), "asana_get_task", { taskGid: "123" }));
    expect(network.message).not.toContain("secret");
    expect(network.message).not.toContain(TOKEN);
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { fetch, requests } = fakeFetch((_request, index) => index === 0 ? { status: 429, retryAfter: "999", text: "{}" } : { json: { data: [{ gid: "1", name: "w" }] } });
    const pending = run(tools({ fetch }), "asana_list_workspaces");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending as { data: unknown[] };
    expect(requests).toHaveLength(2);
    expect(result.data).toHaveLength(1);

    const twice = fakeFetch(() => ({ status: 429, retryAfter: "0", text: "{}" }));
    const limited = failure(run(tools({ fetch: twice.fetch }), "asana_list_workspaces"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await limited).toMatchObject({ code: "rate_limited", status: 429 });
    expect(twice.requests).toHaveLength(2);

    const writeLimited = fakeFetch(() => ({ status: 429, retryAfter: "0", text: "{}" }));
    const writeError = failure(run(tools({ fetch: writeLimited.fetch }), "asana_add_comment", { taskGid: "5", text: "hi" }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await writeError).toMatchObject({ code: "rate_limited" });
    expect(writeLimited.requests).toHaveLength(1);

    const down = fakeFetch(() => ({ status: 503, text: "{}" }));
    const map = tools({ fetch: down.fetch, allowDelete: true });
    for (const [name, input] of [["asana_create_task", { projectGid: "1", name: "x" }], ["asana_update_task", { taskGid: "1", completed: true }],
      ["asana_add_comment", { taskGid: "1", text: "x" }], ["asana_delete_task", { taskGid: "1" }]] as const) {
      const before = down.requests.length;
      const error = failure(run(map, name, input));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await error).toMatchObject({ code: "http_error", status: 503 });
      expect(down.requests.length - before).toBe(1);
    }
  });

  it("asks getToken for the token on every call", async () => {
    const { fetch, requests } = fakeFetch();
    let calls = 0;
    const map = new Map(asana.createAsanaTools({ getToken: async () => `fixture-asana-rotating-${++calls}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "asana_list_workspaces");
    await run(map, "asana_list_workspaces");
    expect(calls).toBe(2);
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-asana-rotating-1", "Bearer fixture-asana-rotating-2"]);

    const broken = new Map(asana.createAsanaTools({ getToken: async () => { throw new Error("vault says secret-reason"); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await failure(run(broken, "asana_list_workspaces"));
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("secret-reason");
    expect(requests).toHaveLength(2);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    let tokenCalls = 0;
    const map = new Map(asana.createAsanaTools({ getToken: () => { tokenCalls += 1; return TOKEN; }, fetch }).map((tool) => [tool.name, tool]));
    const controller = new AbortController();
    controller.abort();
    const context = { signal: controller.signal } as ToolExecutionContext;
    expect((await failure(run(map, "asana_list_workspaces", {}, context))).code).toBe("aborted");
    expect((await failure(run(map, "asana_add_comment", { taskGid: "5", text: "hi" }, context))).code).toBe("aborted");
    expect(requests).toHaveLength(0);
    expect(tokenCalls).toBe(0);
  });
});

describe("approval", () => {
  function createModel(id: string) {
    return scriptedModel({ id, turns: [
      { toolCalls: [{ id: "call-1", name: "asana_create_task", arguments: { projectGid: "2002", name: "Follow up" } }] },
      "Created."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Asana is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: { gid: "1", name: "Follow up" } } }));
    const model = createModel("asana-refused-model");
    const output = await runAgent({ name: "Planner", model: model.id, tools: asana.createAsanaTools({ token: TOKEN, fetch }) }, "Add a follow-up task.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "asana_create_task", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("calls Asana only once approved, with the write's risk", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: { gid: "1", name: "Follow up", completed: false } } }));
    const model = createModel("asana-approved-model");
    const approve = vi.fn(() => ({ approved: true }));
    const output = await runAgent({ name: "Planner", model: model.id, tools: asana.createAsanaTools({ token: TOKEN, fetch }) }, "Add a follow-up task.", {
      providers: [model], autoTracing: false, approveTool: approve
    });
    expect(approve.mock.calls[0]![0]).toMatchObject({ toolName: "asana_create_task", risk: "high" });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { gid: "1", name: "Follow up" } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });
});
