// Reading one trace as a tree of runs: `client.traces.get(traceId)` lists the runs that carry the trace id, reads each
// one, and links a run to the run it was forked, replayed or copied from. The shape follows LangSmith's
// `read_run(..., load_child_runs=True)` (a run holding its child runs) and the lookup key is a trace id, as in Langfuse's
// `fetch_trace(trace_id)`.

import { RemoteAgentError } from "./errors.js";
import type { RemoteRun, RemoteRunList, RemoteSignalOptions } from "./types.js";

/** One run of a trace, with the run it came from and the runs that came from it. */
export interface RemoteTraceNode {
  /** The run as `runs.get()` answers it: its status, timing, output, steps and lineage. */
  readonly run: RemoteRun;
  /** The id of the run this one was forked, replayed or copied from; null for the first run. It can name a run that is not in the trace. */
  readonly parentId: string | null;
  /** The runs that came from this one, in the order they started. */
  readonly children: readonly RemoteTraceNode[];
}

/** Every run of one trace. */
export interface RemoteTrace {
  readonly traceId: string;
  /** The runs that did not come from another run of the trace, in the order they started: one, for a trace that was run once. */
  readonly roots: readonly RemoteTraceNode[];
  /** Every run of the trace, flat, in the order they started. */
  readonly nodes: readonly RemoteTraceNode[];
  /** Every run, each before the runs that came from it, siblings in the order they started. */
  walk(): Generator<RemoteTraceNode, void, undefined>;
}

/** Reads traces by id. */
export interface RemoteTraces {
  /**
   * Reads every run that carries `traceId` (all pages of `runs.list({ traceId })`, then each run by id) and answers them as
   * a tree. A trace id that no run carries raises a `RemoteAgentError` with status 404 and code `trace_not_found`; a refused
   * read (401, 403) raises the client's usual typed error.
   */
  get(traceId: string, options?: RemoteSignalOptions): Promise<RemoteTrace>;
}

interface Reads {
  readonly list: (options: { readonly traceId: string; readonly limit: number; readonly offset: number }, signal?: AbortSignal) => Promise<RemoteRunList>;
  readonly get: (runId: string, options?: RemoteSignalOptions) => Promise<RemoteRun>;
}

const PAGE = 100, PARALLEL = 8, MAX_RUNS = 10000;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const startOf = (run: RemoteRun): string => typeof run.startedAt === "string" ? run.startedAt : typeof run.createdAt === "string" ? run.createdAt : "";
const byStart = (a: RemoteTraceNodeBuild, b: RemoteTraceNodeBuild): number => {
  const left = startOf(a.run), right = startOf(b.run);
  return left < right ? -1 : left > right ? 1 : a.run.id < b.run.id ? -1 : a.run.id > b.run.id ? 1 : 0;
};

interface RemoteTraceNodeBuild { readonly run: RemoteRun; parentId: string | null; children: RemoteTraceNodeBuild[] }

function parentOf(run: RemoteRun): string | null {
  const lineage: unknown = Object.hasOwn(run, "lineage") ? run.lineage : undefined;
  const parent = isRecord(lineage) && Object.hasOwn(lineage, "parentRunId") ? lineage["parentRunId"] : undefined;
  return typeof parent === "string" && parent !== "" ? parent : null;
}

export function createTraces(reads: Reads): RemoteTraces {
  return {
    get: async (traceId, options = {}) => {
      if (typeof traceId !== "string" || traceId === "" || traceId.length > 256) {
        throw new RemoteAgentError(null, "invalid_request", "traceId is one non-empty trace id of at most 256 characters.");
      }
      const signal = isRecord(options) && Object.hasOwn(options, "signal") ? options["signal"] as AbortSignal | undefined : undefined;
      const read = signal === undefined ? {} : { signal };
      const ids: string[] = [];
      for (let offset = 0; ; ) {
        const page = await reads.list({ traceId, limit: PAGE, offset }, signal);
        const items: unknown = isRecord(page) && Object.hasOwn(page, "runs") ? page.runs : undefined;
        if (!Array.isArray(items)) {
          throw new RemoteAgentError(null, "invalid_response", `The run list for trace ${traceId} answered without a list of runs. Check that the URL is an Omega agent server.`);
        }
        for (const item of items as readonly unknown[]) if (isRecord(item) && typeof item["id"] === "string") ids.push(item["id"]);
        const next = Object.hasOwn(page, "nextOffset") ? page.nextOffset : null;
        if (next === null) break;
        if (!Number.isSafeInteger(next) || next <= offset || ids.length >= MAX_RUNS) {
          throw new RemoteAgentError(null, "invalid_response", `The run list for trace ${traceId} did not end. Check that the URL is an Omega agent server.`);
        }
        offset = next;
      }
      if (ids.length === 0) {
        throw new RemoteAgentError(404, "trace_not_found",
          `No run carries trace id ${traceId} on this server. Check the id (a run's traceId field, or runs.list()), and that the token can read the project the run was recorded into.`);
      }
      const runs = new Array<RemoteRun>(ids.length);
      let next = 0;
      const worker = async (): Promise<void> => {
        for (let index = next++; index < ids.length; index = next++) runs[index] = await reads.get(ids[index]!, read);
      };
      await Promise.all(Array.from({ length: Math.min(PARALLEL, ids.length) }, worker));
      return buildTrace(traceId, runs);
    }
  };
}

function buildTrace(traceId: string, runs: readonly RemoteRun[]): RemoteTrace {
  const nodes: RemoteTraceNodeBuild[] = runs.map((run) => ({ run, parentId: parentOf(run), children: [] }));
  nodes.sort(byStart);
  const byId = new Map(nodes.map((node) => [node.run.id, node] as const));
  // A parent chain that comes back to the run itself is cut there, so every run is reachable from a root.
  const loops = (node: RemoteTraceNodeBuild): boolean => {
    const seen = new Set<string>([node.run.id]);
    for (let at = node.parentId === null ? undefined : byId.get(node.parentId); at !== undefined; at = at.parentId === null ? undefined : byId.get(at.parentId)) {
      if (seen.has(at.run.id)) return at.run.id === node.run.id;
      seen.add(at.run.id);
    }
    return false;
  };
  const roots: RemoteTraceNodeBuild[] = [];
  for (const node of nodes) {
    const parent = node.parentId === null ? undefined : byId.get(node.parentId);
    if (parent === undefined || parent === node || loops(node)) roots.push(node);
    else parent.children.push(node);
  }
  roots.sort(byStart);
  function* walk(): Generator<RemoteTraceNode, void, undefined> {
    const stack = [...roots].reverse();
    for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
      yield node;
      for (let index = node.children.length - 1; index >= 0; index--) stack.push(node.children[index]!);
    }
  }
  return { traceId, roots, nodes, walk };
}
