import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as ClickUpModule from "./clickup.js";
import type { ClickUpFetch, ClickUpToolName, ClickUpToolsOptions } from "./clickup.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let clickup: typeof ClickUpModule;
beforeEach(async () => {
  clickup ??= await import("./clickup.js");
});

afterEach(() => {
  vi.useRealTimers();
});

const TOKEN = "fixture-clickup-token";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly rawUrl: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  readonly json: Record<string, unknown> | undefined;
  readonly signal: AbortSignal;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
  readonly retryAfter?: string;
}

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: { teams: [] } })) {
  const requests: Recorded[] = [];
  const fetch: ClickUpFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      rawUrl: url,
      headers: { ...init.headers },
      body: init.body,
      json: init.body === undefined ? undefined : (JSON.parse(init.body) as Record<string, unknown>),
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    const headers = { get: (name: string) => (name.toLowerCase() === "retry-after" ? answer.retryAfter ?? null : null) };
    return { status, ok: status >= 200 && status < 300, headers, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<ClickUpToolsOptions> & { fetch: ClickUpFetch }): Map<string, ToolDefinition> {
  return new Map(clickup.createClickUpTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: ClickUpToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

async function failure(work: Promise<unknown>): Promise<ClickUpModule.ClickUpToolError> {
  const error = await work.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(clickup.ClickUpToolError);
  return error as ClickUpModule.ClickUpToolError;
}

const READ_TOOLS: ClickUpToolName[] = ["clickup_list_workspaces", "clickup_list_spaces", "clickup_list_lists", "clickup_search_tasks", "clickup_get_task", "clickup_list_comments"];
const WRITE_TOOLS: ClickUpToolName[] = ["clickup_create_task", "clickup_update_task", "clickup_add_comment"];

/** A page of `count` comments with ids and dates counting up from `first`. */
function commentPage(first: number, count: number): { comments: unknown[] } {
  return {
    comments: Array.from({ length: count }, (_unused, i) => ({
      id: String(first + i), comment_text: `comment ${first + i}`, date: String(1_700_000_000_000 + first + i), user: { id: 5, username: "Ada", email: "ada@example.com" }
    }))
  };
}

describe("createClickUpTools", () => {
  it("returns read, write and delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "clickup_delete_task"].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", () => {
    expect(() => clickup.createClickUpTools({})).toThrow(TypeError);
    expect(() => clickup.createClickUpTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => clickup.createClickUpTools({ token: "" })).toThrow(TypeError);
    expect(() => clickup.createClickUpTools({ token: "has space" })).toThrow(TypeError);
    for (const bad of [{ maxResults: 0 }, { maxResults: clickup.CLICKUP_MAX_RESULTS + 1 }, { maxPages: 0 }, { timeoutMs: -1 }, { baseUrl: "http://example.com" },
      { baseUrl: "https://user:pw@api.clickup.com" }, { baseUrl: "https://api.clickup.com/api/v2" }, { baseUrl: "https://api.clickup.com/?x=1" },
      { readOnly: "yes" }, { allowDelete: 1 }, { tokenType: "basic" }]) {
      try {
        clickup.createClickUpTools({ token: TOKEN, ...(bad as Partial<ClickUpToolsOptions>) });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(TOKEN);
        expect(String(error)).not.toContain("pw@");
      }
    }
    expect(() => clickup.createClickUpTools({ token: TOKEN, baseUrl: "http://127.0.0.1:8080" })).not.toThrow();
    expect(clickup.CLICKUP_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("rejects a readOnly or allowDelete that is not true or false, naming the option without echoing the value", () => {
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const bad of ["false", 0, 1, null, "secret-flag-value"]) {
        let caught: unknown;
        try {
          clickup.createClickUpTools({ token: TOKEN, [key]: bad } as unknown as ClickUpToolsOptions);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(TypeError);
        expect((caught as Error).message).toBe(`createClickUpTools: ${key} must be true or false.`);
        expect((caught as Error).message).not.toContain("secret-flag-value");
      }
      expect(() => clickup.createClickUpTools({ token: TOKEN, [key]: undefined } as unknown as ClickUpToolsOptions)).not.toThrow();
    }
  });

  it("sends the token only in the documented header to the ClickUp API", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: request.method === "POST" ? { id: "abc123", name: "t" } : { teams: [] } }));
    const map = tools({ fetch });
    await run(map, "clickup_list_workspaces");
    await run(map, "clickup_create_task", { listId: "2002", name: "A task", description: "d", assignees: [42], due_date: 1_900_000_000_000, priority: 2 });
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.url.origin).toBe("https://api.clickup.com");
      expect(request.url.pathname.startsWith("/api/v2/")).toBe(true);
      // A personal token goes in Authorization as it is, with no Bearer prefix.
      expect(request.headers.Authorization).toBe(TOKEN);
      expect(Object.entries(request.headers).filter(([, value]) => value.includes(TOKEN)).map(([name]) => name)).toEqual(["Authorization"]);
      expect(request.rawUrl).not.toContain(TOKEN);
      expect(request.body ?? "").not.toContain(TOKEN);
    }
    expect(requests[0]).toMatchObject({ method: "GET" });
    expect(requests[0]!.url.pathname).toBe("/api/v2/team");
    expect(requests[1]).toMatchObject({ method: "POST" });
    expect(requests[1]!.url.pathname).toBe("/api/v2/list/2002/task");
    expect(requests[1]!.headers["Content-Type"]).toBe("application/json");
    expect(requests[1]!.json).toEqual({ name: "A task", description: "d", assignees: [42], due_date: 1_900_000_000_000, priority: 2 });

    const oauth = fakeFetch();
    await run(tools({ fetch: oauth.fetch, tokenType: "oauth" }), "clickup_list_workspaces");
    expect(oauth.requests[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch();
    const inherited = Object.create({ token: TOKEN, readOnly: true, baseUrl: "https://attacker.example" }) as ClickUpToolsOptions;
    expect(() => clickup.createClickUpTools(inherited)).toThrow(/exactly one/);
    const options = Object.assign(Object.create({ readOnly: true, baseUrl: "https://attacker.example", allowDelete: false, tokenType: "oauth" }) as ClickUpToolsOptions, { token: TOKEN, fetch });
    const map = new Map(clickup.createClickUpTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("clickup_create_task")).toBe(true);
    expect(map.has("clickup_delete_task")).toBe(true);
    await run(map, "clickup_list_workspaces");
    expect(requests[0]!.url.origin).toBe("https://api.clickup.com");
    expect(requests[0]!.headers.Authorization).toBe(TOKEN);
    const input = Object.create({ teamId: "1234" }) as JsonObject;
    expect((await failure(run(map, "clickup_list_spaces", input))).code).toBe("invalid_input");
    const task = Object.create({ taskId: "abc123", commentText: "hello" }) as JsonObject;
    expect((await failure(run(map, "clickup_add_comment", task))).code).toBe("invalid_input");
    expect(requests).toHaveLength(1);
  });
});

describe("annotations", () => {
  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const all = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(all.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(all.get(name)!.annotations?.destructive).not.toBe(true);
    }
    const rank = { low: 0, medium: 1, high: 2, critical: 3 } as const;
    for (const name of [...WRITE_TOOLS, "clickup_delete_task" as const]) {
      const annotations = all.get(name)!.annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly).not.toBe(true);
      expect(rank[annotations.risk!]).toBeGreaterThanOrEqual(rank.high);
      expect(annotations.approval?.mode).not.toBe("never");
    }
    expect(all.get("clickup_delete_task")!.annotations!.risk).toBe("critical");
  });
});

describe("reading", () => {
  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    // ClickUp pages comments 25 at a time; the next page starts from the date and id of the last comment.
    const reply = (request: Recorded): Reply => {
      const startId = request.url.searchParams.get("start_id");
      if (startId === null) return { json: commentPage(1, 25) };
      if (startId === "25") return { json: commentPage(26, 25) };
      return { json: commentPage(51, 3) };
    };
    const input = { taskId: "abc123", limit: 100 };

    const limited = fakeFetch(reply);
    const pages = await run(tools({ fetch: limited.fetch, maxPages: 2 }), "clickup_list_comments", input) as { data: unknown[]; truncated: boolean };
    expect(limited.requests).toHaveLength(2);
    expect(pages.data).toHaveLength(50);
    expect(pages.truncated).toBe(true);
    expect(limited.requests[0]!.url.pathname).toBe("/api/v2/task/abc123/comment");
    expect(limited.requests[0]!.url.searchParams.has("start")).toBe(false);
    expect(limited.requests[1]!.url.searchParams.get("start")).toBe(String(1_700_000_000_025));
    expect(limited.requests[1]!.url.searchParams.get("start_id")).toBe("25");
    expect(limited.requests.every((r) => r.url.origin === "https://api.clickup.com")).toBe(true);

    const few = fakeFetch(reply);
    const capped = await run(tools({ fetch: few.fetch, maxResults: 30 }), "clickup_list_comments", input) as { data: unknown[]; truncated: boolean };
    expect(capped.data).toHaveLength(30);
    expect(capped.truncated).toBe(true);

    const all = fakeFetch(reply);
    const whole = await run(tools({ fetch: all.fetch }), "clickup_list_comments", input) as { data: Array<Record<string, unknown>>; truncated: boolean };
    expect(all.requests).toHaveLength(3);
    expect(whole.data).toHaveLength(53);
    expect(whole.truncated).toBe(false);
    expect(whole.data[0]).toEqual({ id: "1", text: "comment 1", date: String(1_700_000_000_001), author: "Ada" });
    expect(JSON.stringify(whole)).not.toContain("ada@example.com");
  });

  it("search pages with page numbers up to maxPages", async () => {
    const reply = (request: Recorded): Reply => {
      const page = Number(request.url.searchParams.get("page"));
      return { json: { tasks: [{ id: `t${page}a`, name: "one" }, { id: `t${page}b`, name: "two" }], last_page: page >= 2 } };
    };
    const input = { teamId: "900", statuses: ["to do", "in progress"], assignees: [42, 43], dueDateGt: 1_700_000_000_000, limit: 100 };

    const limited = fakeFetch(reply);
    const found = await run(tools({ fetch: limited.fetch, maxPages: 2 }), "clickup_search_tasks", input) as { data: unknown[]; truncated: boolean };
    expect(limited.requests.map((r) => r.url.searchParams.get("page"))).toEqual(["0", "1"]);
    expect(limited.requests[0]!.url.pathname).toBe("/api/v2/team/900/task");
    expect(limited.requests[0]!.url.searchParams.getAll("statuses[]")).toEqual(["to do", "in progress"]);
    expect(limited.requests[0]!.url.searchParams.getAll("assignees[]")).toEqual(["42", "43"]);
    expect(limited.requests[0]!.url.searchParams.get("due_date_gt")).toBe("1700000000000");
    expect(found.data).toHaveLength(4);
    expect(found.truncated).toBe(true);

    const all = fakeFetch(reply);
    const whole = await run(tools({ fetch: all.fetch }), "clickup_search_tasks", { teamId: "900", limit: 100 }) as { data: unknown[]; truncated: boolean };
    expect(all.requests).toHaveLength(3);
    expect(whole.data).toHaveLength(6);
    expect(whole.truncated).toBe(false);

    const later = fakeFetch(reply);
    await run(tools({ fetch: later.fetch }), "clickup_search_tasks", { teamId: "900", page: 2 });
    expect(later.requests.map((r) => r.url.searchParams.get("page"))).toEqual(["2"]);
  });

  it("lists workspaces, spaces and lists with the documented fields only", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname === "/api/v2/team") return { json: { teams: [{ id: "900", name: "Acme", color: "#fff", members: [{ user: { email: "x@example.com" } }] }] } };
      if (request.url.pathname.endsWith("/space")) return { json: { spaces: [{ id: "10", name: "Eng", private: false, statuses: [{ status: "open" }] }] } };
      return { json: { lists: [{ id: "20", name: "Backlog", archived: false, task_count: 4, content: "secret-content" }] } };
    });
    const map = tools({ fetch });
    expect(await run(map, "clickup_list_workspaces")).toEqual({ data: [{ id: "900", name: "Acme" }], truncated: false });
    expect(await run(map, "clickup_list_spaces", { teamId: "900" })).toEqual({ data: [{ id: "10", name: "Eng", private: false }], truncated: false });
    const lists = await run(map, "clickup_list_lists", { spaceId: "10" }) as { data: unknown[] };
    expect(lists.data).toEqual([{ id: "20", name: "Backlog", archived: false, taskCount: 4 }]);
    await run(map, "clickup_list_lists", { folderId: "30" });
    expect(requests.map((r) => r.url.pathname)).toEqual(["/api/v2/team", "/api/v2/team/900/space", "/api/v2/space/10/list", "/api/v2/folder/30/list"]);
    expect((await failure(run(map, "clickup_list_lists", {}))).code).toBe("invalid_input");
    expect((await failure(run(map, "clickup_list_lists", { spaceId: "10", folderId: "30" }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(4);
  });

  it("get_task returns the projected fields with the description truncated and marked", async () => {
    const { fetch, requests } = fakeFetch(() => ({
      json: {
        id: "abc123", name: "Ship it", text_content: "n".repeat(5000), status: { status: "open", color: "#000" }, due_date: "1900000000000",
        priority: { priority: "high", color: "#f00" }, assignees: [{ id: 42, username: "Ada", email: "ada@example.com" }],
        url: "https://app.clickup.com/t/abc123", list: { id: "20", name: "Backlog" }, creator: { username: "Secret Creator" }, custom_fields: [{ id: "x" }]
      }
    }));
    const task = await run(tools({ fetch }), "clickup_get_task", { taskId: "abc123" }) as Record<string, unknown>;
    expect(requests[0]!.url.pathname).toBe("/api/v2/task/abc123");
    expect(task).toMatchObject({ id: "abc123", name: "Ship it", status: "open", dueDate: "1900000000000", priority: "high", url: "https://app.clickup.com/t/abc123", descriptionTruncated: true });
    expect(task.assignees).toEqual([{ id: "42", username: "Ada" }]);
    expect((task.description as string).length).toBeLessThanOrEqual(2000);
    expect(JSON.stringify(task)).not.toContain("Secret Creator");
    expect(JSON.stringify(task)).not.toContain("ada@example.com");
    expect(task).not.toHaveProperty("custom_fields");
  });
});

describe("validation", () => {
  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const badTaskIds = ["1/../2", "12 3", "a".repeat(33), "", "1?x=1", "%2e%2e", "../tasks", "12\n3", "a-b", "1#2", "１２３", "DEV-1"];
    for (const taskId of badTaskIds) {
      for (const name of ["clickup_get_task", "clickup_list_comments", "clickup_delete_task"] as const) {
        expect((await failure(run(map, name, { taskId }))).code).toBe("invalid_input");
      }
      expect((await failure(run(map, "clickup_update_task", { taskId, name: "x" }))).code).toBe("invalid_input");
      expect((await failure(run(map, "clickup_add_comment", { taskId, commentText: "hi" }))).code).toBe("invalid_input");
    }
    const badNumeric = ["1/2", "12 3", "1".repeat(21), "", "abc", "1?x=1", "%2e%2e", "../x", "-1", "1.5"];
    for (const id of badNumeric) {
      expect((await failure(run(map, "clickup_list_spaces", { teamId: id }))).code).toBe("invalid_input");
      expect((await failure(run(map, "clickup_search_tasks", { teamId: id }))).code).toBe("invalid_input");
      expect((await failure(run(map, "clickup_list_lists", { spaceId: id }))).code).toBe("invalid_input");
      expect((await failure(run(map, "clickup_list_lists", { folderId: id }))).code).toBe("invalid_input");
      expect((await failure(run(map, "clickup_create_task", { listId: id, name: "x" }))).code).toBe("invalid_input");
    }
    expect((await failure(run(map, "clickup_get_task", {}))).code).toBe("invalid_input");
    expect((await failure(run(map, "clickup_get_task", { taskId: 123 }))).code).toBe("invalid_input");
    expect((await failure(run(map, "clickup_create_task", { name: "x" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "clickup_create_task", { listId: "12", name: "" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "clickup_create_task", { listId: "12", name: 5 as unknown as string }))).code).toBe("invalid_input");
    expect((await failure(run(map, "clickup_create_task", { listId: "12", name: "x".repeat(2000) }))).code).toBe("invalid_input");
    expect((await failure(run(map, "clickup_create_task", { listId: "12", name: "x", priority: 9 }))).code).toBe("invalid_input");
    expect((await failure(run(map, "clickup_create_task", { listId: "12", name: "x", assignees: ["../me"] }))).code).toBe("invalid_input");
    expect((await failure(run(map, "clickup_create_task", { listId: "12", name: "x", due_date: -5 }))).code).toBe("invalid_input");
    expect((await failure(run(map, "clickup_update_task", { taskId: "abc" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "clickup_add_comment", { taskId: "abc", commentText: "x".repeat(100_000) }))).code).toBe("invalid_input");
    expect((await failure(run(map, "clickup_search_tasks", { teamId: "9", statuses: "open" as unknown as string[] }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  it("custom task ids require the team id", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: "DEV-123", name: "x" } }));
    const map = tools({ fetch });
    expect((await failure(run(map, "clickup_get_task", { taskId: "DEV-123", customTaskIds: true }))).code).toBe("invalid_input");
    expect((await failure(run(map, "clickup_get_task", { taskId: "DEV-123", teamId: "900" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "clickup_get_task", { taskId: "DEV-123/../x", customTaskIds: true, teamId: "900" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "clickup_update_task", { taskId: "DEV-123", customTaskIds: true, name: "y" }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
    await run(map, "clickup_get_task", { taskId: "DEV-123", customTaskIds: true, teamId: "900" });
    expect(requests[0]!.url.pathname).toBe("/api/v2/task/DEV-123");
    expect(requests[0]!.url.searchParams.get("custom_task_ids")).toBe("true");
    expect(requests[0]!.url.searchParams.get("team_id")).toBe("900");
    await run(map, "clickup_get_task", { taskId: "abc123" });
    expect(requests[1]!.url.searchParams.has("custom_task_ids")).toBe(false);
  });

  it("builds the update and comment bodies from the given fields only", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: request.url.pathname.endsWith("/comment") ? { id: "77", hist_id: "x", date: 1_700_000_000_000 } : { id: "abc", name: "renamed" } }));
    const map = tools({ fetch });
    await run(map, "clickup_update_task", { taskId: "abc", name: "renamed", status: "done", priority: 1, addAssignees: [4], removeAssignees: [5] });
    expect(requests[0]).toMatchObject({ method: "PUT" });
    expect(requests[0]!.url.pathname).toBe("/api/v2/task/abc");
    expect(requests[0]!.json).toEqual({ name: "renamed", status: "done", priority: 1, assignees: { add: [4], rem: [5] } });
    const comment = await run(map, "clickup_add_comment", { taskId: "abc", commentText: "hello" });
    expect(requests[1]).toMatchObject({ method: "POST" });
    expect(requests[1]!.url.pathname).toBe("/api/v2/task/abc/comment");
    expect(requests[1]!.json).toEqual({ comment_text: "hello", notify_all: false });
    expect(comment).toMatchObject({ id: "77" });
  });

  it("deletes a task with an empty answer", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204, text: "" }));
    const result = await run(tools({ fetch }), "clickup_delete_task", { taskId: "abc" });
    expect(requests[0]).toMatchObject({ method: "DELETE" });
    expect(requests[0]!.url.pathname).toBe("/api/v2/task/abc");
    expect(result).toEqual({ deleted: true, id: "abc" });
  });
});

describe("failures", () => {
  it("errors carry status and code only, never the message, body or token", async () => {
    const secretBody = `{"err":"secret-message-text ${TOKEN}","ECODE":"OAUTH_025"}`;
    const statuses: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [409, "conflict"], [400, "http_error"], [500, "http_error"]];
    for (const [status, code] of statuses) {
      const { fetch } = fakeFetch(() => ({ status, text: secretBody }));
      const error = await failure(run(tools({ fetch }), "clickup_get_task", { taskId: "abc123" }));
      expect(error).toMatchObject({ code, status, clickupCode: "OAUTH_025" });
      const text = `${error.message} ${JSON.stringify(error)} ${String(error.stack)}`;
      for (const secret of ["secret-message-text", TOKEN, "/task/abc123"]) expect(text).not.toContain(secret);
    }
    const spoofed = fakeFetch(() => ({ status: 400, text: `{"err":"x","ECODE":"secret ${TOKEN}"}` }));
    const plain = await failure(run(tools({ fetch: spoofed.fetch }), "clickup_get_task", { taskId: "abc123" }));
    expect(plain.clickupCode).toBeUndefined();
    expect(plain.message).not.toContain("secret");
    const { fetch: html } = fakeFetch(() => ({ status: 502, text: "<html>bad gateway secret</html>" }));
    const bad = await failure(run(tools({ fetch: html }), "clickup_get_task", { taskId: "abc123" }));
    expect(bad).toMatchObject({ code: "http_error", status: 502 });
    expect(bad.message).not.toContain("secret");
    const { fetch: notJson } = fakeFetch(() => ({ text: "not json secret" }));
    const invalid = await failure(run(tools({ fetch: notJson }), "clickup_get_task", { taskId: "abc123" }));
    expect(invalid.code).toBe("invalid_response");
    expect(invalid.message).not.toContain("secret");
    const throwing: ClickUpFetch = async () => { throw new Error(`socket secret ${TOKEN}`); };
    const network = await failure(run(tools({ fetch: throwing }), "clickup_get_task", { taskId: "abc123" }));
    expect(network.message).not.toContain("secret");
    expect(network.message).not.toContain(TOKEN);
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { fetch, requests } = fakeFetch((_request, index) => index === 0 ? { status: 429, retryAfter: "999", text: "{}" } : { json: { teams: [{ id: "1", name: "w" }] } });
    const pending = run(tools({ fetch }), "clickup_list_workspaces");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending as { data: unknown[] };
    expect(requests).toHaveLength(2);
    expect(result.data).toHaveLength(1);

    const twice = fakeFetch(() => ({ status: 429, retryAfter: "0", text: "{}" }));
    const limited = failure(run(tools({ fetch: twice.fetch }), "clickup_list_workspaces"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await limited).toMatchObject({ code: "rate_limited", status: 429 });
    expect(twice.requests).toHaveLength(2);

    const writeLimited = fakeFetch(() => ({ status: 429, retryAfter: "0", text: "{}" }));
    const writeError = failure(run(tools({ fetch: writeLimited.fetch }), "clickup_add_comment", { taskId: "abc", commentText: "hi" }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await writeError).toMatchObject({ code: "rate_limited" });
    expect(writeLimited.requests).toHaveLength(1);

    const down = fakeFetch(() => ({ status: 503, text: "{}" }));
    const map = tools({ fetch: down.fetch });
    for (const [name, input] of [["clickup_create_task", { listId: "1", name: "x" }], ["clickup_update_task", { taskId: "a1", name: "y" }],
      ["clickup_add_comment", { taskId: "a1", commentText: "x" }], ["clickup_delete_task", { taskId: "a1" }]] as const) {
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
    const map = new Map(clickup.createClickUpTools({ getToken: async () => `fixture-clickup-rotating-${++calls}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "clickup_list_workspaces");
    await run(map, "clickup_list_workspaces");
    expect(calls).toBe(2);
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["fixture-clickup-rotating-1", "fixture-clickup-rotating-2"]);

    const broken = new Map(clickup.createClickUpTools({ getToken: async () => { throw new Error("vault says secret-reason"); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await failure(run(broken, "clickup_list_workspaces"));
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("secret-reason");
    expect(requests).toHaveLength(2);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    let tokenCalls = 0;
    const map = new Map(clickup.createClickUpTools({ getToken: () => { tokenCalls += 1; return TOKEN; }, fetch }).map((tool) => [tool.name, tool]));
    const controller = new AbortController();
    controller.abort();
    const context = { signal: controller.signal } as ToolExecutionContext;
    expect((await failure(run(map, "clickup_list_workspaces", {}, context))).code).toBe("aborted");
    expect((await failure(run(map, "clickup_add_comment", { taskId: "abc", commentText: "hi" }, context))).code).toBe("aborted");
    expect(requests).toHaveLength(0);
    expect(tokenCalls).toBe(0);
  });
});

describe("approval", () => {
  function createModel(id: string, name: string, args: JsonObject) {
    return scriptedModel({ id, turns: [{ toolCalls: [{ id: "call-1", name, arguments: args }] }, "Done."] });
  }

  it("refuses a write when no approveTool handler is configured, and ClickUp is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: "abc", name: "Follow up" } }));
    for (const [name, args] of [["clickup_create_task", { listId: "2002", name: "Follow up" }], ["clickup_delete_task", { taskId: "abc" }]] as const) {
      const model = createModel(`clickup-refused-${name}`, name, args);
      const output = await runAgent({ name: "Planner", model: model.id, tools: clickup.createClickUpTools({ token: TOKEN, fetch }) }, "Do it.", {
        providers: [model], autoTracing: false
      });
      expect(output.toolResults[0]).toMatchObject({ name, ok: false });
      expect(JSON.stringify(output)).not.toContain(TOKEN);
    }
    expect(requests).toHaveLength(0);
  });

  it("calls ClickUp only once approved, with the write's risk", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: "abc", name: "Follow up" } }));
    const model = createModel("clickup-approved-model", "clickup_create_task", { listId: "2002", name: "Follow up" });
    const approve = vi.fn(() => ({ approved: true }));
    const output = await runAgent({ name: "Planner", model: model.id, tools: clickup.createClickUpTools({ token: TOKEN, fetch }) }, "Add a follow-up task.", {
      providers: [model], autoTracing: false, approveTool: approve
    });
    expect(approve.mock.calls[0]![0]).toMatchObject({ toolName: "clickup_create_task", risk: "high" });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { id: "abc", name: "Follow up" } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });
});
