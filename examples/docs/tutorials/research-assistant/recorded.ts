/**
 * Test plumbing for the research-assistant tutorial: a recorded web and a recorded model, with no key
 * and no network. Nothing here is shown on the page.
 *
 * `withRecordedWeb(run)` swaps `globalThis.fetch` for the length of `run`:
 * - a request to Brave's search API is answered from SEARCH_RESULTS, in Brave's own response format,
 *   so the real `web_search` tool and Brave port parse it;
 * - a request to OpenAI's Responses API is answered by `modelTurn(view)`, which reads what the model
 *   was shown (the system prompt and the tool results so far) and returns that turn's recorded reply,
 *   in OpenAI's wire format, so the real provider code parses it. Several agents run at once in a
 *   workflow superstep, so replies are chosen by content, not by the order requests arrive in;
 * - a request to DuckDuckGo, the keyless fallback when the environment has no search key, gets the
 *   HTTP 202 anti-bot reply DuckDuckGo gives many cloud and CI machines, so every keyless search fails;
 * - anything else fails the run.
 *
 * `RECORDED_WEB` is the `Web` the steps take: a Brave key in its environment, and a page reader built
 * with `createHttpWebFetchPort({ fetchImpl })` that serves PAGES through the real HTML-to-text code.
 */

import { AssertionError } from "node:assert";
import { createHttpWebFetchPort } from "@future-agi/omega-core";
import {
  isLoopbackHost,
  type ModelRequestView,
  type RecordedRequest,
  type ReplyOptions,
  type SseEvent,
  type ToolCallReply,
  vendorEndpoint,
  vendorReply,
  viewRequest,
  markTestFetch
} from "@future-agi/omega-core/testing";
import type { Web } from "./01-researcher.ts";

export const MODEL = "openai:gpt-6-luna";

// ---------------------------------------------------------------------------------------------
// The recorded web: what Brave answers for each query, and a copy of each page.
// ---------------------------------------------------------------------------------------------

export const WAL = "https://sqlite.org/wal.html";
export const BUSY = "https://sqlite.org/c3ref/busy_timeout.html";
export const LOCKING = "https://sqlite.org/lockingv3.html";
export const SKIP_LOCKED = "https://www.postgresql.org/docs/current/sql-select.html";

interface Hit {
  readonly title: string;
  readonly url: string;
  readonly description: string;
}

/** Brave results, keyed by the query the recorded model sends. */
export const SEARCH_RESULTS: Readonly<Record<string, readonly Hit[]>> = {
  "SQLite concurrent writers": [
    {
      title: "Write-Ahead Logging",
      url: WAL,
      description: "WAL provides more concurrency as readers do not block writers and a writer does not block readers."
    },
    {
      title: "File Locking And Concurrency In SQLite Version 3",
      url: LOCKING,
      description: "How SQLite uses locks on the database file to control concurrent access."
    }
  ],
  "SQLite busy timeout": [
    {
      title: "Set A Busy Timeout",
      url: BUSY,
      description: "This routine sets a busy handler that sleeps for a specified amount of time when a table is locked."
    }
  ],
  "Postgres job queue SKIP LOCKED": [
    {
      title: "PostgreSQL: Documentation: SELECT",
      url: SKIP_LOCKED,
      description: "With SKIP LOCKED, any selected rows that cannot be immediately locked are skipped."
    }
  ]
};

const page = (title: string, paragraphs: readonly string[]) =>
  `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1>` +
  paragraphs.map((text) => `<p>${text}</p>`).join("") +
  "</body></html>";

/** A recorded copy of each page the researchers read. */
export const PAGES: Readonly<Record<string, string>> = {
  [WAL]: page("Write-Ahead Logging", [
    "The default method by which SQLite implements atomic commit and rollback is a rollback journal. " +
      'Beginning with version 3.7.0 (2010-07-21), a new "Write-Ahead Log" option is available.',
    "WAL provides more concurrency as readers do not block writers and a writer does not block readers. " +
      "Reading and writing can proceed concurrently.",
    "Writers merely append new content to the end of the WAL file. Because writers do nothing that would " +
      "interfere with the actions of readers, writers and readers can run at the same time. However, since " +
      "there is only one WAL file, there can only be one writer at a time."
  ]),
  [BUSY]: page("Set A Busy Timeout", [
    "This routine sets a busy handler that sleeps for a specified amount of time when a table is locked. " +
      'The handler will sleep multiple times until at least "ms" milliseconds of sleeping have accumulated. ' +
      'After at least "ms" milliseconds of sleeping, the handler returns 0 which causes sqlite3_step() to ' +
      "return SQLITE_BUSY.",
    "Calling this routine with an argument less than or equal to zero turns off all busy handlers."
  ]),
  [SKIP_LOCKED]: page("SELECT", [
    "With SKIP LOCKED, any selected rows that cannot be immediately locked are skipped. Skipping locked rows " +
      "provides an inconsistent view of the data, so this is not suitable for general purpose work, but can " +
      "be used to avoid lock contention with multiple consumers accessing a queue-like table."
  ]),
  "https://blog.example.com/sqlite-queues": page("Why we run our queue on SQLite", [
    "SQLite retries a locked write for five seconds by default, so you never see a busy error."
  ])
};

/** The environment `web_search` reads: a Brave key, so the tool calls Brave (recorded here). */
export const RECORDED_ENV: Readonly<Record<string, string>> = { BRAVE_API_KEY: "placeholder-key" };

/**
 * A page reader over PAGES. The real `createHttpWebFetchPort` turns each recorded HTML page into
 * text. `reads` records every URL it was asked for, in order.
 */
export function recordedPages(reads: string[] = []) {
  return createHttpWebFetchPort({
    fetchImpl: async (url: string) => {
      reads.push(url);
      const html = PAGES[url];
      return html === undefined
        ? new Response("not found", { status: 404, headers: { "content-type": "text/plain" } })
        : new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    }
  });
}

/** The recorded web the tutorial's checkpoints run against. */
export function recordedWeb(reads: string[] = []): Web {
  return { env: { ...RECORDED_ENV }, pages: recordedPages(reads) };
}

// ---------------------------------------------------------------------------------------------
// The recorded model: one script per agent, chosen by the system prompt.
// ---------------------------------------------------------------------------------------------

export const QUESTION = "Can our job queue run on SQLite with four worker processes writing at the same time?";

type Turn = ReplyOptions | ((view: ModelRequestView) => ReplyOptions);

const calls = (...list: [string, Record<string, unknown>][]): ReplyOptions => ({
  toolCalls: list.map(([name, args], index): ToolCallReply => ({ id: `${name}_${index + 1}`, name, arguments: args }))
});
const say = (text: string): ReplyOptions => ({ text });

export const ANSWER_1 =
  "Not in parallel: SQLite runs one writer at a time, even in WAL mode, so the four workers take turns " +
  `on the write lock while readers keep reading (${WAL}). Give each worker a busy timeout, so a worker ` +
  `that finds the database locked sleeps and retries instead of failing at once (${BUSY}).`;

export const FINDING_WRITERS =
  `SQLite runs one writer at a time, even in WAL mode, where readers and the writer do not block each other (${WAL}).`;
export const FINDING_LOCKING =
  `A writer that finds the database locked sleeps and retries while a busy timeout lasts, then gets SQLITE_BUSY (${BUSY}).`;
export const FINDING_ALTERNATIVES =
  `Postgres lets several workers claim jobs at once: SELECT ... FOR UPDATE SKIP LOCKED skips rows another worker holds (${SKIP_LOCKED}).`;

export const CLAIMS = {
  oneWriter: {
    claim: "SQLite runs one writer at a time, even in WAL mode.",
    url: WAL,
    quote: "there can only be one writer at a time"
  },
  readersAndWriter: {
    claim: "In WAL mode, readers keep reading while a writer writes.",
    url: WAL,
    quote: "writers and readers can run at the same time"
  },
  busyHandler: {
    claim: "A busy timeout makes a blocked writer sleep and retry instead of failing at once.",
    url: BUSY,
    quote: "sets a busy handler that sleeps for a specified amount of time when a table is locked"
  },
  fiveSeconds: {
    claim: "SQLite retries a locked write for five seconds by default.",
    url: BUSY,
    quote: "retries a locked write for five seconds by default"
  }
} as const;

/** A verified claim as step 3 hands it on: the claim, then its source's URL. */
export const withSource = (claim: { readonly claim: string; readonly url: string }) => `${claim.claim} (${claim.url})`;

export const REVIEW =
  "REVIEW: Claims 1 to 3 answer the question: one writer at a time, readers unblocked, and a busy " +
  "timeout for workers that find the lock taken. Missing: how many writes per second one writer can " +
  "sustain, which decides whether four workers keep up.";

export const BRIEF =
  "No, not at the same time: SQLite runs one writer at a time, even in WAL mode, so the four workers " +
  `take turns while readers keep reading (${WAL}). Give every worker a busy timeout, so a worker that ` +
  `finds the lock taken sleeps and retries instead of failing (${BUSY}). The sources do not say how many ` +
  "writes per second one writer sustains; measure that before you move the queue.";

/** Each agent's turns, in order, keyed by a phrase of its system prompt. */
const SCRIPTS: readonly { readonly system: string; readonly offers?: string; readonly turns: readonly Turn[] }[] = [
  {
    system: "Cite the URL of every page you used",
    turns: [
      calls(["web_search", { query: "SQLite concurrent writers", count: 3 }], ["web_search", { query: "SQLite busy timeout", count: 3 }]),
      calls(["web_fetch", { url: WAL }], ["web_fetch", { url: BUSY }]),
      say(ANSWER_1)
    ]
  },
  {
    system: "How many processes can write to one SQLite database at the same time?",
    offers: "record_claim",
    turns: [
      calls(["web_search", { query: "SQLite concurrent writers", count: 3 }]),
      calls(["web_fetch", { url: WAL }]),
      calls(["record_claim", CLAIMS.oneWriter], ["record_claim", CLAIMS.readersAndWriter]),
      say(FINDING_WRITERS)
    ]
  },
  {
    system: "How many processes can write to one SQLite database at the same time?",
    turns: [
      calls(["web_search", { query: "SQLite concurrent writers", count: 3 }]),
      calls(["web_fetch", { url: WAL }]),
      say(FINDING_WRITERS)
    ]
  },
  {
    system: "What happens to a SQLite writer that finds the database locked?",
    offers: "record_claim",
    turns: [
      calls(["web_search", { query: "SQLite busy timeout", count: 3 }]),
      calls(["web_fetch", { url: BUSY }]),
      calls(["record_claim", CLAIMS.busyHandler], ["record_claim", CLAIMS.fiveSeconds]),
      say(FINDING_LOCKING)
    ]
  },
  {
    system: "What happens to a SQLite writer that finds the database locked?",
    turns: [
      calls(["web_search", { query: "SQLite busy timeout", count: 3 }]),
      calls(["web_fetch", { url: BUSY }]),
      say(FINDING_LOCKING)
    ]
  },
  {
    system: "Which databases let several workers claim jobs at the same time?",
    turns: [
      calls(["web_search", { query: "Postgres job queue SKIP LOCKED", count: 3 }]),
      calls(["web_fetch", { url: SKIP_LOCKED }]),
      say(FINDING_ALTERNATIVES)
    ]
  },
  { system: "Complete subtask review:", turns: [say(REVIEW)] },
  { system: "Complete subtask brief:", turns: [say(BRIEF)] }
];

/** The recorded reply to one model request, from the agent's script and how far it has got. */
export function modelTurn(view: ModelRequestView): ReplyOptions {
  const script = SCRIPTS.find(
    (candidate) =>
      view.system.includes(candidate.system) && (candidate.offers === undefined || view.tools.includes(candidate.offers))
  );
  if (script === undefined) throw new Error(`No recorded turns for the system prompt: ${view.system.slice(0, 100)}`);
  let answered = 0;
  for (const turn of script.turns) {
    const reply = typeof turn === "function" ? turn(view) : turn;
    if (answered === view.toolResults.length) return reply;
    answered += reply.toolCalls?.length ?? 0;
  }
  throw new Error(`The script for "${script.system}" has no turn after ${view.toolResults.length} tool result(s).`);
}

// ---------------------------------------------------------------------------------------------
// The fetch swap.
// ---------------------------------------------------------------------------------------------

export interface SearchRequest {
  readonly query: string;
  readonly count: string | null;
  readonly key: string | null;
}

export interface RecordedRun<T> {
  readonly result: T;
  /** Every model request, in the order it arrived. */
  readonly requests: readonly RecordedRequest[];
  /** Every Brave search, in the order it arrived. */
  readonly searches: readonly SearchRequest[];
  /** The most Brave searches that were in flight at the same moment. */
  readonly maxSearchesInFlight: number;
}

function eventStream(events: readonly SseEvent[]): string {
  return events
    .map((e) => `${e.event !== undefined ? `event: ${e.event}\n` : ""}data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`)
    .join("");
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Run `run` against the recorded web and model. `answer` replaces `modelTurn` for a test that needs
 * other replies. Fails when a request goes anywhere else, or when no reply fits a request.
 */
export async function withRecordedWeb<T>(
  run: () => Promise<T>,
  answer: (view: ModelRequestView) => ReplyOptions = modelTurn
): Promise<RecordedRun<T>> {
  const model = new URL(vendorEndpoint(MODEL).url);
  const requests: RecordedRequest[] = [];
  const searches: SearchRequest[] = [];
  const failures: string[] = [];
  let inFlight = 0;
  let maxSearchesInFlight = 0;
  const previous = globalThis.fetch;

  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (isLoopbackHost(url.hostname)) return previous(input, init);
    if (url.host === "api.search.brave.com") {
      const query = url.searchParams.get("q") ?? "";
      const key = new Headers(init?.headers).get("x-subscription-token");
      searches.push({ query, count: url.searchParams.get("count"), key: key === null ? null : "<key>" });
      inFlight += 1;
      maxSearchesInFlight = Math.max(maxSearchesInFlight, inFlight);
      await delay(20);
      inFlight -= 1;
      const hits = SEARCH_RESULTS[query] ?? [];
      return new Response(JSON.stringify({ web: { results: hits } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.host === "api.duckduckgo.com" || url.host === "html.duckduckgo.com") {
      searches.push({ query: url.searchParams.get("q") ?? "", count: null, key: null });
      return new Response("", { status: 202 });
    }
    if (url.origin + url.pathname !== model.origin + model.pathname) {
      failures.push(`a request went to ${url.href}`);
      throw new AssertionError({ message: `Recorded web: ${failures.at(-1)}` });
    }
    const raw = typeof init?.body === "string" ? init.body : "";
    const body = (raw.length > 0 ? JSON.parse(raw) : {}) as Record<string, unknown>;
    const view = viewRequest(url.href, body);
    requests.push({ method: "POST", url: url.href, headers: {}, body, view });
    let reply: ReplyOptions;
    try {
      reply = answer(view);
    } catch (error) {
      failures.push((error as Error).message);
      throw error;
    }
    const response = vendorReply(MODEL, { id: String(requests.length).padStart(2, "0"), ...reply });
    return view.stream
      ? new Response(eventStream(response.sse ?? []), { status: 200, headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify(response.json), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);

  let result: T;
  try {
    result = await run();
  } finally {
    globalThis.fetch = previous;
  }
  if (failures.length > 0) throw new AssertionError({ message: `Recorded web failed:\n- ${failures.join("\n- ")}` });
  return { result, requests, searches, maxSearchesInFlight };
}
