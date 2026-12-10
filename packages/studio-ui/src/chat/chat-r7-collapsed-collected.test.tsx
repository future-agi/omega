// @vitest-environment jsdom
import type { StudioAskOutcome, StudioChatAgentMessage } from "@omega/studio-protocol/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { parseRoute } from "../router/routes.js";
import { Transcript } from "./Transcript.js";

const RUN = "run_travel_desk";
const HANDLE = "ask_lisbon";
const QUESTION = "Find Rowan Vale's past Lisbon trips.";
const ANSWER = "Three nights at Hotel Aurora.";
const TIMINGS = "Answer collected 14.3 s after the ask (collect-1) · Trip Planner stopped waiting at 3.0 s";
const settled: StudioAskOutcome = {
  status: "timed_out", code: "ask_timeout", open: false, agentId: "travel-desk", agentName: "Travel Desk", runId: null,
  sent: 1, limit: 2, collectedBy: { callId: "collect-1", afterMs: 14_300, status: "done" }
};
const reply: StudioChatAgentMessage = {
  role: "agent", turn: "turn-1", runId: "run_trip_planner", text: ANSWER, error: null, status: "succeeded",
  toolCalls: [
    // The sender's recorded timeout lives in the result; the collector identified the run that answered.
    { id: "ask-1", name: "ask_agent", ok: true, error: null, arguments: { agent: "travel-desk", request: QUESTION },
      result: { askId: HANDLE, status: "timed_out", timeoutMs: 3_000, open: false }, ask: settled },
    { id: "collect-1", name: "ask_agent_result", ok: true, error: null, arguments: { askId: HANDLE },
      result: { askId: HANDLE, status: "done", answer: ANSWER, runId: RUN },
      ask: { status: "done", code: null, open: false, agentId: "travel-desk", agentName: "Travel Desk", runId: RUN, sent: 1, limit: 2 } }
  ]
};

const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
const noop = () => undefined;

function collapsedSender(showTools: boolean): { row: Element; face: Element } {
  const html = document.createElement("div");
  html.innerHTML = renderToStaticMarkup(<ConnectionProvider connection={connection}>
    <Transcript messages={[reply]} navigation={[]} title="Trip Planner" loading={false} showTools={showTools} actions={false}
      onChoose={noop} onEdit={noop} onRetry={noop} />
  </ConnectionProvider>);
  const row = showTools ? html.querySelector('[data-testid="chat-tool-call"][data-call-id="ask-1"]')
    : Array.from(html.querySelectorAll('[data-testid="chat-ask"]')).find((item) => item.querySelector(".chat-ask-label")?.textContent?.includes("ask-1"));
  expect(row).toBeTruthy();
  if (showTools) expect(row!.querySelector("details")?.open).toBe(false);
  return { row: row!, face: showTools ? row!.querySelector("summary")! : row! };
}

describe.each([true, false])("collapsed collected ask-1 (tool calls shown: %s)", (showTools) => {
  it("includes the configured wait with the collection time", () => {
    const { face } = collapsedSender(showTools);
    expect(face.textContent).toContain(QUESTION);
    expect(face.textContent).toContain(ANSWER);
    expect(face.querySelector(".status-word")?.textContent).toBe(TIMINGS);
  });

  it("links to the asked run on the sender row without opening the tool details", () => {
    const { row } = collapsedSender(showTools);
    const link = row.querySelector<HTMLAnchorElement>('[data-testid="asked-run-link"]');
    expect(link?.textContent).toBe("Open Travel Desk's run");
    const details = link!.closest("details:not([open])");
    expect(details === null || details.querySelector(":scope > summary")?.contains(link)).toBe(true);
    expect(link!.closest("[hidden]")).toBeNull();
    expect(parseRoute(link!.getAttribute("href") ?? "")).toMatchObject({ kind: "entry", entryId: "travel-desk", runId: RUN, view: "trace" });
  });
});
