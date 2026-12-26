// WIDE RESEARCH — fan out N sub-workers over a list of similar items, bounded, with per-item error capture and
// an aggregated report. The wide-research primitive (research 50 companies, analyze 100 products) done
// the governed way: a pure, deterministic orchestrator ({@link runWideResearch}) that NEVER throws on a single
// item's failure — it captures it — so a 100-item sweep returns a complete report, not a first-error abort.
//
// The orchestrator is model-agnostic: the caller supplies a per-item async `worker`. {@link createModelWideResearchWorker}
// is the ready-made worker that runs one model call per item (BYO provider — Vertex Gemini or any ModelProvider).
//
// BOUNDS ARE SINGLE-SOURCED: the concurrency default and ceiling come from the ONE fan-out contract
// (`fan-out-limits.ts`), not a local number — a schema or receipt that advertised a width the governed
// surfaces beneath cannot run is exactly the defect that contract exists to prevent.

import { OMEGA_FAN_OUT_DEFAULT_CONCURRENCY, OMEGA_FAN_OUT_MAX_CONCURRENCY } from "../../fan-out-limits.js";
import { groundCitations, normalizeCitationUrl, type CitationGroundingSummary, type FetchLedger, type GroundCitationsOptions } from "../../research-grounding.js";
import type { AgentSpec, ContentPart, JsonValue, ModelProvider, ToolDefinition } from "../../types.js"; import { withBuiltInToolIdentity } from "../../built-in-tool-identity.js";

/** A per-item worker: turn one item into a result (or throw — the orchestrator captures it). */
export type WideResearchWorker<T, R> = (item: T, index: number) => Promise<R>;

export interface WideResearchItemResult<T, R> {
  readonly item: T;
  readonly index: number;
  readonly ok: boolean;
  readonly output?: R;
  readonly error?: string;
  /** Present when the sweep ran with `grounding`: this item's citation numbers. */
  readonly citationGrounding?: CitationGroundingSummary;
}

export interface WideResearchReport<T, R> {
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  /** Results in the SAME order as the input items (a failed item keeps its slot with `ok:false`). */
  readonly results: readonly WideResearchItemResult<T, R>[];
  /** Present when the sweep ran with `grounding`: citation numbers summed over every item that returned text. */
  readonly citationGrounding?: CitationGroundingSummary;
}

/**
 * Max items one `wide_research` call accepts. We cap at 100 rather than unbounded ~250-wide sweeps, and
 * the reasoning is concrete rather than conservative:
 *  - BUDGET: every item is ONE real model call drawing from the same task-wide envelope as everything
 *    else in the task — the managed agent loop's shared model-attempt gate (default 16 calls across
 *    root AND nested lanes) and the hard spend ledger. Those meters refuse per item honestly when they
 *    run out (the item resolves `ok:false`, the sweep still completes); the cap exists so one tool
 *    call cannot even ASK to monopolize many tasks' worth of envelope.
 *  - WALL-CLOCK: at the contract's default concurrency (4) a 100-item sweep is 25 sequential waves —
 *    minutes inside one tool call, still within per-task deadlines. 250 items would be 63 waves and
 *    past the managed per-subtask deadline before a budget meter even spoke.
 * An embedder with a deliberately wider envelope passes `maxItems`; an over-cap call fails loudly and
 * tells the model to batch — it is never silently truncated (a truncated sweep would report research
 * the model never got).
 */
export const OMEGA_WIDE_RESEARCH_MAX_ITEMS = 100;

function clampConcurrency(value: number | undefined): number {
  const n = value ?? OMEGA_FAN_OUT_DEFAULT_CONCURRENCY;
  if (!Number.isFinite(n)) {
    return OMEGA_FAN_OUT_DEFAULT_CONCURRENCY;
  }
  return Math.max(1, Math.min(OMEGA_FAN_OUT_MAX_CONCURRENCY, Math.floor(n)));
}

/** The first of two optional signals to fire; one alone passes through untouched. */
function combinedSignal(first: AbortSignal | undefined, second: AbortSignal | undefined): AbortSignal | undefined {
  if (first === undefined) return second;
  if (second === undefined || second === first) return first;
  return AbortSignal.any([first, second]);
}

/**
 * PURE orchestration: run every item through `worker` with BOUNDED concurrency, preserving input order, capturing
 * each item's success/failure. Resolves once all items settle; it never rejects (a worker throw becomes `ok:false`).
 * A pre-aborted `signal` short-circuits remaining items (their slots resolve as aborted failures).
 */
export async function runWideResearch<T, R>(input: {
  readonly items: readonly T[];
  readonly worker: WideResearchWorker<T, R>;
  readonly concurrency?: number;
  readonly signal?: AbortSignal;
  /** Fired as each item settles (for streaming progress). Never throws into the orchestrator. */
  readonly onItemDone?: (result: WideResearchItemResult<T, R>) => void;
  /**
   * Check every text output's citations against the pages the sweep really fetched (build `ledger` with
   * `recordingWebFetchPort`). Unfetched citations are flagged (default) or dropped in the returned output, and
   * the report carries the numbers.
   */
  readonly grounding?: { readonly ledger: FetchLedger } & GroundCitationsOptions;
}): Promise<WideResearchReport<T, R>> {
  const { items, worker, signal, onItemDone } = input;
  const results = new Array<WideResearchItemResult<T, R>>(items.length);
  let cursor = 0;

  const runOne = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) {
        return;
      }
      const item = items[index] as T;
      let result: WideResearchItemResult<T, R>;
      if (signal?.aborted === true) {
        result = { item, index, ok: false, error: "aborted" };
      } else {
        try {
          result = { item, index, ok: true, output: await worker(item, index) };
        } catch (error) {
          result = { item, index, ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }
      results[index] = result;
      try {
        onItemDone?.(result);
      } catch {
        // a progress callback must never break the sweep
      }
    }
  };

  const lanes = Math.min(clampConcurrency(input.concurrency), Math.max(1, items.length));
  await Promise.all(Array.from({ length: lanes }, () => runOne()));

  const succeeded = results.reduce((n, r) => (r.ok ? n + 1 : n), 0);
  const base = { total: items.length, succeeded, failed: items.length - succeeded };
  if (input.grounding === undefined) {
    return { ...base, results };
  }
  const { ledger, ...groundOptions } = input.grounding;
  const checked: WideResearchItemResult<T, R>[] = [];
  const summaries: CitationGroundingSummary[] = [];
  const urls = new Map<string, boolean>(); // normalized url -> fetched, across every item
  for (const r of results) {
    if (!r.ok || typeof r.output !== "string") {
      checked.push(r);
      continue;
    }
    const grounded = await groundCitations(r.output, ledger, groundOptions);
    summaries.push(grounded.summary);
    for (const c of grounded.citations) urls.set(normalizeCitationUrl(c.url), c.fetched || urls.get(normalizeCitationUrl(c.url)) === true);
    checked.push({ ...r, output: grounded.report as unknown as R, citationGrounding: grounded.summary });
  }
  return { ...base, results: checked, citationGrounding: { ...mergeGroundingSummaries(summaries), uniqueUrls: urls.size, fetchedUrls: [...urls.values()].filter(Boolean).length } };
}

function mergeGroundingSummaries(all: readonly CitationGroundingSummary[]): CitationGroundingSummary {
  const sum = (pick: (s: CitationGroundingSummary) => number) => all.reduce((n, s) => n + pick(s), 0);
  const citations = sum((s) => s.citations);
  const supported = sum((s) => s.supported);
  const partial = sum((s) => s.partial);
  const unfetchedCitations = sum((s) => s.unfetchedCitations);
  const rate = (x: number) => (citations === 0 ? 1 : Math.round((x / citations) * 1000) / 1000);
  return {
    citations,
    uniqueUrls: sum((s) => s.uniqueUrls),
    fetchedUrls: sum((s) => s.fetchedUrls),
    unfetchedUrls: [...new Set(all.flatMap((s) => s.unfetchedUrls))],
    unfetchedCitations,
    supported,
    partial,
    unsupported: sum((s) => s.unsupported),
    supportRate: rate(supported),
    looseSupportRate: rate(supported + partial),
    fetchedRate: rate(citations - unfetchedCitations),
    judgeCalls: sum((s) => s.judgeCalls)
  };
}

/** Extract plain text from a `string | ContentPart[]` model content value. */
export function textOfContent(content: string | ContentPart[]): string {
  if (typeof content === "string") {
    return content;
  }
  return content
    .map((part) => (typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
    .join("")
    .trim();
}

/** A tool-free research call supplied no text; the sweep records this item as failed, never successful. */
export class WideResearchNoOutputError extends Error {
  readonly code = "OMEGA_WIDE_RESEARCH_NO_OUTPUT" as const;
  readonly stage = "wide-research" as const;

  constructor() {
    super("The wide research worker returned no visible text; retry or record an invalid item.");
    this.name = "WideResearchNoOutputError";
  }
}

/**
 * A ready-made {@link WideResearchWorker} that runs ONE model call per item: it prompts `provider` with the shared
 * `instruction` plus the item, and returns the model's text. BYO provider (house Gemini or any ModelProvider).
 * Empty output throws {@link WideResearchNoOutputError}; the sweep retains its slot as `ok:false`.
 */
export function createModelWideResearchWorker(input: {
  readonly provider: ModelProvider;
  readonly agent: AgentSpec;
  readonly instruction: string;
  readonly signal?: AbortSignal;
}): WideResearchWorker<string, string> {
  return async (item: string): Promise<string> => {
    const response = await input.provider.generate({
      agent: input.agent,
      messages: [{ role: "user", content: `${input.instruction}\n\nItem: ${item}` }],
      tools: [],
      modalities: ["text"],
      ...(input.signal !== undefined ? { signal: input.signal } : {})
    });
    const text = response.content == null ? "" : textOfContent(response.content);
    if (text.trim().length === 0) throw new WideResearchNoOutputError();
    return text;
  };
}

/** The worker identity stamped on per-item model calls when the caller does not supply one. */
export const OMEGA_WIDE_RESEARCH_WORKER_AGENT_ID = "omega-wide-research-worker";

const DEFAULT_WORKER_INSTRUCTIONS =
  "You are one bounded sub-query lane of a wide_research fan-out. Answer ONLY the single item you are " +
  "given: concrete, self-contained, and honest about uncertainty. You have no tools — never claim that " +
  "a file, shell, browser, search, or any other external action happened.";

/**
 * What the report begins with, for the model that reads it: its workers have no tools, so whatever source one of them names
 * is a memory. Without this sentence the answer to the person has listed such sources as if somebody had read them.
 */
const NOTHING_LOOKED_UP =
  "Nothing was looked up: no page was opened. Do not name sources as if they had been read. " +
  "Where an item says what it is not sure of, say it too.";

/**
 * A `wide_research` TOOL a managed agent can call: given `items` + an `instruction`, fan out one model call per
 * item (bounded) and return the aggregated report. This is how an agent delegates "do X for each of these 50
 * things" in a single, governed step instead of a serial loop.
 *
 * FAIL-CLOSED at construction: without a real model route there is no honest report to give, so a missing
 * provider is a TypeError here — never a fabricated sweep at execution time.
 *
 * The provider SHOULD be the caller's task-scoped route (the managed executor's bounded provider or an
 * equivalent budgeted route): every per-item call then reserves and settles against the SAME task-wide
 * model-call/spend meters as the root loop and society lanes, and a meter that runs out mid-sweep fails
 * the remaining items honestly (`ok:false` per item) instead of aborting or pretending.
 */
export function createWideResearchTool(input: {
  readonly provider: ModelProvider;
  /** Worker identity for per-item calls. Default: a focused no-tools lane spec routed at `provider`. */
  readonly agent?: AgentSpec;
  /** Max items accepted in one call (protects against a runaway fan-out). Default {@link OMEGA_WIDE_RESEARCH_MAX_ITEMS}. */
  readonly maxItems?: number;
  /** Default width when the call does not pass `concurrency`. Default {@link OMEGA_FAN_OUT_DEFAULT_CONCURRENCY}. */
  readonly defaultConcurrency?: number;
  /** Cancellation/deadline signal fanned out to every per-item call (the managed mount passes the task-scoped one). */
  readonly signal?: AbortSignal;
}): ToolDefinition {
  const provider = input.provider;
  if (provider === undefined || provider === null || typeof provider.generate !== "function") {
    throw new TypeError(
      "createWideResearchTool requires a ModelProvider with a generate method: with no model route the " +
      "tool could only fabricate its report, so it is refused at construction."
    );
  }
  const maxItems = input.maxItems ?? OMEGA_WIDE_RESEARCH_MAX_ITEMS;
  const defaultConcurrency = clampConcurrency(input.defaultConcurrency);
  const agent: AgentSpec = input.agent ?? {
    id: OMEGA_WIDE_RESEARCH_WORKER_AGENT_ID,
    name: "Wide Research Worker",
    instructions: DEFAULT_WORKER_INSTRUCTIONS,
    model: provider.id
  };
  return {
    name: "wide_research" as ToolDefinition["name"],
    description:
      "Ask the same question about each item of a list, one separate model call per item in parallel, and return one " +
      "report. Each item is answered only from what the model already knows: nothing is looked up, no search, no web " +
      "page, no file. For research on the web use web_search and web_fetch, or helpers that have them. Every item is " +
      "one real model call against the task's shared model budget; a failed item is reported per item and never aborts " +
      "the sweep.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        items: { type: "array", items: { type: "string" }, description: `The items to process, one sub-query each (at most ${maxItems} per call).` },
        instruction: { type: "string", description: "What to do for EACH item (the item text is appended)." },
        concurrency: { type: "number", description: `Max parallel sub-queries (1-${OMEGA_FAN_OUT_MAX_CONCURRENCY}). Default ${defaultConcurrency}.` }
      },
      required: ["items", "instruction"]
    },
    annotations: withBuiltInToolIdentity("wide_research", {
      title: "Wide research",
      // No workspace mutation — but openWorld: the tool egresses to the configured model provider on the
      // task's bill. The open-world flag ALSO keeps a model-calling fan-out out of governed read-only
      // member lanes even if its name were ever added to a read-only allowlist.
      readOnly: true,
      destructive: false,
      idempotent: false,
      openWorld: true,
      risk: "medium"
    }),
    execute: async (rawInput, context): Promise<JsonValue> => {
      const arg = rawInput as { items?: unknown; instruction?: unknown; concurrency?: unknown };
      const items = (Array.isArray(arg.items) ? arg.items : []).filter((x): x is string => typeof x === "string");
      const instruction = typeof arg.instruction === "string" ? arg.instruction : "";
      if (items.length === 0 || instruction.trim().length === 0) {
        return { error: "wide_research needs a non-empty `items` array and an `instruction`." };
      }
      if (items.length > maxItems) {
        return {
          error:
            `wide_research accepts at most ${maxItems} items per call (got ${items.length}). ` +
            `Split the work into batches of ${maxItems} or fewer and call it once per batch.`
        };
      }
      // Cancellation rides BOTH the construction-time signal (the managed mount passes its task-scoped
      // one) and the calling run's own signal (an interactive Esc), whichever fires first.
      const signal = combinedSignal(input.signal, context?.signal);
      const worker = createModelWideResearchWorker({
        provider,
        agent,
        instruction,
        ...(signal !== undefined ? { signal } : {})
      });
      const concurrency = clampConcurrency(typeof arg.concurrency === "number" ? arg.concurrency : defaultConcurrency);
      const report = await runWideResearch({
        items,
        worker,
        concurrency,
        ...(signal !== undefined ? { signal } : {})
      });
      return {
        note: NOTHING_LOOKED_UP,
        total: report.total,
        succeeded: report.succeeded,
        failed: report.failed,
        // The receipt states the REAL width the sweep ran at, never the requested one.
        concurrency,
        results: report.results.map((r) => ({ item: r.item, ok: r.ok, ...(r.ok ? { output: r.output ?? "" } : { error: r.error ?? "failed" }) }))
      };
    }
  };
}
