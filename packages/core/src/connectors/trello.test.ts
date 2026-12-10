import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as TrelloModule from "./trello.js";
import type { TrelloFetch, TrelloToolName, TrelloToolsOptions } from "./trello.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let trello: typeof TrelloModule;
beforeEach(async () => {
  trello ??= await import("./trello.js");
});

const KEY = "fixture-trello-key";
const TOKEN = "fixture-trello-token";
const AUTHORIZATION = `OAuth oauth_consumer_key="${KEY}", oauth_token="${TOKEN}"`;

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly redirect: string | undefined;
  readonly signal: AbortSignal;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
  readonly link?: string;
}

function fakeFetch(reply: (request: Recorded) => Reply = () => ({ json: [] })) {
  const requests: Recorded[] = [];
  const fetch: TrelloFetch = async (url, init) => {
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
    const text = answer.text ?? JSON.stringify(answer.json ?? []);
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

function tools(options: Partial<TrelloToolsOptions> & { fetch: TrelloFetch }): Map<string, ToolDefinition> {
  return new Map(trello.createTrelloTools({ apiKey: KEY, token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: TrelloToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: TrelloToolName[] = ["trello_list_boards", "trello_list_lists", "trello_list_cards", "trello_get_card", "trello_search"];
const WRITE_TOOLS: TrelloToolName[] = ["trello_create_card", "trello_update_card", "trello_add_comment"];
const DELETE_TOOLS: TrelloToolName[] = ["trello_delete_card"];

const CARD = {
  id: "1001", name: "Ship the connector", desc: "Write the module.", due: "2023-06-09T12:00:00.000Z", closed: false,
  idList: "2001", idBoard: "3001", idMembers: ["4001"], url: "https://trello.com/c/abc", shortUrl: "https://trello.com/c/abc",
  labels: [{ id: "5001", name: "urgent", color: "red", idBoard: "3001" }], badges: { votes: 0, comments: 2 }, pos: 16384
};

describe("createTrelloTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => trello.createTrelloTools({})).toThrow(TypeError);
    expect(() => trello.createTrelloTools({ apiKey: KEY })).toThrow(TypeError);
    expect(() => trello.createTrelloTools({ token: TOKEN })).toThrow(TypeError);
    expect(() => trello.createTrelloTools({ apiKey: KEY, token: TOKEN, getCredentials: () => ({ apiKey: KEY, token: TOKEN }) })).toThrow(/exactly one/);
    expect(() => trello.createTrelloTools({ apiKey: "", token: TOKEN })).toThrow(TypeError);
    expect(() => trello.createTrelloTools({ apiKey: "bad key", token: TOKEN })).toThrow(TypeError);
    for (const options of [{ apiKey: KEY, token: TOKEN, timeoutMs: 0 }, { apiKey: KEY, token: `${TOKEN}\u0000` }, { apiKey: `${KEY} x`, token: TOKEN }]) {
      try {
        trello.createTrelloTools(options as TrelloToolsOptions);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(TOKEN);
        expect(String(error)).not.toContain(KEY);
      }
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    for (const option of ["readOnly", "allowDelete"] as const) {
      for (const value of ["false", "true", 0, 1, null, "off"]) {
        expect(() => trello.createTrelloTools({ apiKey: KEY, token: TOKEN, [option]: value } as unknown as TrelloToolsOptions), `${option}=${String(value)}`).toThrow(TypeError);
      }
    }
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648, "100", null]) {
      expect(() => trello.createTrelloTools({ apiKey: KEY, token: TOKEN, timeoutMs: value } as unknown as TrelloToolsOptions), `timeoutMs=${String(value)}`).toThrow(TypeError);
    }
    expect(() => trello.createTrelloTools({ apiKey: KEY, token: TOKEN, timeoutMs: 1 })).not.toThrow();
    expect(() => trello.createTrelloTools({ apiKey: KEY, token: TOKEN, timeoutMs: 2147483647 })).not.toThrow();
    for (const value of [0, -1, 1.5, "5", trello.TRELLO_MAX_RESULTS + 1]) {
      expect(() => trello.createTrelloTools({ apiKey: KEY, token: TOKEN, maxResults: value } as unknown as TrelloToolsOptions), `maxResults=${String(value)}`).toThrow(TypeError);
    }
    expect(trello.TRELLO_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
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
      expect(annotations.dataClasses, name).toBeInstanceOf(Array);
      expect(annotations.auth, name).toHaveLength(1);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly, name).toBeUndefined();
      expect(annotations.approval, name).toBeUndefined();
      expect(["high", "critical"], name).toContain(annotations.risk);
    }
    expect(map.get("trello_delete_card")!.annotations!.risk).toBe("critical");
    expect(map.get("trello_create_card")!.annotations!.risk).toBe("high");
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    const result = await run(tools({ fetch }), "trello_list_boards");
    const request = requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.url.origin).toBe("https://api.trello.com");
    expect(request.url.pathname).toBe("/1/members/me/boards");
    expect(request.url.searchParams.get("fields")).toBe("name,url,closed");
    expect(request.headers.Authorization).toBe(AUTHORIZATION);
    expect(request.redirect).toBe("manual");
    expect(request.url.href).not.toContain(TOKEN);
    expect(request.url.href).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("sends the key and token only in the OAuth Authorization header, never in the URL", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: request.url.pathname === "/1/search" ? { cards: [], boards: [] } : request.method === "GET" && (request.url.pathname.endsWith("/actions") || /\/(boards|lists|cards)$/.test(request.url.pathname)) ? [] : CARD }));
    const map = tools({ fetch });
    await run(map, "trello_list_boards");
    await run(map, "trello_list_lists", { boardId: "3001" });
    await run(map, "trello_list_cards", { listId: "2001" });
    await run(map, "trello_get_card", { cardId: "1001" });
    await run(map, "trello_search", { query: "connector" });
    await run(map, "trello_create_card", { listId: "2001", name: "x" });
    await run(map, "trello_update_card", { cardId: "1001", fields: { name: "y" } });
    await run(map, "trello_add_comment", { cardId: "1001", text: "hi" });
    await run(map, "trello_delete_card", { cardId: "1001" });
    expect(requests.length).toBeGreaterThanOrEqual(9);
    for (const request of requests) {
      expect(request.headers.Authorization).toBe(AUTHORIZATION);
      expect(request.url.searchParams.has("key")).toBe(false);
      expect(request.url.searchParams.has("token")).toBe(false);
      expect(request.url.href).not.toContain(TOKEN);
      expect(request.url.href).not.toContain(KEY);
      expect(JSON.stringify(request.body ?? null)).not.toContain(TOKEN);
      expect(request.url.origin).toBe("https://api.trello.com");
    }
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch();
    let n = 0;
    const getCredentials = vi.fn(() => ({ apiKey: `fixture-key-${++n}`, token: `fixture-token-${n}` }));
    const map = new Map(trello.createTrelloTools({ getCredentials, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "trello_list_boards");
    await run(map, "trello_list_boards");
    expect(getCredentials).toHaveBeenCalledTimes(2);
    expect(requests[0]!.headers.Authorization).toBe('OAuth oauth_consumer_key="fixture-key-1", oauth_token="fixture-token-1"');
    expect(requests[1]!.headers.Authorization).toBe('OAuth oauth_consumer_key="fixture-key-2", oauth_token="fixture-token-2"');

    const failing = new Map(trello.createTrelloTools({ getCredentials: () => { throw new Error(`vault says ${TOKEN}`); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "trello_list_boards").catch((e: unknown) => e) as TrelloModule.TrelloToolError;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(String(error.message)).not.toContain(TOKEN);
    expect(requests).toHaveLength(2);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const controller = new AbortController();
    controller.abort();
    const error = await run(tools({ fetch }), "trello_list_boards", {}, { signal: controller.signal } as ToolExecutionContext).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    const inherited = Object.create({ apiKey: KEY, token: TOKEN }) as TrelloToolsOptions;
    expect(() => trello.createTrelloTools(inherited)).toThrow(TypeError);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false }) as TrelloToolsOptions, { apiKey: KEY, token: TOKEN, fetch });
    const map = new Map(trello.createTrelloTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("trello_create_card")).toBe(true);
    expect(map.has("trello_delete_card")).toBe(true);
    const input = Object.assign(Object.create({ listId: "9999" }) as JsonObject, {});
    const error = await run(map, "trello_list_cards", input).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
    await run(map, "trello_list_cards", Object.assign(Object.create({ listId: "9999" }) as JsonObject, { listId: "2001" }));
    expect(requests[0]!.url.pathname).toBe("/1/lists/2001/cards");
  });
});

describe("results", () => {
  it("read tools project compact JSON", async () => {
    const { fetch } = fakeFetch((request) => {
      const path = request.url.pathname;
      if (path === "/1/members/me/boards") return { json: [{ id: "3001", name: "Roadmap", url: "https://trello.com/b/x", closed: false, prefs: { background: "blue" }, memberships: [{ id: "m" }] }] };
      if (path === "/1/boards/3001/lists") return { json: [{ id: "2001", name: "Doing", closed: false, pos: 1, idBoard: "3001", softLimit: null }] };
      if (path === "/1/lists/2001/cards") return { json: [{ ...CARD, desc: "d".repeat(5000) }] };
      if (path === "/1/cards/1001/actions") return { json: [{ id: "6001", type: "commentCard", date: "2023-06-08T10:00:00.000Z", memberCreator: { id: "4001", fullName: "Ada", username: "ada", avatarUrl: "x" }, data: { text: "Looks good", card: { id: "1001" }, board: { id: "3001" } } }] };
      if (path === "/1/cards/1001") return { json: CARD };
      return { json: { cards: [CARD], boards: [{ id: "3001", name: "Roadmap", url: "https://trello.com/b/x", closed: false, prefs: {} }] } };
    });
    const map = tools({ fetch });
    const boards = await run(map, "trello_list_boards") as JsonObject;
    expect(boards).toEqual({ boards: [{ id: "3001", name: "Roadmap", url: "https://trello.com/b/x", closed: false }], truncated: false });
    const lists = await run(map, "trello_list_lists", { boardId: "3001" }) as JsonObject;
    expect(lists.lists).toEqual([{ id: "2001", name: "Doing", closed: false }]);
    const cards = await run(map, "trello_list_cards", { listId: "2001" }) as { cards: Array<Record<string, unknown>> };
    expect(cards.cards[0]).toMatchObject({ id: "1001", name: "Ship the connector", due: "2023-06-09T12:00:00.000Z", idMembers: ["4001"], url: "https://trello.com/c/abc" });
    expect(cards.cards[0]!.labels).toEqual([{ name: "urgent", color: "red" }]);
    expect(cards.cards[0]).not.toHaveProperty("badges");
    expect(cards.cards[0]).not.toHaveProperty("pos");
    expect((cards.cards[0]!.desc as string).length).toBeLessThan(5000);
    const card = await run(map, "trello_get_card", { cardId: "1001" }) as { comments: unknown[] } & Record<string, unknown>;
    expect(card).toMatchObject({ id: "1001", name: "Ship the connector" });
    expect(card.comments).toEqual([{ id: "6001", date: "2023-06-08T10:00:00.000Z", author: "Ada", text: "Looks good" }]);
    const found = await run(map, "trello_search", { query: "connector" }) as { cards: unknown[]; boards: unknown[] };
    expect(found.cards).toHaveLength(1);
    expect(found.boards).toEqual([{ id: "3001", name: "Roadmap", url: "https://trello.com/b/x", closed: false }]);
    expect(JSON.stringify([boards, lists, cards, card, found])).not.toContain("memberships");
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const page = (from: number, n: number) => Array.from({ length: n }, (_v, i) => ({ id: String(from + i), name: `Card ${from + i}` }));
    const { fetch, requests } = fakeFetch((request) => {
      const after = request.url.searchParams.get("page") ?? "0";
      const next = `<https://api.trello.com/1/lists/2001/cards?page=${Number(after) + 1}>; rel="next"`;
      return { json: page(Number(after) * 10, 10), link: next };
    });
    const some = await run(tools({ fetch, maxResults: 25 }), "trello_list_cards", { listId: "2001" }) as { cards: unknown[]; truncated: boolean };
    expect(some.cards).toHaveLength(25);
    expect(some.truncated).toBe(true);
    expect(requests).toHaveLength(3);
    const pagesCapped = fakeFetch((request) => ({ json: page(Number(request.url.searchParams.get("page") ?? "0") * 2, 2), link: `<https://api.trello.com/1/lists/2001/cards?page=${Number(request.url.searchParams.get("page") ?? "0") + 1}>; rel="next"` }));
    const capped = await run(tools({ fetch: pagesCapped.fetch, maxResults: 100, maxPages: 4 }), "trello_list_cards", { listId: "2001" }) as { cards: unknown[]; truncated: boolean };
    expect(pagesCapped.requests).toHaveLength(4);
    expect(capped.cards).toHaveLength(8);
    expect(capped.truncated).toBe(true);
    const single = fakeFetch(() => ({ json: page(0, 3) }));
    const done = await run(tools({ fetch: single.fetch }), "trello_list_cards", { listId: "2001" }) as { cards: unknown[]; truncated: boolean };
    expect(done.cards).toHaveLength(3);
    expect(done.truncated).toBe(false);
    expect(single.requests).toHaveLength(1);
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [{ id: "1", name: "a" }], link: '<https://attacker.example/1/lists/2001/cards?page=1>; rel="next"' }));
    const result = await run(tools({ fetch }), "trello_list_cards", { listId: "2001" }) as { cards: unknown[]; truncated: boolean };
    expect(requests).toHaveLength(1);
    expect(requests.every((r) => r.url.origin === "https://api.trello.com")).toBe(true);
    expect(result.cards).toHaveLength(1);
    expect(result.truncated).toBe(true);
    const http = fakeFetch(() => ({ json: [{ id: "1", name: "a" }], link: '<http://api.trello.com/1/lists/2001/cards?page=1>; rel="next"' }));
    await run(tools({ fetch: http.fetch }), "trello_list_cards", { listId: "2001" });
    expect(http.requests).toHaveLength(1);
  });

  it("caps a result at TRELLO_MAX_RESULT_BYTES bytes of UTF-8 JSON, not UTF-16 units", async () => {
    const cards = Array.from({ length: 100 }, (_v, i) => ({ id: String(i), name: "€".repeat(600) }));
    const { fetch } = fakeFetch(() => ({ json: cards }));
    const result = await run(tools({ fetch, maxResults: 100 }), "trello_list_cards", { listId: "2001" }) as { cards: unknown[]; truncated: boolean };
    expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(trello.TRELLO_MAX_RESULT_BYTES);
    expect(result.cards.length).toBeLessThan(100);
    expect(result.truncated).toBe(true);
  });

  it("cuts a long description without leaving half of a surrogate pair", async () => {
    const kept = "a".repeat(trello.TRELLO_MAX_TEXT_CHARS - 1);
    const { fetch } = fakeFetch(() => ({ json: [{ id: "1001", name: "Card", desc: `${kept}\u{1F600}${"b".repeat(10)}` }] }));
    const result = await run(tools({ fetch }), "trello_list_cards", { listId: "2001" }) as { cards: Array<{ desc: string; descTruncated?: boolean }> };
    expect(result.cards[0]!.desc).toBe(kept);
    expect(result.cards[0]!.descTruncated).toBe(true);
  });
});

describe("writes", () => {
  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { ...CARD, id: "1002" } }));
    const map = tools({ fetch });
    await run(map, "trello_create_card", { listId: "2001", name: "New", desc: "Body", due: "2023-06-10T00:00:00.000Z", idLabels: ["5001"] });
    await run(map, "trello_update_card", { cardId: "1001", fields: { name: "Renamed", dueComplete: true, closed: false, idList: "2002", due: null, desc: "x" } });
    await run(map, "trello_add_comment", { cardId: "1001", text: "Done" });
    await run(map, "trello_delete_card", { cardId: "1001" });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
      "POST /1/cards", "PUT /1/cards/1001", "POST /1/cards/1001/actions/comments", "DELETE /1/cards/1001"
    ]);
    expect(requests[0]!.body).toEqual({ idList: "2001", name: "New", desc: "Body", due: "2023-06-10T00:00:00.000Z", idLabels: ["5001"] });
    expect(requests[1]!.body).toEqual({ name: "Renamed", dueComplete: true, closed: false, idList: "2002", due: null, desc: "x" });
    expect(requests[2]!.body).toEqual({ text: "Done" });
    expect(requests[3]!.body).toBeUndefined();
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(await run(map, "trello_update_card", { cardId: "1001", fields: { name: "n" } })).toMatchObject({ id: "1002" });
  });

  it("refuses an id or name that could change the request path, without calling Trello", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: {} }));
    const map = tools({ fetch });
    const bad = ["../members/me", "1001/actions", "1001?x=1", "1001#", "", " 1001", "10 01", "a".repeat(65), "1001%2f", "é", "1001\n", 1001, null, ["1001"]];
    for (const id of bad) {
      for (const [name, input] of [
        ["trello_list_lists", { boardId: id }], ["trello_list_cards", { listId: id }], ["trello_get_card", { cardId: id }],
        ["trello_add_comment", { cardId: id, text: "x" }], ["trello_delete_card", { cardId: id }],
        ["trello_update_card", { cardId: id, fields: { name: "x" } }], ["trello_create_card", { listId: id, name: "x" }]
      ] as Array<[TrelloToolName, JsonObject]>) {
        const error = await run(map, name, input as JsonObject).catch((e: unknown) => e);
        expect(error, `${name} ${JSON.stringify(id)}`).toMatchObject({ code: "invalid_input" });
      }
    }
    for (const input of [{ query: "" }, { query: "x".repeat(16385) }, { query: 5 }]) {
      expect(await run(map, "trello_search", input as JsonObject).catch((e: unknown) => e)).toMatchObject({ code: "invalid_input" });
    }
    expect(await run(map, "trello_create_card", { listId: "2001", name: "" }).catch((e: unknown) => e)).toMatchObject({ code: "invalid_input" });
    expect(await run(map, "trello_create_card", { listId: "2001", name: "x".repeat(16385) }).catch((e: unknown) => e)).toMatchObject({ code: "invalid_input" });
    expect(await run(map, "trello_create_card", { listId: "2001", name: "x", idLabels: ["../x"] }).catch((e: unknown) => e)).toMatchObject({ code: "invalid_input" });
    expect(await run(map, "trello_add_comment", { cardId: "1001", text: "" }).catch((e: unknown) => e)).toMatchObject({ code: "invalid_input" });
    expect(await run(map, "trello_update_card", { cardId: "1001", fields: {} }).catch((e: unknown) => e)).toMatchObject({ code: "invalid_input" });
    expect(await run(map, "trello_update_card", { cardId: "1001", fields: { idBoard: "3001" } }).catch((e: unknown) => e)).toMatchObject({ code: "invalid_input" });
    expect(await run(map, "trello_update_card", { cardId: "1001", fields: { closed: "yes" } }).catch((e: unknown) => e)).toMatchObject({ code: "invalid_input" });
    expect(await run(map, "trello_update_card", { cardId: "1001", fields: Object.create({ name: "inherited" }) }).catch((e: unknown) => e)).toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });
});

describe("errors", () => {
  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const secretQuery = "secret-search-text";
    const cases: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: { message: `leaked ${TOKEN} ${secretQuery}`, error: "ERROR_CODE_7" } }));
      const error = await run(tools({ fetch }), "trello_search", { query: secretQuery }).catch((e: unknown) => e) as TrelloModule.TrelloToolError;
      expect(error, String(status)).toBeInstanceOf(trello.TrelloToolError);
      expect(error.code).toBe(code);
      expect(error.status).toBe(status);
      expect(error.trelloCode).toBe("ERROR_CODE_7");
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain(TOKEN);
      expect(error.message).not.toContain(KEY);
      expect(error.message).not.toContain(secretQuery);
      expect(error.message).not.toContain("leaked");
    }
    const plain = fakeFetch(() => ({ status: 401, text: `invalid token ${TOKEN}` }));
    const error = await run(tools({ fetch: plain.fetch }), "trello_list_boards").catch((e: unknown) => e) as TrelloModule.TrelloToolError;
    expect(error).toMatchObject({ code: "unauthorized", status: 401, trelloCode: undefined });
    expect(error.message).not.toContain(TOKEN);
    const weird = fakeFetch(() => ({ status: 400, json: { error: "has spaces and <markup>" } }));
    const weirdError = await run(tools({ fetch: weird.fetch }), "trello_list_boards").catch((e: unknown) => e) as TrelloModule.TrelloToolError;
    expect(weirdError.trelloCode).toBeUndefined();
    const garbage = fakeFetch(() => ({ text: "<html>not json</html>" }));
    expect(await run(tools({ fetch: garbage.fetch }), "trello_list_boards").catch((e: unknown) => e)).toMatchObject({ code: "invalid_response" });
    const networkFail: TrelloFetch = async () => { throw new Error(`socket closed ${TOKEN}`); };
    const netError = await run(tools({ fetch: networkFail }), "trello_list_boards").catch((e: unknown) => e) as TrelloModule.TrelloToolError;
    expect(netError).toBeInstanceOf(trello.TrelloToolError);
    expect(netError.message).not.toContain(TOKEN);
  });

  it("a request that outlives timeoutMs fails with timeout", async () => {
    const hang: TrelloFetch = () => new Promise(() => undefined);
    const error = await run(tools({ fetch: hang, timeoutMs: 20 }), "trello_list_boards").catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "timeout" });
  });
});

describe("approval", () => {
  function commentModel() {
    return scriptedModel({ id: "trello-comment-model", turns: [
      { toolCalls: [{ id: "call-1", name: "trello_add_comment", arguments: { cardId: "1001", text: "Shipped." } }] },
      "Commented."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Trello is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: "6001" } }));
    const model = commentModel();
    const output = await runAgent({ name: "Planner", model: model.id, tools: trello.createTrelloTools({ apiKey: KEY, token: TOKEN, fetch }) }, "Comment on card 1001.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "trello_add_comment", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the write's risk, and calls Trello only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: "6001", data: { text: "Shipped." } } }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = commentModel();
    const denied = await runAgent({ name: "Planner", model: model.id, tools: trello.createTrelloTools({ apiKey: KEY, token: TOKEN, fetch }) }, "Comment on card 1001.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "trello_add_comment", risk: "high" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = commentModel();
    const approved = await runAgent({ name: "Planner", model: model.id, tools: trello.createTrelloTools({ apiKey: KEY, token: TOKEN, fetch }) }, "Comment on card 1001.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("POST");
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });
});
