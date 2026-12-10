// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioAskOutcome, StudioChatAgentMessage, StudioChatToolCall, StudioNodeToolCall, StudioToolCall } from "@omega/studio-protocol/client";
import { askSettledWords, askTally } from "../calls/ask-words.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { parseRoute } from "../router/routes.js";
import { NODE_STATUS_LOOK } from "../run/status.js";
import { withAskWords } from "../threads/turn-subagents.js";
import { applyChatFrame, liveReply, withLiveReply } from "./chat-model.js";
import { Transcript } from "./Transcript.js";

const PARENT = "workflow_run_trip_planner";
const CHILD = "run_travel_desk";
const origin = "#/t/thread-trip?run=workflow_run_trip_planner";
const planner = "Trip Planner";
const question = "Which train has seats?";
const t0 = Date.parse("2026-11-27T10:00:00.000Z");
const startedAt = new Date(t0 + 41).toISOString();
const collectedAt = new Date(t0 + 9341).toISOString();
const afterMs = Date.parse(collectedAt) - Date.parse(startedAt);
const outcome = (extra: Partial<StudioAskOutcome> = {}): StudioAskOutcome => ({
  status: "done", code: null, agentId: "travel-desk", agentName: "Travel Desk", runId: CHILD, open: false, sent: 2, limit: 2, ...extra
});
const open = outcome({ status: "timed_out", code: "ask_timeout", runId: null, open: true, sent: 1 });
const refused = outcome({ status: "refused", code: "ask_refused_by_target", runId: null, agentId: "payroll", agentName: "Payroll" });
const limit = outcome({ status: "not_sent", code: "ask_run_limit", runId: null });
const ask = (id: string, extra: Partial<StudioChatToolCall> = {}): StudioChatToolCall => ({
  id, name: "ask_agent", error: null, ok: true, ask: outcome(), arguments: { agent: "travel-desk", request: question }, result: null, ...extra
});
const reply = (toolCalls: readonly StudioChatToolCall[], status: StudioChatAgentMessage["status"] = "running"): StudioChatAgentMessage => ({
  role: "agent", turn: "turn-1", runId: PARENT, text: "", error: null, status, toolCalls
});
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
function render(message: StudioChatAgentMessage, showTools: boolean, live?: ReturnType<typeof liveReply>): HTMLElement {
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(<ConnectionProvider connection={connection}>
    <Transcript messages={[message]} navigation={[]} title={planner} loading={false} showTools={showTools} actions={false} live={live}
      onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined} />
  </ConnectionProvider>);
  return container;
}

function toolFrame(kind: "studio.tool.started" | "studio.tool.finished", timestamp: string, toolCall: StudioToolCall) {
  return { event: "message", data: JSON.stringify({ kind, timestamp, metadata: { toolCall } }) };
}

function byId(html: HTMLElement, id: string): HTMLElement | null {
  return html.querySelector(`[data-testid="chat-tool-call"][data-call-id="${id}"]`);
}

afterEach(() => { window.location.hash = ""; });

const R6_STATUS = "Answer collected 9.3 s after the ask (collect-1)";
const R6_WAIT = { timeoutMs: 3000, limit: 2 };
const R6_QUESTION = "Which train did Rowan Vale take back from Lisbon on 15 May 2026?";
const R6_ACTION = "To try again, send the unsent question as a new message after this turn finishes.";
const r6CollectorArgs = { askId: "handle-1", timeoutMs: 20000 };
const r6Collector = ask("collect-1", {
  name: "ask_agent_result", arguments: r6CollectorArgs,
  result: { askId: "handle-1", status: "done", answer: "Take the 07:40 train." }
});
const r6SendingAsk = ask("ask-1", { ask: open, result: { askId: "handle-1", status: "timed_out", open: true } });

describe("round 6: Studio chat ask rows", () => {
  it("leads with the answer collected and uses the sending ask's configured wait from stream events", () => {
    const start = toolFrame("studio.tool.started", startedAt, {
      callId: "ask-1", toolName: "ask_agent", source: "model", tag: null, askWait: R6_WAIT
    });
    const finish = toolFrame("studio.tool.finished", collectedAt, {
      callId: "collect-1", toolName: "ask_agent_result", source: "model", tag: null, ok: true,
      durationMs: 5500, ask: outcome(), arguments: r6CollectorArgs, result: r6Collector.result,
      collects: { callId: "ask-1", afterMs }
    });
    const live = applyChatFrame(applyChatFrame(liveReply(PARENT), start), finish);
    const [message] = withLiveReply([reply([r6SendingAsk])], live);
    const html = render(message as StudioChatAgentMessage, true, live);
    expect(byId(html, "ask-1")?.querySelector("summary .status-word")?.textContent)
      .toBe(`${R6_STATUS} · Trip Planner stopped waiting at 3.0 s`);
  });

  it("omits a duplicate Asks list with tool rows shown, but keeps the live headline and the collect answer preview", () => {
    const html = render(reply([r6SendingAsk, r6Collector]), true);
    expect(html.querySelectorAll('[data-testid="chat-ask-line"]')).toHaveLength(1);
    expect(html.querySelectorAll('[data-testid="chat-tool-call"]')).toHaveLength(2);
    expect.soft(html.querySelector('[aria-label="Asks"]')).toBeNull();
    expect.soft(byId(html, "collect-1")?.querySelector("summary")?.textContent).toContain("Take the 07:40 train.");
    const hidden = render(reply([r6SendingAsk, r6Collector]), false);
    expect(hidden.querySelectorAll('[aria-label="Asks"] > li')).toHaveLength(2);
    expect(hidden.querySelector('[data-testid="chat-ask-answer"]')?.textContent).toContain("Take the 07:40 train.");
  });

  it("leads with the collected answer and omits the wait when a loaded reply does not record one", () => {
    const settled = { ...r6SendingAsk, ask: { ...open, open: false, collectedBy: { callId: "collect-1", afterMs } } };
    const html = render(reply([settled, r6Collector], "succeeded"), true);
    expect(byId(html, "ask-1")?.querySelector("summary .status-word")?.textContent).toBe(R6_STATUS);
  });

  it.each(["failed", "timed_out"] as const)("does not report an answer when the collector %s", (status) => {
    const settled = { ...r6SendingAsk, askWait: R6_WAIT, ask: { ...open, open: false, collectedBy: { callId: "collect-1", afterMs, status } } };
    // An apparent success on another system with a reused call ID cannot override the recorded settlement.
    const other = { ...r6Collector, arguments: { askId: "another-handle" } };
    const html = render(reply([settled, other], "succeeded"), true);
    const label = byId(html, "ask-1")?.querySelector("summary .status-word")?.textContent ?? "";
    expect(label).toContain("collect-1");
    expect(label).not.toContain("Answer collected");
  });

  it("does not infer a collected answer from a legacy collector with a different handle", () => {
    const settled = { ...r6SendingAsk, ask: { ...open, open: false, collectedBy: { callId: "collect-1", afterMs } } };
    const other = { ...r6Collector, arguments: { askId: "another-handle" } };
    const html = render(reply([settled, other], "succeeded"), true);
    expect(byId(html, "ask-1")?.querySelector("summary .status-word")?.textContent).toBe("Timed out · collected by collect-1, 9.3 s after the ask");
  });

  it.each([[2, " A new request starts with 2 asks."], [1, " A new request starts with 1 ask."], [null, ""]] as const)(
    "shows the full unsent question and recovery guidance with a limit of %s in either display mode", (max, suffix) => {
      const blocked = ask("ask-5", { ask: { ...limit, limit: max, sent: max }, arguments: { request: R6_QUESTION } });
      const shown = render(reply([blocked]), true);
      const details = byId(shown, "ask-5")?.querySelector("details");
      expect(details?.open).toBe(false);
      expect.soft(details?.querySelector("summary")?.textContent).toContain(R6_QUESTION);
      expect.soft(details?.querySelector("summary .chat-ask-next")?.textContent).toBe(`${R6_ACTION}${suffix}`);
      const hidden = render(reply([blocked]), false);
      expect.soft(hidden.querySelector('[data-testid="chat-ask-question"]')?.textContent).toContain(R6_QUESTION);
      expect.soft(hidden.querySelector(".chat-ask-next")?.textContent).toBe(`${R6_ACTION}${suffix}`);
    });

  it("does not invent an unsent question or apply request-limit recovery to other outcomes", () => {
    const missing = ask("ask-5", { ask: limit, arguments: null });
    const other = ask("ask-6", { ask: { ...limit, code: "ask_concurrency_limit" }, arguments: { request: R6_QUESTION } });
    const html = render(reply([missing, other]), true);
    expect(byId(html, "ask-5")?.querySelector("summary .chat-call-question")).toBeNull();
    expect(byId(html, "ask-6")?.querySelector("summary .chat-call-question")).toBeNull();
    expect(byId(html, "ask-6")?.querySelector("summary .chat-ask-next")).toBeNull();
  });
});

describe("round 5: live Studio asks", () => {
  it("settles a tool row from tool events without a model-stream tool frame or chat refetch", () => {
    const args = { station: "Lisbon" };
    const tool = { callId: "lookup-1", toolName: "find_trains", source: "model" as const, tag: null };
    const live = applyChatFrame(liveReply(PARENT), toolFrame("studio.tool.started", startedAt, { ...tool, arguments: args }));
    const text = "The first train leaves at 07:40.";
    const finished = applyChatFrame(live, toolFrame("studio.tool.finished", collectedAt, { ...tool, ok: true, result: { text } }));
    const [message] = withLiveReply([reply([])], finished);
    expect(message, "the still-running transcript has a settled tool, even though the model emitted no stream frames")
      .toMatchObject({ status: "running", toolCalls: [{ id: tool.callId, name: tool.toolName, ok: true, arguments: args, result: { text } }] });
    const row = byId(render(message as StudioChatAgentMessage, true, finished), tool.callId);
    expect(row?.textContent).toContain(text);
  });

  it("shows how and when the timed-out ask was collected in its Result", () => {
    const askId = "handle-1";
    const call = ask("ask-1", { ask: open, result: {
      status: "timed_out", code: "ask_timeout", open: true, askId,
      message: "Travel Desk was still working when Trip Planner stopped waiting, 3.0 s after the ask. The ask stayed open for Trip Planner to collect. If Trip Planner replies before collecting it, Travel Desk keeps working, and Trip Planner can collect the answer in a later request of this session."
    } });
    const frame = toolFrame("studio.tool.finished", collectedAt, { callId: "collect-1", toolName: "ask_agent_result", source: "model", tag: null,
      ok: true, ask: outcome(), result: { status: "done", answer: "Take the 07:40 train." }, collects: { callId: call.id, afterMs } });
    const live = applyChatFrame(liveReply(PARENT), frame);
    const [message] = withLiveReply([reply([call])], live);
    const row = byId(render(message as StudioChatAgentMessage, true, live), call.id);
    const result = row?.querySelector('[data-testid="chat-call-answer"]')?.textContent;
    const seconds = `${(afterMs / 1000).toFixed(1)} s`;
    expect.soft(result).toContain(`The ask stayed open after the timeout. ${planner} collected the answer in collect-1, ${seconds} after the ask.`);
    expect.soft(result).not.toContain(`If ${planner} replies before collecting it`);
  });

  it("says collected as a subset of the real answered count on a done turn", () => {
    const calls: StudioNodeToolCall[] = [ask("ask-1", { ask: { ...open, open: false, collectedBy: { callId: "collect-1", afterMs } } }),
      ask("ask-2", { ask: refused }), ask("ask-3"), ask("collect-1", { name: "ask_agent_result" }), ask("ask-5", { ask: limit })
    ].map(({ id, name, arguments: args, ask: record }) => ({
      callId: id, toolName: name, arguments: args, source: "model", tag: null, status: "succeeded", startedAt, durationMs: 10,
      progress: [], error: null, ...(record === undefined ? {} : { ask: record })
    }));
    expect(withAskWords(NODE_STATUS_LOOK.done, askSettledWords(askTally(calls))).word)
      .toBe("Turn complete · 2 asks answered (1 collected later); 1 refused by policy; 1 not sent (limit reached)");
  });

  it("foregrounds the answered ask rather than the open ask in the live headline", () => {
    const html = render(reply([ask("ask-1", { ask: open }), ask("ask-2", { ask: refused }), ask("ask-3", {
      result: { status: "done", answer: "Take the 07:40 train." }
    })]), false);
    const line = html.querySelector('[data-testid="chat-ask-line"]')?.textContent ?? "";
    expect(html.textContent).toContain("Take the 07:40 train.");
    expect(line, "the headline features ask-3").toContain("ask-3");
    expect(line.includes("ask-1") && line.indexOf("ask-1") < line.indexOf("ask-3")).toBe(false);
  });

  it("places the ask-limit next step where the closed tool row can show it", () => {
    const html = render(reply([ask("ask-5", { ask: limit, result: {
      status: "not_sent", code: "ask_run_limit", message: "Not sent: Trip Planner had already sent its 2 asks for this request, so Travel Desk didn't see the question. A new request starts with 2 asks again."
    } })]), true);
    const row = byId(html, "ask-5");
    expect(row).not.toBeNull();
    expect(row?.querySelector("details[open]")).toBeNull();
    const visible = row?.cloneNode(true) as HTMLElement;
    for (const body of visible.querySelectorAll("details:not([open]) > :not(summary)")) body.remove();
    expect(visible.textContent, "the next step appears without opening the row").toContain(`${R6_ACTION} A new request starts with 2 asks.`);
  });

  it.each([false, true])("shows the answered child trace link without a disclosure (tool calls shown: %s)", (showTools) => {
    window.location.hash = origin;
    const message = reply([ask("ask-3", { result: { status: "done", answer: "Take the 07:40 train." } })], "succeeded");
    const html = render(message, showTools);
    const link = html.querySelector<HTMLAnchorElement>('[data-testid="asked-run-link"]');
    expect(link?.textContent).toBe("Open Travel Desk's run");
    expect(link?.closest("details, [hidden]")).toBeNull();
    expect(parseRoute(link?.getAttribute("href") ?? "")).toMatchObject({
      kind: "entry", entryId: "travel-desk", runId: CHILD, view: "trace", from: origin
    });
  });
});
