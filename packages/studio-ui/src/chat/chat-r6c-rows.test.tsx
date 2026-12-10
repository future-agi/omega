// @vitest-environment jsdom
import type { StudioAskOutcome, StudioChatAgentMessage, StudioChatToolCall } from "@omega/studio-protocol/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { parseRoute } from "../router/routes.js";
import { Transcript } from "./Transcript.js";

const QUESTION = "Find Rowan Vale's past Lisbon trips.";
const ANSWER = "Three nights at Hotel Aurora.";
const RUN = "run_travel_desk";
const HANDLE = "ask_lisbon";
const pending: StudioAskOutcome = {
  status: "timed_out", code: "ask_timeout", open: true, agentId: "travel-desk", agentName: "Travel Desk", runId: RUN, sent: 1, limit: 2
};
const settled: StudioAskOutcome = { ...pending, open: false, collectedBy: { callId: "collect-1", afterMs: 14_300, status: "done" } };
const answered: StudioAskOutcome = { ...pending, status: "done", code: null, open: false };
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);

function collector(handle: string, answer: string): StudioChatToolCall {
  return { id: "collect-1", name: "ask_agent_result", ok: true, error: null, arguments: { askId: handle }, ask: answered,
    result: { askId: handle, status: "done", answer } };
}

function senderRow(showTools: boolean, ask: StudioAskOutcome, collectors: readonly StudioChatToolCall[] = []) {
  const reply: StudioChatAgentMessage = {
    role: "agent", turn: "turn-1", runId: "run_trip_planner", text: "", error: null, status: "running",
    toolCalls: [{ id: "ask-1", name: "ask_agent", ok: true, error: null, arguments: { agent: "travel-desk", request: QUESTION },
      result: { askId: HANDLE, status: "timed_out", open: ask.open }, ask, askWait: { timeoutMs: 3_000, limit: 2 } }, ...collectors]
  };
  const html = document.createElement("div");
  html.innerHTML = renderToStaticMarkup(<ConnectionProvider connection={connection}>
    <Transcript messages={[reply]} navigation={[]} title="Trip Planner" loading={false} showTools={showTools} actions={false}
      onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined} />
  </ConnectionProvider>);
  const row = showTools ? html.querySelector('[data-testid="chat-tool-call"][data-call-id="ask-1"]')
    : Array.from(html.querySelectorAll('[data-testid="chat-ask"]')).find((item) => item.querySelector(".chat-ask-label")?.textContent?.includes("ask-1"));
  expect(row).toBeTruthy();
  const summary = showTools ? row!.querySelector("summary")! : row!;
  return { summary, link: row!.querySelector<HTMLAnchorElement>('[data-testid="asked-run-link"]') };
}

function expectRunLink(link: HTMLAnchorElement | null) {
  expect(link?.textContent).toBe("Open Travel Desk's run");
  expect(link?.closest("details, [hidden]")).toBeNull();
  expect(parseRoute(link?.getAttribute("href") ?? "")).toMatchObject({ kind: "entry", entryId: "travel-desk", runId: RUN, view: "trace" });
}

describe.each([false, true])("the sender's collapsed chat row (tool calls shown: %s)", (showTools) => {
  it("keeps the question and the handle-matched collected answer beside the two timings", () => {
    const { summary, link } = senderRow(showTools, settled, [collector("ask_elsewhere", "Wrong hotel."), collector(HANDLE, ANSWER)]);
    expect(summary.textContent).toContain("Answer collected 14.3 s after the ask (collect-1) · Trip Planner stopped waiting at 3.0 s");
    expect(summary.textContent).toContain(QUESTION);
    expect(summary.textContent).toContain(ANSWER);
    expect(summary.textContent).not.toContain("Wrong hotel.");
    expectRunLink(link);
  });

  it("keeps the question while the asked agent is still working, without an answer preview", () => {
    const { summary } = senderRow(showTools, pending);
    expect(summary.textContent).toContain("Stopped waiting · answer can be collected later");
    expect(summary.textContent).toContain(QUESTION);
    expect(summary.querySelector(".chat-ask-answer")).toBeNull();
  });

  it("links the asked agent's recorded run while the ask is open", () => {
    expectRunLink(senderRow(showTools, pending).link);
  });

  it("does not borrow an answer if the collector handle differs or matches more than one occurrence", () => {
    for (const collectors of [[collector("ask_elsewhere", "Wrong hotel.")], [collector(HANDLE, ANSWER), collector(HANDLE, "Other hotel.")]]) {
      expect(senderRow(showTools, settled, collectors).summary.querySelector(".chat-ask-answer")).toBeNull();
    }
  });
});
