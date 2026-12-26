/** The free web search asks its site politely: one search after the other, slower in a long row, not at all after a no. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { FreeSearchTurns, type FreeSearchPage } from "./free-search-turns.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";
import { createWebSearchTool } from "./web-research.js";
import { createDefaultWebSearchTool, createDuckDuckGoSearchPort } from "./web-search-providers.js";

const WAIT_SHOWN = Symbol.for("omega.free-search.wait-shown");
afterEach(() => {
  Reflect.deleteProperty(globalThis, WAIT_SHOWN);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

/** Turns on a clock of their own, and when each search asked, in seconds. `answers` are the statuses the site gives. */
function site(answers: readonly number[] = []) {
  let now = 1_000_000;
  const asked: number[] = [];
  const turns = new FreeSearchTurns(
    () => now,
    async (ms) => {
      now += ms;
    },
  );
  let open = 0;
  const search = (): Promise<FreeSearchPage> =>
    turns.take(async () => {
      expect(open).toBe(0); // never two at the same moment
      open += 1;
      asked.push((now - 1_000_000) / 1_000);
      const status = answers[asked.length - 1] ?? 200;
      await Promise.resolve();
      open -= 1;
      return { ok: status === 200, status };
    });
  return { asked, search, later: (seconds: number) => (now += seconds * 1_000) };
}

describe("the turns of the free search", () => {
  it("three in a row at once, then with a pause that grows, and too many are told so", async () => {
    const { asked, search } = site();
    const pages = await Promise.all(Array.from({ length: 9 }, search));
    expect(asked).toEqual([0, 0, 0, 5, 15, 30]);
    expect(pages.slice(6)).toEqual(Array(3).fill({ ok: false, notAsked: true }));
  });

  it("a row ends when nobody has asked for half a minute", async () => {
    const { asked, search, later } = site();
    for (let at = 0; at < 4; at += 1) await search();
    later(29);
    await search();
    later(31);
    for (let at = 0; at < 3; at += 1) await search();
    expect(asked).toEqual([0, 0, 0, 5, 34, 65, 65, 65]);
  });

  it("the pause has an end", async () => {
    const { asked, search } = site();
    for (let at = 0; at < 10; at += 1) await search();
    expect(asked.slice(5)).toEqual([30, 50, 70, 90, 110]);
  });

  it.each([202, 403, 429])(
    "after a %i nobody asks for five minutes, also not who waits already",
    async (status) => {
      const { asked, search, later } = site([200, status]);
      const pages = await Promise.all([search(), search(), search(), search()]);
      const away = { ok: false, status, notAsked: true };
      expect(pages).toEqual([{ ok: true, status: 200 }, { ok: false, status }, away, away]);
      later(299);
      expect(await search()).toEqual(away);
      expect(asked).toEqual([0, 0]);
      later(1);
      expect(await search()).toEqual({ ok: true, status: 200 });
    },
  );

  it("an answer that says nothing about the pace stops nobody", async () => {
    const { asked, search } = site([503, 200]);
    await search();
    await search();
    expect(asked).toHaveLength(2);
  });

  it("shows a wait on the screen of a chat, and ends it when the turn comes", async () => {
    const shown: string[] = [];
    Object.defineProperty(globalThis, WAIT_SHOWN, {
      configurable: true,
      value: (what: string) => {
        shown.push(what);
        return () => shown.push("end");
      },
    });
    const { search } = site();
    const first = search().then(() => shown.push("answer"));
    await first;
    expect(shown).toEqual(["waiting for the free web search", "end", "answer"]);
  });

  it("a call that is stopped returns at once, shows no wait any more, and its site is not asked", async () => {
    let waits = 0;
    Object.defineProperty(globalThis, WAIT_SHOWN, {
      configurable: true,
      value: () => {
        let over = false;
        waits += 1;
        return () => {
          if (!over) waits -= 1;
          over = true;
        };
      },
    });
    let wake = (): void => undefined;
    const turns = new FreeSearchTurns(
      () => 1_000_000,
      () => new Promise((resolve) => (wake = resolve)),
    );
    const asked: number[] = [];
    const search = (nth: number, stop?: AbortSignal): Promise<FreeSearchPage> =>
      turns.take(async () => {
        asked.push(nth);
        return { ok: true, status: 200 };
      }, stop);
    for (const nth of [1, 2, 3]) await search(nth);
    const [first, second] = [new AbortController(), new AbortController()];
    const sleeps = search(4, first.signal);
    const queued = search(5, second.signal);
    const last = search(6);
    await Promise.resolve();
    expect(waits).toBe(3);
    first.abort();
    second.abort();
    expect(await sleeps).toEqual({ ok: false, notAsked: true });
    expect(await queued).toEqual({ ok: false, notAsked: true });
    expect(waits).toBe(1);
    const awake = setInterval(() => wake(), 1);
    expect(await last).toEqual({ ok: true, status: 200 });
    clearInterval(awake);
    expect(asked).toEqual([1, 2, 3, 6]);
    expect(waits).toBe(0);
  });
});

const EMPTY = { AbstractText: "", AbstractURL: "", Heading: "", Results: [], RelatedTopics: [] };
const PAGE = '<a rel="nofollow" class="result__a" href="https://example.org/omega">Omega</a>';

/** The site behind the global `fetch`, as a program without a transport of its own reaches it. */
function reached(...statuses: number[]): string[] {
  const hosts: string[] = [];
  let pages = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    const { host } = new URL(url);
    hosts.push(host);
    if (host === "api.duckduckgo.com") return Response.json(EMPTY);
    pages += 1;
    return new Response(PAGE, { status: statuses[pages - 1] ?? 200 });
  });
  return hosts;
}
const CONTEXT = {} as ToolExecutionContext;

describe("web_search without a key", () => {
  it("takes turns across every tool of the process, and does not ask the results page again after a no", async () => {
    vi.resetModules();
    const { createDefaultWebSearchTool: fresh } = await import("./web-search-providers.js");
    const hosts = reached(202);
    const ask = async () =>
      (await fresh({ env: {} }).execute({ query: "omega" }, CONTEXT)) as JsonObject;
    const first = await ask();
    expect(first).toMatchObject({ ok: false, reason: "free_search_blocked" });
    expect(String(first.detail)).toContain("HTML HTTP 202)");
    const second = await ask();
    expect(second).toMatchObject({ ok: false, reason: "free_search_blocked" });
    expect(String(second.detail)).toContain("HTML HTTP 202, not asked again)");
    expect(hosts.filter((host) => host === "html.duckduckgo.com")).toHaveLength(1);
  });

  it("a waiting search ends with the call that is stopped", async () => {
    vi.resetModules();
    const { createDefaultWebSearchTool: fresh } = await import("./web-search-providers.js");
    let pages = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      if (new URL(url).host === "api.duckduckgo.com") return Response.json(EMPTY);
      pages += 1;
      return await new Promise<Response>(() => undefined);
    });
    const tool = fresh({ env: {} });
    void tool.execute({ query: "one" }, CONTEXT);
    await vi.waitFor(() => expect(pages).toBe(1));
    const stop = new AbortController();
    const second = tool.execute({ query: "two" }, { signal: stop.signal } as ToolExecutionContext);
    setTimeout(() => stop.abort(), 20);
    const answer = (await second) as JsonObject;
    expect(answer).toMatchObject({ ok: false, reason: "free_search_no_answer" });
    // Not the site's fault, and the model is not told that it was.
    expect(answer.error).toContain("too many searches wait");
    expect(answer.error).not.toContain("did not answer this machine");
    expect(pages).toBe(1);
  });

  it("leaves the pace to a program that brings its own transport", async () => {
    const asked: string[] = [];
    const port = createDuckDuckGoSearchPort({
      fetchImpl: async (url) => {
        asked.push(new URL(url).host);
        const html = url.includes("html.");
        return new Response(html ? PAGE : JSON.stringify(EMPTY), { status: html ? 202 : 200 });
      },
    });
    for (let at = 0; at < 6; at += 1)
      await expect(port.search("omega")).rejects.toThrow("HTML HTTP 202)");
    expect(asked).toHaveLength(12);
  });

  it("has time for the wait, and another provider keeps its limit", async () => {
    vi.useFakeTimers();
    const never = (id: string) =>
      createWebSearchTool({ id, search: () => new Promise(() => undefined) });
    const free = never("duckduckgo-instant-answer").execute({ query: "x" }, CONTEXT);
    const paid = never("paid").execute({ query: "x" }, CONTEXT);
    await vi.advanceTimersByTimeAsync(75_000);
    expect(await free).toMatchObject({
      error: "web_search failed: web_search timed out after 75000ms",
    });
    expect(await paid).toMatchObject({
      error: "web_search failed: web_search timed out after 30000ms",
    });
  });
});

describe("what the model reads when the free search gave no answer", () => {
  const answered = async (status: number): Promise<JsonObject> => {
    const fetchImpl = async (url: string) =>
      new Response(url.includes("html.") ? "" : JSON.stringify(EMPTY), {
        status: url.includes("html.") ? status : 200,
      });
    const tool = createDefaultWebSearchTool({
      env: { OMEGA_SEARCH_PROVIDER: "duckduckgo" },
      fetchImpl,
    });
    return (await tool.execute({ query: "average rent in berlin" }, CONTEXT)) as JsonObject;
  };

  it.each([
    [403, "free_search_refused"],
    [202, "free_search_blocked"],
    [429, "free_search_blocked"],
    [500, "free_search_no_answer"],
    [200, "free_search_no_answer"],
  ])(
    "HTTP %i: %s, the same plain words, and the numbers only beside them",
    async (status, reason) => {
      const result = await answered(status);
      expect(result).toMatchObject({ ok: false, reason });
      expect(result.error).toBe(
        "web_search failed: Web search did not run: the free search service did not answer this machine. " +
          "The web search does not work now: do not search again for this question, and do not guess addresses. " +
          "Open only a page that the person named or that you know to exist, or answer from what you know. " +
          "Say in the answer what you could not look up.",
      );
      expect(result.detail).toContain(`HTML HTTP ${status}`);
    },
  );
});
