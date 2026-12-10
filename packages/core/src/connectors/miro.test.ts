import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as MiroModule from "./miro.js";
import type { MiroFetch, MiroToolName, MiroToolsOptions } from "./miro.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let miro: typeof MiroModule;
beforeEach(async () => {
  miro ??= await import("./miro.js");
});

const TOKEN = "fixture-miro-token";
const CONTEXT = {} as ToolExecutionContext;

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: JsonObject | undefined;
  readonly redirect: string;
}

function fakeFetch(reply: (request: Recorded, count: number) => { status?: number; json?: unknown; text?: string } = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: MiroFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : (JSON.parse(init.body) as JsonObject),
      redirect: init.redirect
    };
    requests.push(request);
    const answer = reply(request, requests.length);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  return { fetch, requests };
}

function tools(options: Partial<MiroToolsOptions> & { fetch: MiroFetch }): Map<string, ToolDefinition> {
  return new Map(miro.createMiroTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: MiroToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: MiroToolName[] = ["miro_list_boards", "miro_get_board", "miro_list_items"];
const WRITE_TOOLS: MiroToolName[] = ["miro_create_sticky_note", "miro_create_text", "miro_create_card"];
const DELETE_TOOLS: MiroToolName[] = ["miro_delete_item"];

const BOARD = {
  id: "uXjVN1=", name: "Roadmap", description: "Plans", viewLink: "https://miro.com/app/board/uXjVN1=/", modifiedAt: "2026-01-02T03:04:05Z",
  owner: { id: "9", name: "Ada" }, policy: { sharingPolicy: { access: "private" } }, team: { id: "t1" }, createdBy: { id: "9" }
};
const NOTE = {
  id: "1001", type: "sticky_note", data: { content: "<p>Ship it</p>", shape: "square" }, style: { fillColor: "yellow" },
  position: { x: 10, y: -20, origin: "center" }, parent: { id: "2002" }, geometry: { width: 199 }, createdBy: { id: "9" }, links: { self: "https://x" }
};

describe("createMiroTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => miro.createMiroTools({})).toThrow(TypeError);
    expect(() => miro.createMiroTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => miro.createMiroTools({ token: "" })).toThrow(TypeError);
    expect(() => miro.createMiroTools({ token: "has space" })).toThrow(TypeError);
    for (const bad of [{ token: TOKEN, maxResults: 500 }, { token: TOKEN, maxPages: 0 }, { token: TOKEN, fetch: "nope" as unknown as MiroFetch }]) {
      try {
        miro.createMiroTools(bad);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(TOKEN);
      }
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const bad of ["false", 0, 1, null, "true"]) {
        expect(() => miro.createMiroTools({ token: TOKEN, [key]: bad } as unknown as MiroToolsOptions)).toThrow(TypeError);
      }
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity, 2147483648, "30", null]) {
      expect(() => miro.createMiroTools({ token: TOKEN, timeoutMs: bad } as unknown as MiroToolsOptions)).toThrow(TypeError);
    }
    expect(() => miro.createMiroTools({ token: TOKEN, timeoutMs: 1 })).not.toThrow();
    expect(() => miro.createMiroTools({ token: TOKEN, timeoutMs: 2147483647 })).not.toThrow();
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(["high", "critical"]).toContain(annotations.risk);
      expect(annotations.readOnly).not.toBe(true);
      expect(JSON.stringify(annotations)).not.toContain('"never"');
      expect(annotations.approval?.mode).not.toBe("never");
    }
    expect(map.get("miro_delete_item")!.annotations).toMatchObject({ risk: "critical" });
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [] } }));
    await run(tools({ fetch }), "miro_list_boards", { query: "road map" });
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.url.origin).toBe("https://api.miro.com");
    expect(request.url.pathname).toBe("/v2/boards");
    expect(request.url.searchParams.get("query")).toBe("road map");
    expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(request.redirect).toBe("manual");
    expect(request.url.href).not.toContain(TOKEN);
    expect(JSON.stringify(request.body ?? {})).not.toContain(TOKEN);
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const page = (start: number, cursor?: string) => ({ data: Array.from({ length: 2 }, (_, i) => ({ id: String(start + i), type: "text", data: { content: "t" } })), ...(cursor === undefined ? {} : { cursor }) });
    const { fetch, requests } = fakeFetch((_request, count) => ({ json: page(count * 10, count < 9 ? `c${count}` : undefined) }));
    const all = await run(tools({ fetch, maxResults: 100, maxPages: 3 }), "miro_list_items", { boardId: "b1", type: "text" }) as { items: unknown[]; truncated: boolean };
    expect(requests).toHaveLength(3);
    expect(requests[1]!.url.searchParams.get("cursor")).toBe("c1");
    expect(requests[2]!.url.searchParams.get("cursor")).toBe("c2");
    expect(requests[2]!.url.searchParams.get("type")).toBe("text");
    expect(all.items).toHaveLength(6);
    expect(all.truncated).toBe(true);

    const second = fakeFetch((_request, count) => ({ json: page(count * 10, `c${count}`) }));
    const capped = await run(tools({ fetch: second.fetch, maxResults: 3 }), "miro_list_items", { boardId: "b1" }) as { items: unknown[]; truncated: boolean };
    expect(capped.items).toHaveLength(3);
    expect(capped.truncated).toBe(true);
    for (const request of second.requests) expect(Number(request.url.searchParams.get("limit"))).toBeLessThanOrEqual(3);

    const last = fakeFetch(() => ({ json: page(1) }));
    expect(await run(tools({ fetch: last.fetch }), "miro_list_items", { boardId: "b1" })).toMatchObject({ truncated: false });
    expect(last.requests).toHaveLength(1);
  });

  it("refuses a next page link on another origin", async () => {
    const link = (next: string) => fakeFetch(() => ({ json: { data: [{ id: "1" }], links: { next } } }));
    for (const next of ["https://evil.example/v2/boards?offset=1", "http://api.miro.com/v2/boards?offset=1", "https://api.miro.com.evil.example/v2/boards", "https://user:pw@api.miro.com/v2/boards?offset=1", "https://api.miro.com/v2/other?offset=1"]) {
      const { fetch, requests } = link(next);
      await expect(run(tools({ fetch }), "miro_list_boards")).rejects.toMatchObject({ code: "invalid_response" });
      expect(requests).toHaveLength(1);
    }
    const good = fakeFetch((_request, count) => ({ json: { data: [{ id: String(count) }], ...(count === 1 ? { links: { next: "https://api.miro.com/v2/boards?offset=1&limit=1" } } : {}) } }));
    const result = await run(tools({ fetch: good.fetch }), "miro_list_boards") as { boards: unknown[] };
    expect(result.boards).toHaveLength(2);
    expect(good.requests[1]!.url.searchParams.get("offset")).toBe("1");
    expect(good.requests[1]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("pages a board id that ends in an equals sign by its cursor or by a next link with a raw or encoded equals sign", async () => {
    // Miro board ids are base64 and usually end in "="; the request path encodes it as %3D, a next link may not.
    const both = fakeFetch((_request, count) => ({ json: count === 1
      ? { data: [{ id: "1" }], cursor: "c1", links: { next: "https://api.miro.com/v2/boards/uXjVN1=/items?cursor=c1&limit=10" } }
      : { data: [{ id: "2" }] } }));
    const items = await run(tools({ fetch: both.fetch }), "miro_list_items", { boardId: "uXjVN1=" }) as { items: JsonObject[]; truncated: boolean };
    expect(both.requests).toHaveLength(2);
    expect(both.requests[1]!.url.pathname).toBe("/v2/boards/uXjVN1%3D/items");
    expect(both.requests[1]!.url.searchParams.get("cursor")).toBe("c1");
    expect(items).toEqual({ items: [{ id: "1" }, { id: "2" }], truncated: false });

    for (const next of ["https://api.miro.com/v2/boards/uXjVN1=/items?cursor=c1", "https://api.miro.com/v2/boards/uXjVN1%3D/items?cursor=c1"]) {
      const linked = fakeFetch((_request, count) => ({ json: count === 1 ? { data: [{ id: "1" }], links: { next } } : { data: [{ id: "2" }] } }));
      const result = await run(tools({ fetch: linked.fetch }), "miro_list_items", { boardId: "uXjVN1=" }) as { items: JsonObject[] };
      expect(linked.requests).toHaveLength(2);
      expect(linked.requests[1]!.url.searchParams.get("cursor")).toBe("c1");
      expect(result.items).toHaveLength(2);
    }

    const bare = fakeFetch((_request, count) => ({ json: { data: [{ id: String(count) }], ...(count === 1 ? { links: { next: "api.miro.com/v2/boards?offset=1&limit=1" } } : {}) } }));
    const boards = await run(tools({ fetch: bare.fetch }), "miro_list_boards") as { boards: JsonObject[] };
    expect(bare.requests).toHaveLength(2);
    expect(bare.requests[1]!.url.origin).toBe("https://api.miro.com");
    expect(bare.requests[1]!.url.searchParams.get("offset")).toBe("1");
    expect(boards.boards).toHaveLength(2);
  });

  it("replaces the limit of a next page link with the room left under maxResults", async () => {
    const { fetch, requests } = fakeFetch((_request, count) => ({ json: count === 1
      ? { data: [{ id: "1" }], links: { next: "https://api.miro.com/v2/boards?offset=1&limit=50" } }
      : { data: [{ id: "2" }, { id: "3" }] } }));
    const result = await run(tools({ fetch, maxResults: 3 }), "miro_list_boards") as { boards: JsonObject[]; truncated: boolean };
    expect(requests).toHaveLength(2);
    expect(requests[1]!.url.searchParams.getAll("limit")).toEqual(["2"]);
    expect(requests[1]!.url.searchParams.get("offset")).toBe("1");
    expect(result).toEqual({ boards: [{ id: "1" }, { id: "2" }, { id: "3" }], truncated: false });
  });

  it("counts the result cap in UTF-8 bytes, not characters", async () => {
    // 40 items of 1000 three-byte characters: about 41,000 characters, under the cap, and about 121,000 bytes, over it.
    const { fetch } = fakeFetch(() => ({ json: { data: Array.from({ length: 40 }, (_, i) => ({ id: String(i), type: "text", data: { content: "€".repeat(1000) } })) } }));
    const result = await run(tools({ fetch, maxResults: 40 }), "miro_list_items", { boardId: "b1" }) as { items: JsonObject[]; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(result.items.length).toBeLessThan(40);
    expect(result.items.length).toBeGreaterThan(0);
    expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(miro.MIRO_MAX_RESULT_BYTES);
  });

  it("read tools project compact JSON", async () => {
    const { fetch } = fakeFetch((request) => request.url.pathname.endsWith("/items") ? { json: { data: [NOTE], total: 1 } } : request.url.pathname === "/v2/boards" ? { json: { data: [BOARD] } } : { json: BOARD });
    const map = tools({ fetch });
    const boards = await run(map, "miro_list_boards") as { boards: JsonObject[]; truncated: boolean };
    expect(boards).toEqual({ boards: [{ id: "uXjVN1=", name: "Roadmap", description: "Plans", viewLink: "https://miro.com/app/board/uXjVN1=/", modifiedAt: "2026-01-02T03:04:05Z" }], truncated: false });
    expect(await run(map, "miro_get_board", { boardId: "uXjVN1=" })).toEqual(boards.boards[0]);
    const items = await run(map, "miro_list_items", { boardId: "uXjVN1=" });
    expect(items).toEqual({ items: [{ id: "1001", type: "sticky_note", content: "<p>Ship it</p>", x: 10, y: -20, parentId: "2002" }], truncated: false });
    const text = JSON.stringify([boards, items]);
    for (const noise of ["owner", "policy", "createdBy", "geometry", "links", "fillColor"]) expect(text).not.toContain(noise);
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "DELETE" ? { status: 204, text: "" } : { status: 201, json: NOTE });
    const map = tools({ fetch });
    expect(await run(map, "miro_create_sticky_note", { boardId: "uXjVN1=", content: "Ship it", x: 10, y: -20, color: "yellow" })).toMatchObject({ id: "1001", type: "sticky_note" });
    await run(map, "miro_create_text", { boardId: "b1", content: "Hello" });
    await run(map, "miro_create_card", { boardId: "b1", title: "Fix", description: "Soon" });
    expect(await run(map, "miro_delete_item", { boardId: "b1", itemId: "1001" })).toEqual({ deleted: true, boardId: "b1", itemId: "1001" });
    expect(requests.map((r) => [r.method, r.url.pathname])).toEqual([
      ["POST", "/v2/boards/uXjVN1%3D/sticky_notes"],
      ["POST", "/v2/boards/b1/texts"],
      ["POST", "/v2/boards/b1/cards"],
      ["DELETE", "/v2/boards/b1/items/1001"]
    ]);
    expect(requests[0]!.body).toEqual({ data: { content: "Ship it" }, position: { x: 10, y: -20 }, style: { fillColor: "yellow" } });
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(requests[1]!.body).toEqual({ data: { content: "Hello" } });
    expect(requests[2]!.body).toEqual({ data: { title: "Fix", description: "Soon" } });
    expect(requests[3]!.body).toBeUndefined();
  });

  it("refuses an id or name that could change the request path, without calling Miro", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const bad = ["", "../x", "a/b", "a?b", "a#b", "a b", "a%2fb", "a\\b", "x".repeat(129), "a\u0000b", 7, null, {}];
    for (const boardId of bad) {
      await expect(run(map, "miro_get_board", { boardId } as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "miro_list_items", { boardId } as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "miro_delete_item", { boardId, itemId: "1" } as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "miro_delete_item", { boardId: "b1", itemId: boardId } as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "miro_list_items", { boardId: "b1", type: "../x" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "miro_list_boards", { query: "q".repeat(201) })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const answer = (status: number) => fakeFetch(() => ({ status, json: { code: "3.1004", message: `bad ${TOKEN} secret-query`, status, type: "error" } }));
    const expected: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [400, "http_error"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of expected) {
      const { fetch } = answer(status);
      const error = await run(tools({ fetch }), "miro_list_boards", { query: "secret-query" }).catch((e: unknown) => e) as MiroModule.MiroToolError;
      expect(error).toBeInstanceOf(miro.MiroToolError);
      expect(error).toMatchObject({ code, status, miroCode: "3.1004" });
      expect(error.message).toContain(String(status));
      for (const leak of [TOKEN, "secret-query", "bad "]) expect(error.message).not.toContain(leak);
    }
    const { fetch: html } = fakeFetch(() => ({ text: "<html>gateway</html>" }));
    await expect(run(tools({ fetch: html }), "miro_get_board", { boardId: "b1" })).rejects.toMatchObject({ code: "invalid_response" });
    const { fetch: weird } = fakeFetch(() => ({ status: 400, json: { code: "<script>" } }));
    expect(await run(tools({ fetch: weird }), "miro_get_board", { boardId: "b1" }).catch((e: unknown) => e)).toMatchObject({ miroCode: undefined });
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch();
    let n = 0;
    const map = new Map(miro.createMiroTools({ getToken: () => `fixture-token-${++n}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "miro_get_board", { boardId: "b1" });
    await run(map, "miro_get_board", { boardId: "b1" });
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);
    const failing = new Map(miro.createMiroTools({ getToken: () => { throw new Error(`vault said ${TOKEN}`); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "miro_get_board", { boardId: "b1" }).catch((e: unknown) => e) as MiroModule.MiroToolError;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain(TOKEN);
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch();
    expect(() => miro.createMiroTools(Object.create({ token: TOKEN, fetch }) as MiroToolsOptions)).toThrow(TypeError);
    const inheritedOptions = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1 }) as object, { token: TOKEN, fetch }) as MiroToolsOptions;
    expect([...miro.createMiroTools(inheritedOptions).map((t) => t.name)].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    const map = tools({ fetch });
    await expect(run(map, "miro_get_board", Object.create({ boardId: "b1" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "miro_create_text", Object.assign(Object.create({ content: "inherited" }) as object, { boardId: "b1" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "miro_get_board", { boardId: "b1" }, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);

    const controller = new AbortController();
    const hanging: MiroFetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: hanging }), "miro_get_board", { boardId: "b1" }, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });

    vi.useFakeTimers();
    try {
      const deaf: MiroFetch = () => new Promise(() => {});
      const slow = run(tools({ fetch: deaf, timeoutMs: 50 }), "miro_get_board", { boardId: "b1" }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await slow).toMatchObject({ code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("item content is capped and positions are finite numbers before any request", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    await expect(run(map, "miro_create_sticky_note", { boardId: "b1", content: "x".repeat(6001) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "miro_create_text", { boardId: "b1", content: "x".repeat(6001) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "miro_create_sticky_note", { boardId: "b1", content: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "miro_create_card", { boardId: "b1", title: "t".repeat(256) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "miro_create_card", { boardId: "b1", title: "t", description: "d".repeat(1025) })).rejects.toMatchObject({ code: "invalid_input" });
    for (const x of [Number.NaN, Infinity, -Infinity, "1", 100001, null]) {
      await expect(run(map, "miro_create_text", { boardId: "b1", content: "c", x } as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "miro_create_sticky_note", { boardId: "b1", content: "c", y: x } as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "miro_create_sticky_note", { boardId: "b1", content: "c", color: "chartreuse" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });
});

describe("in a run", () => {
  function noteModel() {
    return scriptedModel({ id: "miro-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "miro_create_sticky_note", arguments: { boardId: "b1", content: "Summary" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Miro is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 201, json: NOTE }));
    const model = noteModel();
    const output = await runAgent({ name: "Boards", model: model.id, tools: miro.createMiroTools({ token: TOKEN, fetch }) }, "Add a summary note.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "miro_create_sticky_note", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);

    const approvedModel = noteModel();
    const approved = await runAgent({ name: "Boards", model: approvedModel.id, tools: miro.createMiroTools({ token: TOKEN, fetch }) }, "Add a summary note.", {
      providers: [approvedModel], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { id: "1001" } });
    expect(requests).toHaveLength(1);
  });
});
