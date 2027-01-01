// The recorded OpenAI turns the document Q&A steps run against in CI: no key, no network.
// A reply that cites a chunk has to copy the chunk's id, which each run creates afresh, so such a
// turn is computed from what the model was shown on that request. The provider still parses real
// Responses API bytes, and the replay still checks every request.
import { MODELS } from "../../_shared/models.ts";
import {
  installReplayFetch,
  type ModelRequestView,
  type RecordedRequest,
  type ReplayExchange,
  type ReplayHandle,
  replyExchange,
  type ReplyOptions,
  vendorEndpoint,
  vendorReply
} from "@future-agi/omega-core/testing";

/** A recorded turn, or one computed from the request it answers. */
export type Turn = ReplayExchange | ((view: ModelRequestView) => ReplyOptions);

/** Run `run` against `turns` in order; a function turn reads the request it answers. */
export async function withTurns<T>(
  turns: readonly Turn[],
  run: () => Promise<T>
): Promise<{ readonly result: T; readonly requests: readonly RecordedRequest[] }> {
  let handle: ReplayHandle | undefined;
  const exchanges = turns.map((entry, index): ReplayExchange => {
    if (typeof entry !== "function") return entry;
    return {
      request: { method: "POST", url: vendorEndpoint(MODELS.openai).url },
      // Read when the request arrives: the replay records it before it answers.
      get response() {
        const view = handle!.requests.at(-1)!.view;
        return vendorReply(MODELS.openai, { id: `computed-${index}`, ...entry(view) });
      }
    };
  });
  handle = installReplayFetch({ exchanges });
  let result: T;
  try {
    result = await run();
  } catch (error) {
    handle.restore();
    if (handle.failures.length > 0) handle.assertDone();
    throw error;
  }
  handle.restore();
  handle.assertDone();
  return { result, requests: handle.requests };
}

/** The bullets of the system prompt's memory context: each chunk's tag and its line. */
export function recalled(system: string): { tag: string; text: string }[] {
  return system
    .split(/\n(?=- \[mem:)/)
    .filter((chunk) => chunk.startsWith("- [mem:"))
    .map((chunk) => ({ tag: /^- \[(mem:[^\]]+)\]/.exec(chunk)?.[1] ?? "", text: chunk }));
}

export const NOT_ANSWERED = "The documents I was given do not answer that.";

/**
 * The memory selection call. When more chunks match the question than `topK: 3` keeps, the agent's
 * recall first asks the model which to keep, naming the candidates m1, m2, ... in the order recall
 * ranked them. This reply keeps the first three, so the answer is shown the chunks ranked highest.
 */
export const KEEP_TOP_THREE = replyExchange(MODELS.openai, { id: "keep", text: "[m1]\n[m2]\n[m3]" }, {
  userIncludes: ["Choose the 3 memories most useful for answering the question."]
});

/** What a careful model answers: the sentence that matches `rule`, then its chunk's tag. */
export function quote(rule: RegExp): (view: ModelRequestView) => ReplyOptions {
  return (view) => {
    for (const entry of recalled(view.system)) {
      const sentence = rule.exec(entry.text)?.[0];
      if (sentence !== undefined) return { text: `${sentence} [${entry.tag}]` };
    }
    return { text: NOT_ANSWERED };
  };
}

export const EXPENSE_RULE = /Expenses over \$500 need [^.]+\./;
export const OUT_OF_HOURS = /Out of hours, call [^\n]+?\d\./;
export const TRAVEL_RULE = /Book all travel [^.]+\./;

/** What a careful model answers when it was shown a chunk that matches `fact`: `text`, then that chunk's tag. */
export function answerFrom(fact: RegExp, text: string): (view: ModelRequestView) => ReplyOptions {
  return (view) => {
    const entry = recalled(view.system).find((candidate) => fact.test(candidate.text));
    return { text: entry === undefined ? NOT_ANSWERED : `${text} [${entry.tag}]` };
  };
}

/** Step 6: the Oslo row of the office list, put in a sentence. */
export const OSLO_ROW = /city: Oslo(?:\\n|\n)wifi_network: acme-north/;
export const OSLO_ANSWER = "In the Oslo office, join the acme-north wifi network.";

/** Step 4: two searches in one turn, then an answer that cites what they returned. */
export const SEARCHES = [
  { id: "call_wifi", name: "search_documents", arguments: { query: "Oslo office wifi network" } },
  { id: "call_travel", name: "search_documents", arguments: { query: "how early to book travel" } }
];
export const SEARCH_ANSWER =
  "In Oslo, join the acme-north network [offices.csv, offices row 2]. Book travel at least 14 days " +
  "ahead through the travel desk [handbook.md, Travel].";

export const SEARCH_TURNS: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "s1", toolCalls: SEARCHES }, { tools: ["search_documents"] }),
  replyExchange(MODELS.openai, { id: "s2", text: SEARCH_ANSWER }, {
    toolResultIncludes: ['"source":"offices.csv, offices row 2"', '"source":"handbook.md, Travel"']
  })
];
