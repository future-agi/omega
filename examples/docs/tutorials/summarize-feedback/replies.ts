// The recorded OpenAI turns the feedback steps run against in CI: no key, no network.
// Three items are summarized at once, so the requests arrive in no fixed order. Each turn is
// computed from the request it answers: a summarizer request gets the summary of the feedback it
// carries, and the digest writer gets the digest. The provider still parses real Responses API
// bytes, and the replay still checks the request's URL and counts every request.
import { readFileSync, readdirSync } from "node:fs";
import { MODELS } from "../../_shared/models.ts";
import {
  installReplayFetch,
  type ModelRequestView,
  type RecordedRequest,
  type ReplayExchange,
  type ReplayHandle,
  type ReplayResponse,
  vendorEndpoint,
  vendorReply,
  markTestFetch
} from "@future-agi/omega-core/testing";

type Summary = { sentiment: string; topics: string[]; summary: string; urgent: boolean };

/** What a careful model says about each item. */
export const SUMMARIES: Readonly<Record<string, Summary>> = {
  "fb-01": { sentiment: "positive", topics: ["dark mode"], summary: "Likes the new dark mode for late shifts.", urgent: false },
  "fb-02": { sentiment: "negative", topics: ["export", "reports"], summary: "CSV export stops at 1,000 rows, so reports are split by hand.", urgent: false },
  "fb-03": { sentiment: "negative", topics: ["data loss", "update"], summary: "Two projects lost all their tasks after Tuesday's update.", urgent: true },
  "fb-04": { sentiment: "positive", topics: ["onboarding"], summary: "Set up a workspace in ten minutes with the onboarding checklist.", urgent: false },
  "fb-05": { sentiment: "negative", topics: ["search", "performance"], summary: "Search takes about 8 seconds on large projects.", urgent: false },
  "fb-06": { sentiment: "neutral", topics: ["shortcuts"], summary: "Asks for keyboard shortcuts to move tasks between columns.", urgent: false },
  "fb-07": { sentiment: "negative", topics: ["billing"], summary: "Charged twice for the March invoice; wants one refunded.", urgent: true },
  "fb-08": { sentiment: "positive", topics: ["mobile", "offline"], summary: "The mobile app now works offline and syncs on reconnect.", urgent: false },
  "fb-09": { sentiment: "negative", topics: ["calendar", "time zones"], summary: "Due dates show a day early for the team in Sydney.", urgent: false },
  "fb-10": { sentiment: "neutral", topics: ["redesign", "navigation"], summary: "Finds the redesign cleaner but cannot find the archive button.", urgent: false }
};

/** fb-03's first reply: a summary longer than the schema's 120 characters. The repair turn fixes it. */
export const TOO_LONG = {
  ...SUMMARIES["fb-03"]!,
  summary:
    "Since Tuesday's update, two of the customer's projects show zero tasks for everyone on the " +
    "team, although they held about 300 tasks between them before the update."
};

export const DIGEST = [
  "Act now: two projects lost all their tasks after Tuesday's update [fb-03], and a customer was " +
    "charged twice for March [fb-07].",
  "Slow or limited: search takes about 8 seconds on large projects [fb-05], and CSV export stops " +
    "at 1,000 rows [fb-02].",
  "Bugs: due dates show a day early in Sydney [fb-09].",
  "Asked for: shortcuts to move tasks between columns [fb-06], and an archive button that is " +
    "easier to find after the redesign [fb-10].",
  "Liked: dark mode [fb-01], a ten-minute onboarding [fb-04] and offline sync on mobile [fb-08]."
].join("\n");

const FEEDBACK_DIR = new URL("./feedback/", import.meta.url);
const ITEM_BY_TEXT = new Map(
  readdirSync(FEEDBACK_DIR).map((name) => [readFileSync(new URL(name, FEEDBACK_DIR), "utf8").trim(), name.slice(0, -4)])
);

/** The item a summarizer request is about: the feedback text its user message carries. */
export function itemOf(view: ModelRequestView): string | undefined {
  const user = view.messages.filter((message) => message.role === "user").map((message) => message.text);
  for (const [text, id] of ITEM_BY_TEXT) if (user.some((line) => line.includes(text))) return id;
  return undefined;
}

export const isDigestRequest = (view: ModelRequestView) => view.system.includes("weekly digest");

/** The digest of the items a digest request shows: DIGEST for the whole week, one line otherwise. */
export function digestFor(view: ModelRequestView): string {
  const shown = Object.keys(SUMMARIES).filter((id) => view.messages.some((m) => m.text.includes(`"${id}"`)));
  return shown.length === Object.keys(SUMMARIES).length
    ? DIGEST
    : `${shown.length} items this week [${shown.join(", ")}].`;
}

/** The vendor's 503, for an item whose model call fails. */
export const OVERLOADED: ReplayResponse = {
  status: 503,
  json: { error: { message: "The server is overloaded. Try again later.", type: "server_error" } }
};

export interface ModelScript {
  /** Items whose first summarizer call gets a 503. */
  readonly failFirst?: readonly string[];
  /** Items whose every summarizer call gets a 503: a vendor that keeps refusing. */
  readonly failAlways?: readonly string[];
  /** Every summary says `urgent: false`, as a real model may. */
  readonly noneUrgent?: boolean;
}

/** One reply per request, computed from what the request shows. */
export function modelReplies(script: ModelScript = {}) {
  const calls = new Map<string, number>();
  return (view: ModelRequestView, index: number): ReplayResponse => {
    const reply = (text: string) => vendorReply(MODELS.openai, { id: `r${index}`, text });
    if (isDigestRequest(view)) return reply(digestFor(view));
    const id = itemOf(view);
    if (id === undefined) throw new Error(`No recorded reply for this request: ${view.messages.at(-1)?.text}`);
    const call = (calls.get(id) ?? 0) + 1;
    calls.set(id, call);
    if (script.failAlways?.includes(id)) return OVERLOADED;
    if (call === 1 && script.failFirst?.includes(id)) return OVERLOADED;
    if (call === 1 && id === "fb-03") return reply(JSON.stringify(TOO_LONG));
    return reply(JSON.stringify(script.noneUrgent ? { ...SUMMARIES[id], urgent: false } : SUMMARIES[id]));
  };
}

/**
 * Run `run` with `count` model requests answered by `modelReplies(script)`, then check that exactly
 * `count` were made and each one went to the vendor's URL.
 */
export async function withModel<T>(
  count: number,
  run: () => Promise<T>,
  script: ModelScript = {}
): Promise<{ readonly result: T; readonly requests: readonly RecordedRequest[] }> {
  const answer = modelReplies(script);
  let handle: ReplayHandle | undefined;
  const exchanges = Array.from({ length: count }, (_, index): ReplayExchange => ({
    request: { method: "POST", url: vendorEndpoint(MODELS.openai).url },
    // Read when the request arrives: the replay records the request, then reads this, in one step.
    get response() {
      return answer(handle!.requests.at(-1)!.view, index);
    }
  }));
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

/**
 * Run `run` with every model call held for 10 ms, so calls overlap, and count the most that were
 * in flight at once. Call it inside `withModel`, which installs the replies it passes calls to.
 */
export async function mostInFlight<T>(run: () => Promise<T>): Promise<{ result: T; most: number }> {
  let running = 0;
  let most = 0;
  const replay = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    running += 1;
    most = Math.max(most, running);
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return await replay(input, init);
    } finally {
      running -= 1;
    }
  }) as typeof fetch);
  try {
    const result = await run();
    return { result, most };
  } finally {
    globalThis.fetch = replay;
  }
}
