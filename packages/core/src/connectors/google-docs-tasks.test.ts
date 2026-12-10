import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as DocsTasksModule from "./google-docs-tasks.js";
import type { GoogleDocsTasksFetch, GoogleDocsTasksOptions, GoogleDocsToolName, GoogleTasksToolName } from "./google-docs-tasks.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let mod: typeof DocsTasksModule;
beforeEach(async () => {
  mod ??= await import("./google-docs-tasks.js");
});
afterEach(() => { vi.useRealTimers(); });

const TOKEN = "fixture-google-docs-tasks-token";
const DOC = "doc1234567-fixture_ID";
const LIST = "list-fixture_1";
const TASK = "task-fixture_1";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal;
}

type Reply = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: GoogleDocsTasksFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? (answer.json === undefined ? "{}" : JSON.stringify(answer.json));
    const headers = answer.headers ?? {};
    return { status, ok: status >= 200 && status < 300, text: async () => text, headers: { get: (name: string) => headers[name.toLowerCase()] ?? null } };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;
type Options = Partial<GoogleDocsTasksOptions> & { fetch: GoogleDocsTasksFetch };

function docs(options: Options): Map<string, ToolDefinition> {
  return new Map(mod.createGoogleDocsTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}
function tasks(options: Options): Map<string, ToolDefinition> {
  return new Map(mod.createGoogleTasksTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}
function run(map: Map<string, ToolDefinition>, name: GoogleDocsToolName | GoogleTasksToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}
async function failure(work: Promise<unknown> | (() => unknown)) {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    return error as InstanceType<typeof DocsTasksModule.GoogleDocsTasksError>;
  }
  throw new Error("expected a failure");
}

const DOC_READ: GoogleDocsToolName[] = ["gdocs_get_document"];
const DOC_WRITE: GoogleDocsToolName[] = ["gdocs_create_document", "gdocs_append_text", "gdocs_replace_text"];
const TASK_READ: GoogleTasksToolName[] = ["gtasks_list_tasklists", "gtasks_list_tasks"];
const TASK_WRITE: GoogleTasksToolName[] = ["gtasks_create_task", "gtasks_update_task"];

const para = (text: string, start: number) => ({ startIndex: start, endIndex: start + text.length, paragraph: { elements: [{ textRun: { content: text } }] } });
const DOCUMENT = {
  documentId: DOC, title: "Plan", revisionId: "rev-1",
  body: { content: [
    { endIndex: 1, sectionBreak: {} },
    para("Hello\n", 1),
    { startIndex: 7, endIndex: 30, table: { tableRows: [
      { tableCells: [{ content: [para("a\n", 8)] }, { content: [para("b\n", 10)] }] },
      { tableCells: [{ content: [para("c\n", 12)] }, { content: [para("d\n", 14)] }] }
    ] } },
    para("World\n", 30)
  ] }
};

describe("createGoogleDocsTools and createGoogleTasksTools", () => {
  it("returns the read tools and the write tools, delete unless allowDelete is false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    const d = (options: Partial<GoogleDocsTasksOptions> = {}) => mod.createGoogleDocsTools({ token: TOKEN, fetch, ...options }).map((tool) => tool.name);
    const t = (options: Partial<GoogleDocsTasksOptions> = {}) => mod.createGoogleTasksTools({ token: TOKEN, fetch, ...options }).map((tool) => tool.name);
    expect(d()).toEqual([...DOC_READ, ...DOC_WRITE]);
    expect(d({ allowDelete: true })).toEqual([...DOC_READ, ...DOC_WRITE]);
    expect(d({ readOnly: true })).toEqual(DOC_READ);
    expect(t()).toEqual([...TASK_READ, ...TASK_WRITE, "gtasks_delete_task"]);
    expect(t({ allowDelete: true })).toEqual([...TASK_READ, ...TASK_WRITE, "gtasks_delete_task"]);
    expect(t({ readOnly: true, allowDelete: true })).toEqual(TASK_READ);
  });

  it("returns gtasks_delete_task by default, behind approval, and leaves it out only with allowDelete false", () => {
    const { fetch } = fakeFetch();
    const names = (options: Partial<GoogleDocsTasksOptions> = {}) => mod.createGoogleTasksTools({ token: TOKEN, fetch, ...options }).map((tool) => tool.name);
    expect(names()).toContain("gtasks_delete_task");
    expect(names({ allowDelete: false })).toEqual([...TASK_READ, ...TASK_WRITE]);
    const remove = mod.createGoogleTasksTools({ token: TOKEN, fetch }).find((tool) => tool.name === "gtasks_delete_task");
    expect(remove?.annotations).toMatchObject({ destructive: true, risk: "critical" });
    expect(remove?.annotations?.approval?.mode).not.toBe("never");
  });

  it("refuses a readOnly or allowDelete that is not true or false with a TypeError naming the option, not the value", () => {
    const { fetch } = fakeFetch();
    const factories = [["createGoogleDocsTools", mod.createGoogleDocsTools], ["createGoogleTasksTools", mod.createGoogleTasksTools]] as const;
    for (const [who, create] of factories) {
      for (const key of ["readOnly", "allowDelete"] as const) {
        for (const bad of ["true", "false", 1, 0, null, "fixture-flag-value"]) {
          const options = { token: TOKEN, fetch, [key]: bad } as unknown as GoogleDocsTasksOptions;
          let thrown: unknown;
          try {
            create(options);
          } catch (error) {
            thrown = error;
          }
          expect(thrown).toBeInstanceOf(TypeError);
          expect((thrown as TypeError).message).toBe(`${who}: ${key} must be true or false.`);
        }
        expect(() => create({ token: TOKEN, fetch, [key]: true } as unknown as GoogleDocsTasksOptions)).not.toThrow();
        expect(() => create({ token: TOKEN, fetch, [key]: false } as unknown as GoogleDocsTasksOptions)).not.toThrow();
      }
    }
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", async () => {
    const { fetch } = fakeFetch();
    for (const create of [mod.createGoogleDocsTools, mod.createGoogleTasksTools]) {
      expect(() => create({ fetch })).toThrow(TypeError);
      expect(() => create({ token: TOKEN, getToken: () => TOKEN, fetch })).toThrow(TypeError);
      const bad = "bad token with spaces";
      const error = await failure(() => create({ token: bad, fetch }));
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).not.toContain(bad);
      for (const baseUrl of ["http://evil.example.com", "https://docs.googleapis.com/v1", "https://user:pw@docs.googleapis.com", "https://docs.googleapis.com?q=1", "ftp://127.0.0.1"]) {
        const thrown = await failure(() => create({ token: TOKEN, fetch, baseUrl }));
        expect(thrown).toBeInstanceOf(TypeError);
        expect(thrown.message).not.toContain("pw");
      }
      expect(() => create({ token: TOKEN, fetch, baseUrl: "http://127.0.0.1:8080" })).not.toThrow();
      expect(() => create({ token: TOKEN, fetch, maxResults: 0 })).toThrow(TypeError);
      expect(() => create({ token: TOKEN, fetch, maxResults: mod.GOOGLE_DOCS_TASKS_MAX_RESULTS + 1 })).toThrow(TypeError);
      expect(() => create({ token: TOKEN, fetch, timeoutMs: 0 })).toThrow(TypeError);
      expect(() => create({ token: TOKEN, fetch, maxDocumentChars: 0 })).toThrow(TypeError);
    }
  });

  it("sends the token only in the documented header to the Google Docs and Google Tasks API", async () => {
    const { fetch, requests } = fakeFetch((request) => request.url.host === "docs.googleapis.com" ? { json: DOCUMENT } : { json: { items: [] } });
    await run(docs({ fetch }), "gdocs_get_document", { documentId: DOC });
    await run(tasks({ fetch }), "gtasks_list_tasklists");
    expect(requests.map((r) => `${r.url.origin}${r.url.pathname}`)).toEqual([
      `https://docs.googleapis.com/v1/documents/${DOC}`, "https://tasks.googleapis.com/tasks/v1/users/@me/lists"
    ]);
    for (const request of requests) {
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.url.href).not.toContain(TOKEN);
      expect(JSON.stringify({ ...request.headers, Authorization: "" })).not.toContain(TOKEN);
    }
    expect(mod.GOOGLE_DOCS_TASKS_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("get_document flattens paragraphs and tables in order and marks truncation", async () => {
    const { fetch } = fakeFetch(() => ({ json: DOCUMENT }));
    const result = await run(docs({ fetch }), "gdocs_get_document", { documentId: DOC });
    expect(result).toEqual({ documentId: DOC, title: "Plan", revisionId: "rev-1", text: "Hello\na\tb\nc\td\nWorld\n", truncated: false });
    const cut = await run(docs({ fetch, maxDocumentChars: 8 }), "gdocs_get_document", { documentId: DOC });
    expect(cut).toMatchObject({ truncated: true });
    expect((cut as { text: string }).text.length).toBeLessThanOrEqual(8);
    expect("Hello\na\tb\nc\td\nWorld\n".startsWith((cut as { text: string }).text)).toBe(true);
    // A hostile document: deeply nested tables and a huge element list are walked within bounds.
    let nested: JsonObject = { content: [para("deep\n", 1)] };
    for (let i = 0; i < 40; i++) nested = { content: [{ table: { tableRows: [{ tableCells: [nested] }] } }] };
    const deep = fakeFetch(() => ({ json: { documentId: DOC, title: "t", revisionId: "r", body: nested } }));
    const walked = await run(docs({ fetch: deep.fetch }), "gdocs_get_document", { documentId: DOC });
    expect(walked).toMatchObject({ truncated: true });
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const all = [...mod.createGoogleDocsTools({ token: TOKEN, fetch }), ...mod.createGoogleTasksTools({ token: TOKEN, fetch, allowDelete: true })];
    const reads: string[] = [...DOC_READ, ...TASK_READ];
    for (const tool of all) {
      if (reads.includes(tool.name)) {
        expect(tool.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      } else {
        expect(tool.annotations).toMatchObject({ destructive: true, openWorld: true });
        expect(["high", "critical"]).toContain(tool.annotations?.risk);
        expect(tool.annotations?.readOnly).not.toBe(true);
        expect(tool.annotations?.approval?.mode).not.toBe("never");
      }
      expect(tool.annotations?.auth?.[0]).toMatchObject({ type: "http", scheme: "bearer" });
    }
    expect(all.find((tool) => tool.name === "gtasks_delete_task")!.annotations?.risk).toBe("critical");
  });

  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    const page = (index: number) => ({ json: { items: [{ id: `t${index * 2}`, title: "a" }, { id: `t${index * 2 + 1}`, title: "b" }], nextPageToken: `tok${index}` } });
    const pages = fakeFetch((_request, index) => page(index));
    const capped = await run(tasks({ fetch: pages.fetch, maxPages: 2 }), "gtasks_list_tasks", { tasklistId: LIST });
    expect(pages.requests).toHaveLength(2);
    expect(pages.requests[1]!.url.searchParams.get("pageToken")).toBe("tok0");
    expect(capped).toMatchObject({ truncated: true, nextPageToken: "tok1" });
    expect((capped as { tasks: unknown[] }).tasks).toHaveLength(4);

    const limited = fakeFetch((_request, index) => page(index));
    const result = await run(tasks({ fetch: limited.fetch, maxResults: 3 }), "gtasks_list_tasks", { tasklistId: LIST });
    expect((result as { tasks: unknown[] }).tasks).toHaveLength(3);
    expect(result).toMatchObject({ truncated: true });

    const done = fakeFetch((_request, index) => index === 0
      ? { json: { items: [{ id: "a", title: "x" }], nextPageToken: "t0" } }
      : { json: { items: [{ id: "b", title: "y" }] } });
    expect(await run(tasks({ fetch: done.fetch }), "gtasks_list_tasklists")).toMatchObject({ truncated: false });
    expect(done.requests).toHaveLength(2);

    const hostile = fakeFetch(() => ({ json: { items: [], nextPageToken: "https://evil.example.com/x?y=1" } }));
    expect((await failure(run(tasks({ fetch: hostile.fetch }), "gtasks_list_tasks", { tasklistId: LIST }))).code).toBe("invalid_response");
    expect(hostile.requests).toHaveLength(1);
  });

  it("a list cut by the character cap returns a cursor that resumes at the first task not returned, skipping none", async () => {
    // 40 tasks with 8,000-character notes; the fake honours maxResults (at most 10 a page) and an offset cursor.
    const all = Array.from({ length: 40 }, (_unused, index) => ({ id: `t${String(index).padStart(2, "0")}`, title: "x", notes: "n".repeat(8000) }));
    const paged = fakeFetch((request) => {
      const offset = Number((request.url.searchParams.get("pageToken") ?? "o0").slice(1));
      const size = Math.min(Number(request.url.searchParams.get("maxResults")), 10);
      const end = Math.min(offset + size, all.length);
      return { json: { items: all.slice(offset, end), ...(end < all.length ? { nextPageToken: `o${end}` } : {}) } };
    });
    const map = tasks({ fetch: paged.fetch });
    const first = await run(map, "gtasks_list_tasks", { tasklistId: LIST }) as unknown as { tasks: Array<{ id: string }>; truncated: boolean; nextPageToken?: string };
    expect(first.truncated).toBe(true);
    expect(first.tasks.length).toBeGreaterThan(0);
    expect(first.tasks.length).toBeLessThan(all.length);
    expect(first.nextPageToken).toBe(`o${first.tasks.length}`);
    const ids = first.tasks.map((task) => task.id);
    let cursor = first.nextPageToken;
    for (let calls = 0; cursor !== undefined && calls < 5; calls++) {
      const more = await run(map, "gtasks_list_tasks", { tasklistId: LIST, pageToken: cursor }) as unknown as { tasks: Array<{ id: string }>; nextPageToken?: string };
      ids.push(...more.tasks.map((task) => task.id));
      cursor = more.nextPageToken;
    }
    expect(ids).toEqual(all.map((task) => task.id));
  });

  it("tasks tools page with pageToken and complete a task by status", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "PATCH"
      ? { json: { id: TASK, title: "Ship", status: "completed", completed: "2024-05-02T10:00:00.000Z", secret: "x" } }
      : request.method === "POST" ? { json: { id: TASK, title: "Ship", status: "needsAction", due: "2024-05-03T00:00:00.000Z" } }
        : request.url.pathname.endsWith("/lists") ? { json: { items: [{ id: LIST, title: "Work", updated: "2024-05-01T00:00:00.000Z", kind: "x" }] } }
          : { json: { items: [{ id: TASK, title: "Ship", notes: "n", status: "needsAction", due: "2024-05-03T00:00:00.000Z", parent: "p", etag: "e" }] } });
    const map = tasks({ fetch, allowDelete: true });
    expect(await run(map, "gtasks_list_tasklists")).toEqual({ tasklists: [{ id: LIST, title: "Work", updated: "2024-05-01T00:00:00.000Z" }], truncated: false });
    const listed = await run(map, "gtasks_list_tasks", { tasklistId: LIST, showCompleted: false, dueMin: "2024-05-01T00:00:00Z", dueMax: "2024-05-31T00:00:00.000Z", pageToken: "abc123" });
    expect(listed).toEqual({ tasks: [{ id: TASK, title: "Ship", notes: "n", status: "needsAction", due: "2024-05-03T00:00:00.000Z", parent: "p" }], truncated: false });
    const list = requests[1]!;
    expect(list.url.pathname).toBe(`/tasks/v1/lists/${LIST}/tasks`);
    expect(list.url.searchParams.get("showCompleted")).toBe("false");
    expect(list.url.searchParams.get("dueMin")).toBe("2024-05-01T00:00:00Z");
    expect(list.url.searchParams.get("pageToken")).toBe("abc123");
    await run(map, "gtasks_create_task", { tasklistId: LIST, title: "Ship", notes: "n", due: "2024-05-03T00:00:00Z" });
    expect(requests[2]).toMatchObject({ method: "POST", body: { title: "Ship", notes: "n", due: "2024-05-03T00:00:00Z" } });
    expect(requests[2]!.url.pathname).toBe(`/tasks/v1/lists/${LIST}/tasks`);
    const done = await run(map, "gtasks_update_task", { tasklistId: LIST, taskId: TASK, status: "completed" });
    expect(requests[3]).toMatchObject({ method: "PATCH", body: { status: "completed" } });
    expect(requests[3]!.url.pathname).toBe(`/tasks/v1/lists/${LIST}/tasks/${TASK}`);
    expect(done).toEqual({ id: TASK, title: "Ship", status: "completed", completed: "2024-05-02T10:00:00.000Z" });
    const empty = fakeFetch(() => ({ status: 204, text: "" }));
    expect(await run(tasks({ fetch: empty.fetch, allowDelete: true }), "gtasks_delete_task", { tasklistId: LIST, taskId: TASK })).toEqual({ tasklistId: LIST, taskId: TASK, deleted: true });
    expect(empty.requests[0]).toMatchObject({ method: "DELETE" });
  });

  it("append and replace send the current revision id and map a stale revision to conflict", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "GET" ? { json: DOCUMENT } : { json: { documentId: DOC, replies: [{ replaceAllText: { occurrencesChanged: 2 } }], writeControl: { requiredRevisionId: "rev-1" } } });
    const map = docs({ fetch });
    const appended = await run(map, "gdocs_append_text", { documentId: DOC, text: "tail" });
    expect(requests.map((r) => r.method)).toEqual(["GET", "POST"]);
    expect(requests[1]!.url.pathname).toBe(`/v1/documents/${DOC}:batchUpdate`);
    expect(requests[1]!.body).toEqual({ requests: [{ insertText: { location: { index: 35 }, text: "tail" } }], writeControl: { requiredRevisionId: "rev-1" } });
    expect(appended).toMatchObject({ documentId: DOC });
    const replaced = await run(map, "gdocs_replace_text", { documentId: DOC, find: "World", replace: "There", matchCase: true });
    expect(requests[3]!.body).toEqual({
      requests: [{ replaceAllText: { containsText: { text: "World", matchCase: true }, replaceText: "There" } }],
      writeControl: { requiredRevisionId: "rev-1" }
    });
    expect(replaced).toMatchObject({ documentId: DOC, occurrencesChanged: 2 });

    const stale = fakeFetch((request) => request.method === "GET" ? { json: DOCUMENT } : { status: 400, json: { error: { code: 400, status: "FAILED_PRECONDITION", message: "secret revision text" } } });
    const error = await failure(run(docs({ fetch: stale.fetch }), "gdocs_append_text", { documentId: DOC, text: "tail" }));
    expect(error).toMatchObject({ code: "conflict", status: 400, googleStatus: "FAILED_PRECONDITION" });
    expect(error.message).not.toContain("secret");
    expect(stale.requests.map((r) => r.method)).toEqual(["GET", "POST"]);

    const created = fakeFetch((request) => request.url.pathname.endsWith(":batchUpdate") ? { json: { documentId: "newdoc12345" } } : { json: { documentId: "newdoc12345", title: "T", revisionId: "r0" } });
    expect(await run(docs({ fetch: created.fetch }), "gdocs_create_document", { title: "T", text: "body" })).toEqual({ documentId: "newdoc12345", title: "T", revisionId: "r0" });
    expect(created.requests[0]).toMatchObject({ method: "POST", body: { title: "T" } });
    expect(created.requests[1]!.body).toEqual({ requests: [{ insertText: { location: { index: 1 }, text: "body" } }], writeControl: { requiredRevisionId: "r0" } });
    const titleOnly = fakeFetch(() => ({ json: { documentId: "newdoc12345", title: "T", revisionId: "r0" } }));
    await run(docs({ fetch: titleOnly.fetch }), "gdocs_create_document", { title: "T" });
    expect(titleOnly.requests).toHaveLength(1);
  });

  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const d = docs({ fetch });
    const t = tasks({ fetch, allowDelete: true });
    const badIds = ["", "a/b", "../x", "a?b", "a#b", "a b", "a%2Fb", "x".repeat(101), "abc", "a\nb", 7 as unknown as string, null as unknown as string];
    for (const id of badIds) {
      expect((await failure(run(d, "gdocs_get_document", { documentId: id }))).code).toBe("invalid_input");
      expect((await failure(run(d, "gdocs_append_text", { documentId: id, text: "x" }))).code).toBe("invalid_input");
      expect((await failure(run(d, "gdocs_replace_text", { documentId: id, find: "a", replace: "b" }))).code).toBe("invalid_input");
    }
    for (const id of ["", "a/b", "../x", "a?b", "a b", "x".repeat(101), "a%2Fb", 7 as unknown as string]) {
      expect((await failure(run(t, "gtasks_list_tasks", { tasklistId: id }))).code).toBe("invalid_input");
      expect((await failure(run(t, "gtasks_update_task", { tasklistId: LIST, taskId: id, title: "x" }))).code).toBe("invalid_input");
      expect((await failure(run(t, "gtasks_delete_task", { tasklistId: id, taskId: TASK }))).code).toBe("invalid_input");
    }
    for (const due of ["tomorrow", "2024-13-01T00:00:00Z", "2024-02-30T00:00:00Z", "2024-05-01", "2024-05-01T25:00:00Z", "2024-05-01T00:00:00", "x".repeat(60)]) {
      expect((await failure(run(t, "gtasks_create_task", { tasklistId: LIST, title: "x", due }))).code).toBe("invalid_input");
    }
    expect((await failure(run(t, "gtasks_update_task", { tasklistId: LIST, taskId: TASK, status: "done" }))).code).toBe("invalid_input");
    expect((await failure(run(t, "gtasks_update_task", { tasklistId: LIST, taskId: TASK }))).code).toBe("invalid_input");
    expect((await failure(run(t, "gtasks_create_task", { tasklistId: LIST, title: "" }))).code).toBe("invalid_input");
    expect((await failure(run(d, "gdocs_replace_text", { documentId: DOC, find: "", replace: "b" }))).code).toBe("invalid_input");
    expect((await failure(run(d, "gdocs_append_text", { documentId: DOC, text: "" }))).code).toBe("invalid_input");
    expect((await failure(run(d, "gdocs_create_document", { title: "" }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
    await run(tasks({ fetch }), "gtasks_list_tasks", { tasklistId: "@default" });
    expect(requests[0]!.url.pathname).toBe("/tasks/v1/lists/@default/tasks");
  });

  it("errors carry status and code only, never the message, body or token", async () => {
    const secret = "secret-message-about-document-Plan";
    const cases: Array<[number, unknown, string, string | undefined]> = [
      [401, { error: { code: 401, status: "UNAUTHENTICATED", message: secret } }, "unauthorized", "UNAUTHENTICATED"],
      [403, { error: { code: 403, status: "PERMISSION_DENIED", message: secret } }, "forbidden", "PERMISSION_DENIED"],
      [404, { error: { code: 404, status: "NOT_FOUND", message: secret } }, "not_found", "NOT_FOUND"],
      [409, { error: { code: 409, status: "ABORTED", message: secret } }, "conflict", "ABORTED"],
      [400, { error: { code: 400, status: "bad status with " + secret, message: secret } }, "http_error", undefined],
      [500, { error: { message: secret } }, "http_error", undefined]
    ];
    for (const [status, json, code, googleStatus] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json }));
      const error = await failure(run(docs({ fetch }), "gdocs_get_document", { documentId: DOC }));
      expect(error).toBeInstanceOf(mod.GoogleDocsTasksError);
      expect(error).toMatchObject({ code, status, googleStatus });
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain(secret);
      expect(error.message).not.toContain(TOKEN);
      expect(JSON.stringify(error)).not.toContain(secret);
    }
    const garbage = fakeFetch(() => ({ text: "<html>not json</html>" }));
    expect((await failure(run(docs({ fetch: garbage.fetch }), "gdocs_get_document", { documentId: DOC }))).code).toBe("invalid_response");
    const dropped: GoogleDocsTasksFetch = async () => { throw new Error(`connect failed ${TOKEN}`); };
    expect((await failure(run(tasks({ fetch: dropped }), "gtasks_list_tasklists"))).message).not.toContain(TOKEN);
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    vi.useFakeTimers();
    const ok = { json: { items: [{ id: "a", title: "x" }] } };
    const limited = fakeFetch((_request, index) => index === 0 ? { status: 429, json: { error: { status: "RESOURCE_EXHAUSTED" } }, headers: { "retry-after": "2" } } : ok);
    const first = run(tasks({ fetch: limited.fetch }), "gtasks_list_tasklists");
    await vi.advanceTimersByTimeAsync(1900);
    expect(limited.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    await expect(first).resolves.toMatchObject({ truncated: false });
    expect(limited.requests).toHaveLength(2);

    const huge = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "retry-after": "99999" } } : ok);
    const second = run(tasks({ fetch: huge.fetch }), "gtasks_list_tasklists");
    await vi.advanceTimersByTimeAsync(29_000);
    expect(huge.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(second).resolves.toMatchObject({ truncated: false });

    const always = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    const third = failure(run(tasks({ fetch: always.fetch }), "gtasks_list_tasklists"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await third).toMatchObject({ code: "rate_limited", status: 429 });
    expect(always.requests).toHaveLength(2);

    const write = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    expect(await failure(run(tasks({ fetch: write.fetch }), "gtasks_create_task", { tasklistId: LIST, title: "t" }))).toMatchObject({ code: "rate_limited" });
    expect(write.requests).toHaveLength(1);
    const broken = fakeFetch(() => ({ status: 503 }));
    expect(await failure(run(tasks({ fetch: broken.fetch }), "gtasks_update_task", { tasklistId: LIST, taskId: TASK, title: "t" }))).toMatchObject({ code: "http_error", status: 503 });
    expect(broken.requests).toHaveLength(1);
  });

  it("asks getToken for the token on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { items: [] } }));
    let count = 0;
    const map = new Map(mod.createGoogleTasksTools({ getToken: async () => `fixture-token-${++count}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "gtasks_list_tasklists");
    await run(map, "gtasks_list_tasklists");
    expect(requests.map((request) => request.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);
    const rejecting = new Map(mod.createGoogleDocsTools({ getToken: async () => { throw new Error("boom-secret-detail"); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await failure(run(rejecting, "gdocs_get_document", { documentId: DOC }));
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("boom-secret-detail");
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch();
    expect(() => mod.createGoogleDocsTools(Object.create({ token: TOKEN, fetch }) as GoogleDocsTasksOptions)).toThrow(TypeError);
    const inherited = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1 }) as object, { token: TOKEN, fetch }) as GoogleDocsTasksOptions;
    expect(mod.createGoogleTasksTools(inherited).map((tool) => tool.name)).toEqual([...TASK_READ, ...TASK_WRITE, "gtasks_delete_task"]);
    expect((await failure(run(docs({ fetch }), "gdocs_get_document", Object.create({ documentId: DOC }) as JsonObject))).code).toBe("invalid_input");
    expect((await failure(run(tasks({ fetch }), "gtasks_create_task", Object.create({ tasklistId: LIST, title: "t" }) as JsonObject))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  function createModel() {
    return scriptedModel({ id: "gdocs-model", turns: [
      { toolCalls: [{ id: "call-1", name: "gtasks_create_task", arguments: { tasklistId: LIST, title: "Call Ada" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Google Docs and Google Tasks is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: TASK, title: "Call Ada", status: "needsAction" } }));
    const model = createModel();
    const output = await runAgent({ name: "Assistant", model: model.id, tools: mod.createGoogleTasksTools({ token: TOKEN, fetch }) }, "Add a task.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "gtasks_create_task", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
    const approvedModel = createModel();
    const approved = await runAgent({ name: "Assistant", model: approvedModel.id, tools: mod.createGoogleTasksTools({ token: TOKEN, fetch }) }, "Add a task.", {
      providers: [approvedModel], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const controller = new AbortController();
    controller.abort();
    const error = await failure(run(tasks({ fetch }), "gtasks_list_tasklists", {}, { signal: controller.signal } as ToolExecutionContext));
    expect(error.code).toBe("aborted");
    expect(requests).toHaveLength(0);
  });
});
