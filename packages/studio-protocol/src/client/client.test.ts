// The browser-safe client pieces: token handling, origin normalization, the SSE parser and the fetch-based
// reader's resume. No server and no model: the reader is driven by an in-memory fetch.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  normalizeStudioOrigin, studioPageLink, studioTokenFromAuthorization, studioTokenFromHash
} from "../auth.js";
import { parseRunEventId, parseThreadEventId } from "../history.js";
import { parseStudioEntryRunRequest, parseStudioThreadQuery } from "../thread.js";
import { StudioClient } from "./client.js";
import {
  openStudioEventStream, STUDIO_HEARTBEAT_MS, STUDIO_STREAM_IDLE_MS, StudioSseParser, StudioStreamIdle, StudioStreamRefused, type StudioSseFrame
} from "./sse.js";

const TOKEN = "A".repeat(42) + "_";

describe("Studio token and origins", () => {
  it("reads the token from the link fragment and gives back the rest of the hash", () => {
    expect(studioPageLink("http://127.0.0.1:4190/", TOKEN)).toBe(`http://127.0.0.1:4190/#t=${TOKEN}`);
    expect(studioTokenFromHash(`#t=${TOKEN}`)).toEqual({ token: TOKEN, rest: "" });
    expect(studioTokenFromHash(`#run=r1&t=${TOKEN}&x=1`)).toEqual({ token: TOKEN, rest: "#run=r1&x=1" });
    expect(studioTokenFromHash("#t=short")).toEqual({ token: undefined, rest: "" });
    expect(studioTokenFromAuthorization(`Bearer ${TOKEN}`)).toBe(TOKEN);
    expect(studioTokenFromAuthorization(`Basic ${TOKEN}`)).toBeUndefined();
  });

  it("normalizes an allowed origin and refuses anything that is not one", () => {
    expect(normalizeStudioOrigin("HTTPS://Tools.Example:443")).toBe("https://tools.example");
    expect(normalizeStudioOrigin("http://localhost:5173/")).toBe("http://localhost:5173");
    for (const bad of ["*", "null", "", "ftp://x.example", "https://x.example/path", "https://u:p@x.example", "https://*.example", "x.example"]) {
      expect(() => normalizeStudioOrigin(bad), bad).toThrow();
    }
  });
});

describe("Studio request parsing", () => {
  it("parses thread list queries and refuses unknown or invalid parameters", () => {
    expect(parseStudioThreadQuery(new URLSearchParams("search=a&status=busy&metadata=%7B%22k%22%3A1%7D&sort=name"))).toEqual({
      search: "a", status: "busy", metadata: { k: 1 }, sort: "name", order: "asc", limit: 50, offset: 0
    });
    for (const query of ["status=done", "sort=size", "limit=0", "limit=201", "metadata=[1]", "nope=1"]) {
      expect(() => parseStudioThreadQuery(new URLSearchParams(query)), query).toThrow();
    }
  });

  it("parses a versioned run request with an entry and refuses unknown fields", () => {
    expect(parseStudioEntryRunRequest({ entry: "router", input: { question: "q" } })).toEqual({ entry: "router", input: { question: "q" } });
    expect(() => parseStudioEntryRunRequest({ input: 1, bogus: true })).toThrow("no field bogus");
    expect(() => parseStudioEntryRunRequest({ entry: "../x", input: 1 })).toThrow("entry must be an entry id");
  });

  it("parses stream ids", () => {
    expect(parseRunEventId("5")).toBe(5);
    expect(parseRunEventId(undefined)).toBeUndefined();
    expect(Number.isNaN(parseRunEventId("x"))).toBe(true);
    expect(parseThreadEventId("workflow_run_1:7")).toEqual({ runId: "workflow_run_1", seq: 7 });
    expect(parseThreadEventId("nope")).toBeUndefined();
  });
});

describe("Studio memory create client", () => {
  it("posts one memory to the encoded run path and returns the 201 record", async () => {
    const seen: Array<{ url: string; method: string | undefined; body: unknown }> = [];
    const record = { id: "new-memory", scope: "session", content: "Remember this", tags: [], createdAt: "2026-01-01T00:00:00Z" };
    const client = new StudioClient({ baseUrl: "http://127.0.0.1:4190/", token: TOKEN, fetch: async (input, init) => {
      seen.push({ url: String(input), method: init?.method, body: JSON.parse(String(init?.body)) as unknown });
      return new Response(JSON.stringify({ record }), { status: 201 });
    } });
    expect(await client.createRunMemory("run / one", { content: "Remember this", scope: "session" })).toEqual({ record });
    expect(seen).toEqual([{ url: "http://127.0.0.1:4190/studio/v1/runs/run%20%2F%20one/memory", method: "POST", body: { content: "Remember this", scope: "session" } }]);
  });
});

describe("Studio client reads", () => {
  it("sends the window, entry and model filters on listRuns", async () => {
    const seen: URL[] = [];
    const result = { runs: [], total: 0, nextOffset: null };
    const client = new StudioClient({ baseUrl: "http://127.0.0.1:4190/", token: TOKEN, fetch: async (input) => {
      seen.push(new URL(String(input)));
      return new Response(JSON.stringify(result), { status: 200 });
    } });
    const query = { since: "2026-03-02T01:00:00+01:00", until: "2026-03-03T00:00:00Z", entry: "(none)", model: "model / a", limit: 5 };
    expect(await client.listRuns(query)).toEqual(result);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.pathname).toBe("/studio/v1/runs");
    expect(Object.fromEntries(seen[0]!.searchParams)).toEqual({ ...query, limit: "5" });
  });

  it("reads an entry's declared schemas from its own path, with the key as a header", async () => {
    const seen: Array<{ url: string; authorization: string | null }> = [];
    const body = { protocol: "studio-schemas/1", entryId: "a b", input: null, output: null, state: null, tools: [] };
    const client = new StudioClient({
      baseUrl: "http://127.0.0.1:4190/", token: TOKEN,
      fetch: async (input, init) => {
        seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
        return new Response(JSON.stringify(body), { status: 200 });
      }
    });
    expect(await client.entrySchemas("a b")).toEqual(body);
    expect(seen).toEqual([{ url: "http://127.0.0.1:4190/studio/v1/entries/a%20b/schemas", authorization: `Bearer ${TOKEN}` }]);
  });
});

describe("Studio SSE", () => {
  it("dispatches a CR-terminated frame without waiting for another chunk", () => {
    const frames: StudioSseFrame[] = [];
    const parser = new StudioSseParser((frame) => frames.push(frame));
    parser.push("id: 7\revent: studio.end\rdata: {}\r\r");
    expect(frames).toEqual([{ id: "7", event: "studio.end", data: "{}" }]);
  });

  it("keeps a split CRLF inside a multi-line frame even across empty chunks", () => {
    const frames: StudioSseFrame[] = [];
    const parser = new StudioSseParser((frame) => frames.push(frame));
    parser.push("data: first\r");
    parser.push("");
    parser.push("\ndata: second\r\n\r\n");
    expect(frames).toEqual([{ id: undefined, event: "message", data: "first\nsecond" }]);
  });

  it("parses frames split anywhere, with CRLF, multi-line data and comments", () => {
    const frames: StudioSseFrame[] = [];
    let comments = 0;
    const parser = new StudioSseParser((frame) => frames.push(frame), () => { comments += 1; });
    const text = "id: 1\r\nevent: a\r\ndata: {\"x\":\r\ndata: 1}\r\n\r\n: hb\n\nevent: studio.replayed\ndata: {}\n\nid: 2\ndata: plain\n\n";
    for (const char of text) parser.push(char);
    expect(frames).toEqual([
      { id: "1", event: "a", data: "{\"x\":\n1}" }, { id: undefined, event: "studio.replayed", data: "{}" }, { id: "2", event: "message", data: "plain" }
    ]);
    expect(comments).toBe(1);
  });

  it("reconnects after a drop with Last-Event-ID and stops at studio.end; a refusal is not retried", async () => {
    const seen: Array<string | null> = [];
    const bodies = [
      "id: 1\nevent: e\ndata: {}\n\nid: 2\nevent: e\ndata: {}\n\n",
      "id: 3\nevent: e\ndata: {}\n\nevent: studio.end\ndata: {\"kind\":\"studio.end\"}\n\n"
    ];
    const fakeFetch = async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(init?.credentials).toBe("omit");
      seen.push(headers.get("last-event-id"));
      return new Response(bodies.shift() ?? "", { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const ids: string[] = [];
    const stream = openStudioEventStream({ url: "http://127.0.0.1/x", token: TOKEN, fetch: fakeFetch, reconnectDelayMs: 1, onFrame: (frame) => {
      if (frame.id !== undefined) ids.push(frame.id);
    } });
    await stream.done;
    expect(ids).toEqual(["1", "2", "3"]);
    expect(seen).toEqual([null, "2"]);
    const refused = openStudioEventStream({
      url: "http://127.0.0.1/x", token: TOKEN, onFrame: () => undefined,
      fetch: async () => new Response("{}", { status: 401 })
    });
    await expect(refused.done).rejects.toBeInstanceOf(StudioStreamRefused);
  });

  it("an open stream outlives any number of drops that each delivered something; empty ones still give up", async () => {
    let served = 0;
    const delivering = async () => {
      served += 1;
      return new Response(served > 25 ? "event: studio.end\ndata: {}\n\n" : `id: ${served}\nevent: e\ndata: {}\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const open = openStudioEventStream({ url: "http://127.0.0.1/x", token: TOKEN, fetch: delivering, reconnectDelayMs: 1, maxReconnects: 3,
      onFrame: () => undefined });
    await open.done;
    expect(served).toBe(26);
    const empty = openStudioEventStream({ url: "http://127.0.0.1/x", token: TOKEN, reconnectDelayMs: 1, maxReconnects: 3, onFrame: () => undefined,
      fetch: async () => new Response("", { status: 200, headers: { "content-type": "text/event-stream" } }) });
    await expect(empty.done).rejects.toThrow(/kept closing/);
  });
});

describe("Studio SSE idle watchdog", () => {
  const sse = { status: 200, headers: { "content-type": "text/event-stream" } };
  const text = new TextEncoder();
  // A body that sends `chunks` (one every `everyMs`) and then neither ends nor sends anything more.
  const stalling = (chunks: string[], everyMs = 0) => new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        if (everyMs > 0) await new Promise((resolve) => setTimeout(resolve, everyMs));
        controller.enqueue(text.encode(chunk));
      }
    }
  });

  it("drops a connection that sends nothing, not even a heartbeat, and resumes after the last id; an unanswered fetch too", async () => {
    const seen: Array<string | null> = [];
    const reconnects: unknown[] = [];
    let served = 0;
    const fakeFetch = async (_url: string, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("last-event-id"));
      served += 1;
      // The first request is never answered (the watchdog's abort ends it), the second stalls after one frame.
      if (served === 1) return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
      if (served === 2) return new Response(stalling(["id: 1\nevent: e\ndata: {}\n\n"]), sse);
      return new Response("id: 2\nevent: e\ndata: {}\n\nevent: studio.end\ndata: {}\n\n", sse);
    };
    const ids: string[] = [];
    const stream = openStudioEventStream({
      url: "http://127.0.0.1/x", token: TOKEN, fetch: fakeFetch, reconnectDelayMs: 1, idleTimeoutMs: 40,
      onFrame: (frame) => { if (frame.id !== undefined) ids.push(frame.id); },
      onReconnect: (_attempt, error) => { reconnects.push(error); }
    });
    await stream.done;
    expect(ids).toEqual(["1", "2"]);
    expect(seen).toEqual([null, null, "1"]);
    expect(reconnects).toHaveLength(2);
    for (const error of reconnects) {
      expect(error).toBeInstanceOf(StudioStreamIdle);
      // Not a TypeError: a page takes that for a server that stopped answering and sends the person to its gate.
      expect(error).not.toBeInstanceOf(TypeError);
    }
  });

  it("keeps a connection whose heartbeats arrive, and waits three of the server's heartbeats by default", async () => {
    const reconnects: unknown[] = [];
    let heartbeats = 0;
    let served = 0;
    const fakeFetch = async () => {
      served += 1;
      // Seven heartbeats 15 ms apart (105 ms in all, well past the 40 ms watchdog), then the end.
      return new Response(stalling([...Array.from({ length: 7 }, () => ": hb\n\n"), "event: studio.end\ndata: {}\n\n"], 15), sse);
    };
    const stream = openStudioEventStream({
      url: "http://127.0.0.1/x", token: TOKEN, fetch: fakeFetch, reconnectDelayMs: 1, idleTimeoutMs: 40, onFrame: () => undefined,
      onHeartbeat: () => { heartbeats += 1; }, onReconnect: (_attempt, error) => { reconnects.push(error); }
    });
    await stream.done;
    expect({ served, heartbeats, reconnects }).toEqual({ served: 1, heartbeats: 7, reconnects: [] });
    expect(STUDIO_STREAM_IDLE_MS).toBe(3 * STUDIO_HEARTBEAT_MS);
  });

  it("a close while a connection stalls ends the stream without a reconnect", async () => {
    const reconnects: unknown[] = [];
    const stream = openStudioEventStream({
      url: "http://127.0.0.1/x", token: TOKEN, reconnectDelayMs: 1, idleTimeoutMs: 1_000, onFrame: () => undefined,
      onReconnect: (_attempt, error) => { reconnects.push(error); },
      fetch: async () => new Response(stalling(["id: 1\nevent: e\ndata: {}\n\n"]), sse)
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    stream.close();
    await stream.done;
    expect(reconnects).toEqual([]);
  });
});

describe("@omega/studio-protocol/client", () => {
  it("is browser-safe: its runtime import graph holds no Node module and no @omega/core", () => {
    const seen = new Set<string>();
    const external = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/^(?:import|export)(?!\s+type\b)[^;]*?from\s+"([^"]+)";/gms)) {
        const target = match[1]!;
        if (target.startsWith(".")) walk(path.resolve(path.dirname(file), target.replace(/\.js$/, ".ts")));
        else external.add(target);
      }
    };
    walk(fileURLToPath(new URL("./index.ts", import.meta.url)));
    expect([...external]).toEqual([]);
    expect(seen.size).toBeGreaterThanOrEqual(6);
  });
});
