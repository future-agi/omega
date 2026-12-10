// The recorded OpenAI turns the agent how-tos in this directory run against: no key, no network.
// A reply that cites a memory has to copy a record id the run itself creates, so
// `withComputedReply` builds that one turn from the system prompt the model was actually sent. The
// provider still parses real Responses API bytes, and the replay still checks the request.
import {
  installReplayFetch,
  type RecordedRequest,
  type ReplayExchange,
  type ReplayHandle,
  replyExchange,
  vendorReply
} from "@omega/core/testing";
import { MODELS } from "../../../_shared/models.ts";

/** One recalled record of a memory context: its `mem:<id>` tag and the text of its bullet. */
export interface RecalledEntry {
  readonly tag: string;
  readonly text: string;
}

/** The bullets of the "Memory context" block in a system prompt, one per recalled record. */
export function recalledEntries(system: string): RecalledEntry[] {
  return system
    .split(/\n(?=- \[mem:)/)
    .filter((chunk) => chunk.startsWith("- [mem:"))
    .map((chunk) => ({ tag: /^- \[(mem:[^\]]+)\]/.exec(chunk)?.[1] ?? "", text: chunk }));
}

/** What a careful model answers to the expense question: the rule, then the tag of its chunk. */
export function quoteExpenseRule(system: string): string {
  const entry = recalledEntries(system).find((item) => item.text.includes("over 500 EUR"));
  const rule = /Expenses over 500 EUR need [^.]+\./.exec(entry?.text ?? "")?.[0];
  return entry !== undefined && rule !== undefined
    ? `${rule} [${entry.tag}]`
    : "The documents I was given do not answer that.";
}

/**
 * Run `run` against one OpenAI turn whose text `reply` computes from the request's system prompt,
 * then check that the run made exactly that one request.
 */
export async function withComputedReply<T>(
  reply: (system: string) => string,
  run: () => Promise<T>
): Promise<{ readonly result: T; readonly requests: readonly RecordedRequest[] }> {
  let handle: ReplayHandle | undefined;
  const exchange: ReplayExchange = {
    request: replyExchange(MODELS.openai, { text: "" }).request,
    // Read when the request arrives, after the replay has recorded it.
    get response() {
      const system = handle?.requests.at(-1)?.view.system ?? "";
      return vendorReply(MODELS.openai, { text: reply(system) });
    }
  };
  handle = installReplayFetch({ exchanges: [exchange] });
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

/** The helpdesk's three runs in isolate-tenants.ts: each answer quotes what that run was shown. */
export const HELPDESK = [
  replyExchange(MODELS.openai, {
    id: "01", text: "Acme gives full refunds within 30 days of purchase. Updates go to your email."
  }, { userIncludes: ["refund policy"] }),
  replyExchange(MODELS.openai, {
    id: "02", text: "Globex gives store credit only, within 14 days. Updates go to your phone."
  }, { userIncludes: ["refund policy"] }),
  replyExchange(MODELS.openai, {
    id: "03", text: "I can't find a refund policy for your account. Updates go to your email."
  }, { userIncludes: ["refund policy"] })
];
