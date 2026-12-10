// @omega/sdk/langgraph: the client for code written against `@langchain/langgraph-sdk` 1.17. It is the `Client` of the package
// root with one difference, the answer of two thread reads: `threads.search` answers a real array of threads and
// `threads.getHistory` a real array of ThreadState items, as `ThreadsClient.search` and `ThreadsClient.getHistory` do in
// langgraph-sdk (`Promise<Thread[]>` and `Promise<ThreadState[]>`). The client of `connect()` and the root `Client` answer the
// page those reads have always answered (`threads`, `total`, `nextOffset`; `order`, `items`, `before`).

import type { JsonObject } from "@omega/core";
import { connectFromOptions } from "../remote/client.js";
import type {
  ClientOptions, RemoteAgentClient, RemoteHistoryOptions, RemoteStateField, RemoteThread, RemoteThreadHistoryState,
  RemoteThreadSearchField, RemoteThreadSearchQuery, RemoteThreadSelected, RemoteThreads
} from "../remote/types.js";

/**
 * `threads` of the LangGraph-compatible client: every member of `RemoteAgentClient["threads"]`, with `search` and `getHistory`
 * answering lists.
 */
export interface LangGraphThreads<S extends JsonObject = JsonObject> extends Omit<RemoteThreads<S>, "search" | "getHistory"> {
  /**
   * LangGraph's thread search (`ThreadsClient.search`, `Promise<Thread[]>`): a real array of the threads of the page, in the page's
   * order. `Array.isArray` is true and its JSON is the list. The page's `total` and `nextOffset` are not in the answer: page with
   * `offset`, as langgraph-sdk callers do, and read the count with `count`. `RemoteAgentClient["threads"].search` answers the page.
   */
  search(query: RemoteThreadSearchQuery & { readonly select: readonly RemoteThreadSearchField[] }): Promise<RemoteThreadSelected[]>;
  search(query?: RemoteThreadSearchQuery): Promise<RemoteThread[]>;
  /**
   * LangGraph's thread history (`ThreadsClient.getHistory`, `Promise<ThreadState[]>`): a real array of ThreadState items, newest
   * first (see `RemoteThreadHistoryState`); the next older page starts at the last item's `checkpoint.checkpoint_id`.
   * `select` keeps only the named fields of each item, `values.<key>` one key of `values`. Checkpoint ids are the server's, on a bridged
   * Python graph's thread too, and a checkpoint of the answer round-trips as the `before` of `getHistory` or the checkpoint of `getState`; `getHistory({ checkpoint })` is
   * refused by the server (400 `invalid_request`) on a thread of a LangGraph bridge entry. Run records and the `events`, `checkpoints` and `debug` streams of this client leave
   * Omega's bridge bookkeeping and LangGraph's own checkpoint ids out too.
   */
  getHistory(threadId: string, options: RemoteHistoryOptions & { readonly select: readonly RemoteStateField[] }): Promise<Array<Partial<RemoteThreadHistoryState<S>>>>;
  getHistory(threadId: string, options?: RemoteHistoryOptions): Promise<Array<RemoteThreadHistoryState<S>>>;
}

/** The client of `connect()` with `threads` of the LangGraph-compatible client. */
export interface LangGraphAgentClient<S extends JsonObject = JsonObject> extends Omit<RemoteAgentClient<S>, "threads"> {
  readonly threads: LangGraphThreads<S>;
}

/**
 * The LangGraph-style constructor, `new Client({ apiUrl, apiKey, defaultHeaders, timeoutMs, callerOptions: { fetch } })`, as the
 * root `Client` takes it; construction sends no request. Everything but `threads.search` and `threads.getHistory` is the root
 * client's, unchanged.
 * @throws RemoteAgentError `invalid_request` when `apiUrl` is missing or empty, or a setting has the wrong shape.
 */
export class Client<S extends JsonObject = JsonObject> implements LangGraphAgentClient<S> {
  readonly url: LangGraphAgentClient<S>["url"];
  readonly info: LangGraphAgentClient<S>["info"];
  readonly entries: LangGraphAgentClient<S>["entries"];
  readonly graph: LangGraphAgentClient<S>["graph"];
  readonly schemas: LangGraphAgentClient<S>["schemas"];
  readonly listModels: LangGraphAgentClient<S>["listModels"];
  readonly assistants: LangGraphAgentClient<S>["assistants"];
  readonly evaluators: LangGraphAgentClient<S>["evaluators"];
  readonly datasets: LangGraphAgentClient<S>["datasets"];
  readonly prompts: LangGraphAgentClient<S>["prompts"];
  /** Threads; `search` and `getHistory` answer arrays. */
  readonly threads: LangGraphThreads<S>;
  readonly runs: LangGraphAgentClient<S>["runs"];
  readonly traces: LangGraphAgentClient<S>["traces"];
  readonly interrupts: LangGraphAgentClient<S>["interrupts"];
  readonly receipts: LangGraphAgentClient<S>["receipts"];
  readonly experiments: LangGraphAgentClient<S>["experiments"];
  readonly crons: LangGraphAgentClient<S>["crons"];
  readonly store: LangGraphAgentClient<S>["store"];
  readonly fleet: LangGraphAgentClient<S>["fleet"];
  readonly memory: LangGraphAgentClient<S>["memory"];
  readonly request: LangGraphAgentClient<S>["request"];

  constructor(options: ClientOptions) {
    const client = connectFromOptions<S>(options, true) as unknown as LangGraphAgentClient<S>;
    this.url = client.url;
    this.info = client.info;
    this.entries = client.entries;
    this.graph = client.graph;
    this.schemas = client.schemas;
    this.listModels = client.listModels;
    this.assistants = client.assistants;
    this.evaluators = client.evaluators;
    this.experiments = client.experiments;
    this.datasets = client.datasets;
    this.prompts = client.prompts;
    this.threads = client.threads;
    this.runs = client.runs;
    this.traces = client.traces;
    this.interrupts = client.interrupts;
    this.receipts = client.receipts;
    this.crons = client.crons;
    this.store = client.store;
    this.fleet = client.fleet;
    this.memory = client.memory;
    this.request = client.request;
  }
}
