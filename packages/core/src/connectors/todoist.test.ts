import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as TodoistModule from "./todoist.js";
import type { TodoistFetch, TodoistToolName, TodoistToolsOptions } from "./todoist.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let todoist: typeof TodoistModule;
beforeEach(async () => {
  todoist ??= await import("./todoist.js");
});

const TOKEN = "fixture-todoist-token";
const BASE = "https://api.todoist.com/api/v1";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly init: Record<string, unknown>;
}

function fakeFetch(reply: (request: Recorded) => { status?: number; json?: unknown; text?: string } = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: TodoistFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      init: { ...init }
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

function tools(options: Partial<TodoistToolsOptions> & { fetch: TodoistFetch }): Map<string, ToolDefinition> {
  return new Map(todoist.createTodoistTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: TodoistToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: TodoistToolName[] = ["todoist_list_projects", "todoist_list_tasks", "todoist_get_task", "todoist_list_comments"];
const WRITE_TOOLS: TodoistToolName[] = ["todoist_add_task", "todoist_update_task", "todoist_complete_task", "todoist_add_comment"];
const DELETE_TOOLS: TodoistToolName[] = ["todoist_delete_task"];

const TASK = {
  id: "1001", content: "Pay rent", description: "Before the 5th", project_id: "2001", priority: 3, labels: ["home", "money"],
  due: { date: "2026-11-20", string: "today", is_recurring: false, timezone: null }, checked: false,
  user_id: "u9", added_by_uid: "u9", child_order: 4, day_order: -1, collapsed: false, sync_id: null
};

describe("createTodoistTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    const { fetch } = fakeFetch();
    expect(() => todoist.createTodoistTools({ fetch } as TodoistToolsOptions)).toThrow(TypeError);
    expect(() => todoist.createTodoistTools({ token: TOKEN, getToken: () => TOKEN, fetch })).toThrow(TypeError);
    expect(() => todoist.createTodoistTools({ token: "", fetch })).toThrow(TypeError);
    expect(() => todoist.createTodoistTools({ token: "has space", fetch })).toThrow(TypeError);
    expect(() => todoist.createTodoistTools({ token: 7 as unknown as string, fetch })).toThrow(TypeError);
    expect(() => todoist.createTodoistTools({ getToken: "no" as unknown as () => string, fetch })).toThrow(TypeError);
    expect(() => todoist.createTodoistTools(null as unknown as TodoistToolsOptions)).toThrow(TypeError);
    for (const bad of [{ token: "bad token value" }, { token: TOKEN, getToken: () => TOKEN }]) {
      try {
        todoist.createTodoistTools({ ...bad, fetch } as TodoistToolsOptions);
      } catch (error) {
        expect(String(error)).not.toContain("bad token value");
        expect(String(error)).not.toContain(TOKEN);
      }
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const { fetch } = fakeFetch();
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const bad of ["false", "true", 0, 1, null, {}]) {
        expect(() => todoist.createTodoistTools({ token: TOKEN, fetch, [key]: bad } as unknown as TodoistToolsOptions)).toThrow(TypeError);
      }
      expect(() => todoist.createTodoistTools({ token: TOKEN, fetch, [key]: false })).not.toThrow();
      expect(() => todoist.createTodoistTools({ token: TOKEN, fetch, [key]: true })).not.toThrow();
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, "100", null]) {
      expect(() => todoist.createTodoistTools({ token: TOKEN, fetch, timeoutMs: bad } as unknown as TodoistToolsOptions)).toThrow(TypeError);
    }
    expect(() => todoist.createTodoistTools({ token: TOKEN, fetch, timeoutMs: 1 })).not.toThrow();
    expect(() => todoist.createTodoistTools({ token: TOKEN, fetch, timeoutMs: 2_147_483_647 })).not.toThrow();
    for (const bad of [0, 1.5, todoist.TODOIST_MAX_RESULTS + 1, "5", null]) {
      expect(() => todoist.createTodoistTools({ token: TOKEN, fetch, maxResults: bad } as unknown as TodoistToolsOptions)).toThrow(TypeError);
    }
    for (const bad of [0, 1.5, "5", null]) {
      expect(() => todoist.createTodoistTools({ token: TOKEN, fetch, maxPages: bad } as unknown as TodoistToolsOptions)).toThrow(TypeError);
    }
    expect(todoist.TODOIST_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(map.get(name)!.annotations?.destructive).not.toBe(true);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(["high", "critical"]).toContain(annotations.risk);
      expect(annotations.approval?.mode).not.toBe("never");
      expect(annotations.readOnly).not.toBe(true);
    }
    expect(map.get("todoist_delete_task")!.annotations?.risk).toBe("critical");
    for (const tool of map.values()) {
      expect(tool.annotations?.auth?.[0]).toMatchObject({ type: "http", scheme: "bearer" });
      expect(tool.annotations?.dataClasses?.length).toBeGreaterThan(0);
    }
  });

  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { results: [] } }));
    const map = tools({ fetch });
    await run(map, "todoist_list_projects");
    await run(map, "todoist_list_tasks", { projectId: "2001" });
    await run(map, "todoist_list_tasks", { filter: "today | overdue" });
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request.url.origin).toBe("https://api.todoist.com");
      expect(request.url.href.startsWith(`${BASE}/`)).toBe(true);
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.url.href).not.toContain(TOKEN);
      expect(JSON.stringify(request.body ?? null)).not.toContain(TOKEN);
      expect(request.init.redirect).toBe("manual");
    }
    expect(requests[0]!.url.pathname).toBe("/api/v1/projects");
    expect(requests[1]!.url.pathname).toBe("/api/v1/tasks");
    expect(requests[1]!.url.searchParams.get("project_id")).toBe("2001");
    expect(requests[2]!.url.pathname).toBe("/api/v1/tasks/filter");
    expect(requests[2]!.url.searchParams.get("query")).toBe("today | overdue");
    expect(todoist.TODOIST_API_BASE_URL).toBe(BASE);
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const pageOf = (start: number, count: number, next: string | null) => ({
      results: Array.from({ length: count }, (_, i) => ({ id: String(start + i), content: `Task ${start + i}`, project_id: "2001" })),
      next_cursor: next
    });
    let pages = fakeFetch((request) => {
      const cursor = request.url.searchParams.get("cursor");
      if (cursor === null) return { json: pageOf(1, 3, "cur-2") };
      if (cursor === "cur-2") return { json: pageOf(4, 3, "cur-3") };
      return { json: pageOf(7, 3, null) };
    });
    let result = await run(tools({ fetch: pages.fetch }), "todoist_list_tasks") as { results: JsonObject[]; truncated: boolean };
    expect(pages.requests.map((r) => r.url.searchParams.get("cursor"))).toEqual([null, "cur-2", "cur-3"]);
    expect(result.results.map((r) => r.id)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
    expect(result.truncated).toBe(false);

    pages = fakeFetch((request) => {
      const cursor = request.url.searchParams.get("cursor");
      return { json: pageOf(cursor === null ? 1 : 4, 3, "cur-next") };
    });
    result = await run(tools({ fetch: pages.fetch, maxPages: 2 }), "todoist_list_tasks") as typeof result;
    expect(pages.requests).toHaveLength(2);
    expect(result.results).toHaveLength(6);
    expect(result.truncated).toBe(true);

    pages = fakeFetch(() => ({ json: pageOf(1, 3, "cur-next") }));
    result = await run(tools({ fetch: pages.fetch, maxResults: 2 }), "todoist_list_tasks") as typeof result;
    expect(result.results).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect(pages.requests).toHaveLength(1);
  });

  it("refuses a next page link on another origin", async () => {
    let calls = 0;
    const { fetch, requests } = fakeFetch(() => {
      calls += 1;
      return { json: { results: [{ id: "1", content: "a" }], next_cursor: "https://evil.example/api/v1/tasks?cursor=x" } };
    });
    await expect(run(tools({ fetch }), "todoist_list_tasks")).rejects.toMatchObject({ code: "invalid_response" });
    expect(calls).toBe(1);
    expect(requests).toHaveLength(1);
    const other = fakeFetch(() => ({ json: { results: [], next_cursor: "//evil.example/x" } }));
    await expect(run(tools({ fetch: other.fetch }), "todoist_list_tasks")).rejects.toMatchObject({ code: "invalid_response" });
    expect(other.requests).toHaveLength(1);
  });

  it("read tools project compact JSON", async () => {
    const { fetch } = fakeFetch((request) => {
      if (request.url.pathname === "/api/v1/projects") return { json: { results: [{ id: "2001", name: "Home", color: "berry_red", is_favorite: true, child_order: 1, inbox_project: false, can_assign_tasks: true, secret_field: "x" }], next_cursor: null } };
      if (request.url.pathname === "/api/v1/comments") return { json: { results: [{ id: "3001", item_id: "1001", content: "Remember the deposit", posted_at: "2026-11-19T10:00:00Z", posted_uid: "u9", file_attachment: { file_url: "https://files.example/secret" }, reactions: null }], next_cursor: null } };
      return { json: TASK };
    });
    const map = tools({ fetch });
    const projects = await run(map, "todoist_list_projects") as { results: JsonObject[] };
    expect(projects.results[0]).toEqual({ id: "2001", name: "Home", color: "berry_red", isFavorite: true });
    const task = await run(map, "todoist_get_task", { taskId: "1001" }) as JsonObject;
    expect(task).toEqual({
      id: "1001", content: "Pay rent", description: "Before the 5th", projectId: "2001", priority: 3, labels: ["home", "money"],
      due: { date: "2026-11-20", string: "today" }, checked: false, url: "https://app.todoist.com/app/task/1001"
    });
    const comments = await run(map, "todoist_list_comments", { taskId: "1001" }) as { results: JsonObject[] };
    expect(comments.results[0]).toEqual({ id: "3001", taskId: "1001", content: "Remember the deposit", postedAt: "2026-11-19T10:00:00Z" });
    const long = fakeFetch(() => ({ json: { ...TASK, description: "d".repeat(50_000) } }));
    const capped = await run(tools({ fetch: long.fetch }), "todoist_get_task", { taskId: "1001" }) as { description: string };
    expect(capped.description.length).toBeLessThan(5_000);
    const many = fakeFetch(() => ({ json: { results: Array.from({ length: 100 }, (_, i) => ({ id: String(i), content: "c".repeat(400), description: "d".repeat(4_000) })), next_cursor: null } }));
    const big = await run(tools({ fetch: many.fetch, maxResults: 100 }), "todoist_list_tasks") as { results: JsonObject[]; truncated: boolean };
    expect(JSON.stringify(big).length).toBeLessThanOrEqual(todoist.TODOIST_MAX_RESULT_BYTES);
    expect(big.truncated).toBe(true);
  });

  it("comment results read taskId from the API v1 item_id field", async () => {
    const comment = { id: "3002", item_id: "1001", content: "Paid", posted_at: "2026-11-19T11:00:00Z", posted_uid: "u9", file_attachment: null, reactions: null };
    const { fetch } = fakeFetch((request) => request.method === "POST" ? { json: comment } : { json: { results: [comment], next_cursor: null } });
    const map = tools({ fetch });
    const listed = await run(map, "todoist_list_comments", { taskId: "1001" }) as { results: JsonObject[] };
    expect(listed.results[0]).toEqual({ id: "3002", taskId: "1001", content: "Paid", postedAt: "2026-11-19T11:00:00Z" });
    const added = await run(map, "todoist_add_comment", { taskId: "1001", content: "Paid" }) as JsonObject;
    expect(added.taskId).toBe("1001");
  });

  it("task results carry a link built from the task id, and none for an id that is not path-safe", async () => {
    const { fetch } = fakeFetch((request) => request.url.pathname === "/api/v1/tasks/1001" ? { json: TASK } : { json: { results: [{ ...TASK, id: "../x" }], next_cursor: null } });
    const map = tools({ fetch });
    const task = await run(map, "todoist_get_task", { taskId: "1001" }) as JsonObject;
    expect(task.url).toBe("https://app.todoist.com/app/task/1001");
    const listed = await run(map, "todoist_list_tasks") as { results: JsonObject[] };
    expect(listed.results[0]!.url).toBeUndefined();
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => request.url.pathname.endsWith("/close") ? { status: 204, text: "" } : { json: { ...TASK, id: "1002" } });
    const map = tools({ fetch });
    const added = await run(map, "todoist_add_task", { content: "Call mum", description: "Sunday", projectId: "2001", dueString: "tomorrow", priority: 4, labels: ["family"] }) as JsonObject;
    expect(added.id).toBe("1002");
    await run(map, "todoist_update_task", { taskId: "1001", fields: { content: "Pay rent now", priority: 2, dueString: "today", labels: [] } });
    const completed = await run(map, "todoist_complete_task", { taskId: "1001" }) as JsonObject;
    expect(completed).toMatchObject({ taskId: "1001", completed: true });
    await run(map, "todoist_add_comment", { taskId: "1001", content: "Paid" });
    await run(map, "todoist_delete_task", { taskId: "1001" });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
      "POST /api/v1/tasks", "POST /api/v1/tasks/1001", "POST /api/v1/tasks/1001/close", "POST /api/v1/comments", "DELETE /api/v1/tasks/1001"
    ]);
    expect(requests[0]!.body).toEqual({ content: "Call mum", description: "Sunday", project_id: "2001", due_string: "tomorrow", priority: 4, labels: ["family"] });
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(requests[1]!.body).toEqual({ content: "Pay rent now", priority: 2, due_string: "today", labels: [] });
    expect(requests[2]!.body).toBeUndefined();
    expect(requests[3]!.body).toEqual({ task_id: "1001", content: "Paid" });
    expect(requests[4]!.body).toBeUndefined();
  });

  it("refuses an id or name that could change the request path, without calling Todoist", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const bad = ["../projects", "1001/close", "1001?x=1", "1001#a", "a b", "", "%2e%2e", "1001\n", "x".repeat(65), "..", "é", "1001%2F"];
    for (const id of bad) {
      for (const name of ["todoist_get_task", "todoist_complete_task", "todoist_delete_task", "todoist_list_comments"] as const) {
        await expect(run(map, name, { taskId: id })).rejects.toMatchObject({ code: "invalid_input" });
      }
      await expect(run(map, "todoist_update_task", { taskId: id, fields: { content: "x" } })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "todoist_add_comment", { taskId: id, content: "x" })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "todoist_list_tasks", { projectId: id })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "todoist_add_task", { content: "x", projectId: id })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "todoist_get_task", { taskId: 1001 as unknown as string })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "todoist_list_tasks", { filter: "x".repeat(1_025) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "todoist_add_task", { content: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "todoist_add_task", { content: "x".repeat(501) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "todoist_add_task", { content: "x", priority: 5 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "todoist_add_task", { content: "x", labels: "home" as unknown as string[] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "todoist_update_task", { taskId: "1001", fields: {} })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "todoist_update_task", { taskId: "1001", fields: { project_id: "9" } })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "todoist_add_comment", { taskId: "1001", content: "" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const reply = (status: number) => ({ status, json: { error: `Secret detail ${TOKEN} about query today`, error_code: 32, error_extra: { note: "private" }, http_code: status } });
    const cases: Array<[number, string]> = [[400, "http_error"], [401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => reply(status));
      const error = await run(tools({ fetch }), "todoist_list_tasks", { filter: "secret filter text" }).catch((e: unknown) => e) as InstanceType<typeof todoist.TodoistToolError>;
      expect(error).toBeInstanceOf(todoist.TodoistToolError);
      expect(error.code).toBe(code);
      expect(error.status).toBe(status);
      expect(error.todoistCode).toBe("32");
      expect(error.message).toContain(String(status));
      for (const leak of [TOKEN, "Secret detail", "secret filter", "private"]) expect(error.message).not.toContain(leak);
    }
    const garbled = fakeFetch(() => ({ text: "not json" }));
    await expect(run(tools({ fetch: garbled.fetch }), "todoist_list_projects")).rejects.toMatchObject({ code: "invalid_response" });
    const array = fakeFetch(() => ({ json: [1, 2] }));
    await expect(run(tools({ fetch: array.fetch }), "todoist_list_projects")).rejects.toMatchObject({ code: "invalid_response" });
    const rejecting = tools({ fetch: (async () => { throw new Error(`boom ${TOKEN}`); }) as TodoistFetch });
    const failure = await run(rejecting, "todoist_list_projects").catch((e: unknown) => e) as Error;
    expect(failure.message).not.toContain(TOKEN);
    expect(failure.message).not.toContain("boom");
    const slow = tools({ fetch: (() => new Promise(() => {})) as TodoistFetch, timeoutMs: 20 });
    await expect(run(slow, "todoist_list_projects")).rejects.toMatchObject({ code: "timeout" });
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { results: [] } }));
    let n = 0;
    const map = new Map(todoist.createTodoistTools({ getToken: () => `fixture-token-${++n}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "todoist_list_projects");
    await run(map, "todoist_list_projects");
    expect(n).toBe(2);
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);
    const failing = new Map(todoist.createTodoistTools({ getToken: async () => { throw new Error(`vault says ${TOKEN}`); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "todoist_list_projects").catch((e: unknown) => e) as Error & { code: string };
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("vault");
    expect(error.message).not.toContain(TOKEN);
    const badValue = new Map(todoist.createTodoistTools({ getToken: () => "has a space", fetch }).map((tool) => [tool.name, tool]));
    await expect(run(badValue, "todoist_list_projects")).rejects.toMatchObject({ code: "credential_unavailable" });
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { results: [] } }));
    expect(() => todoist.createTodoistTools(Object.create({ token: TOKEN, fetch }) as TodoistToolsOptions)).toThrow(TypeError);
    const inheritedFlags = todoist.createTodoistTools(Object.assign(Object.create({ readOnly: true, allowDelete: false, timeoutMs: -5, maxResults: 0 }), { token: TOKEN, fetch }) as TodoistToolsOptions);
    expect(inheritedFlags.map((t) => t.name).sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    const map = tools({ fetch });
    await expect(run(map, "todoist_get_task", Object.create({ taskId: "1001" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "todoist_add_task", Object.create({ content: "inherited" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "todoist_update_task", Object.assign(Object.create({ fields: { content: "x" } }), { taskId: "1001" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await run(map, "todoist_list_tasks", Object.create({ projectId: "2001", filter: "today" }) as JsonObject);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.pathname).toBe("/api/v1/tasks");
    expect(requests[0]!.url.searchParams.has("project_id")).toBe(false);
    // An accessor is never invoked.
    let invoked = false;
    const accessor = {} as JsonObject;
    Object.defineProperty(accessor, "taskId", { enumerable: true, get() { invoked = true; return "1001"; } });
    await expect(run(map, "todoist_get_task", accessor)).rejects.toMatchObject({ code: "invalid_input" });
    expect(invoked).toBe(false);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "todoist_list_projects", {}, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const hanging: TodoistFetch = (_url, init) => new Promise((_resolve, reject) => {
      seen = init.signal;
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: hanging }), "todoist_list_projects", {}, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
    expect(seen?.aborted).toBe(true);
  });
});

describe("in a run", () => {
  function completeModel() {
    return scriptedModel({ id: "todoist-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "todoist_complete_task", arguments: { taskId: "1001" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Todoist is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204, text: "" }));
    const model = completeModel();
    const output = await runAgent({ name: "Planner", model: model.id, tools: todoist.createTodoistTools({ token: TOKEN, fetch }) }, "Complete task 1001.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "todoist_complete_task", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool and calls Todoist only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204, text: "" }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = completeModel();
    const denied = await runAgent({ name: "Planner", model: model.id, tools: todoist.createTodoistTools({ token: TOKEN, fetch }) }, "Complete task 1001.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "todoist_complete_task", risk: "high" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = completeModel();
    const approved = await runAgent({ name: "Planner", model: model.id, tools: todoist.createTodoistTools({ token: TOKEN, fetch }) }, "Complete task 1001.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(["POST /api/v1/tasks/1001/close"]);
  });
});
