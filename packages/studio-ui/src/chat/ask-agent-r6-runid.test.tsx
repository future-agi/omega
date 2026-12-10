// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it } from "vitest";
import type { StudioAskOutcome, StudioChatAgentMessage } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { parseRoute } from "../router/routes.js";
import { Transcript } from "./Transcript.js";

const PARENT = "workflow_run_trip_planner";
const CHILD = "run_travel_desk";
const origin = `#/t/thread-trip?run=${PARENT}`;
const open: StudioAskOutcome = {
  status: "timed_out", code: "ask_timeout", open: true, agentId: "travel-desk", agentName: "Travel Desk", runId: CHILD, sent: 1, limit: 2
};
const collected: StudioAskOutcome = { ...open, open: false, collectedBy: { callId: "collect-1", afterMs: 9300 } };
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);

afterEach(() => { window.location.hash = ""; });

function askRow(showTools: boolean, ask: StudioAskOutcome) {
  const reply: StudioChatAgentMessage = {
    role: "agent", turn: "turn-1", runId: PARENT, text: "", error: null, status: "succeeded",
    toolCalls: [
      { id: "ask-1", name: "ask_agent", ok: true, error: null, arguments: { agent: "travel-desk", request: "Which train has seats?" }, result: { status: "timed_out" }, ask },
      { id: "collect-1", name: "ask_agent_result", ok: true, error: null, arguments: {}, result: { status: "done", answer: "Take the 07:40 train." },
        ask: { ...open, status: "done", code: null, open: false } }
    ]
  };
  const html = document.createElement("div");
  html.innerHTML = renderToStaticMarkup(<ConnectionProvider connection={connection}>
    <Transcript messages={[reply]} navigation={[]} title="Trip Planner" loading={false} showTools={showTools} actions={false} live={undefined}
      onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined} />
  </ConnectionProvider>);
  const row = showTools ? html.querySelector('[data-testid="chat-tool-call"][data-call-id="ask-1"]')
    : Array.from(html.querySelectorAll('[data-testid="chat-ask"]')).find((item) => item.querySelector(".chat-ask-label")?.textContent?.includes("ask-1"));
  expect(row).toBeTruthy();
  return row!.querySelector<HTMLAnchorElement>('[data-testid="asked-run-link"]');
}

it.each([false, true])("links the settled sender outside the disclosure (tool calls shown: %s)", (showTools) => {
  window.location.hash = origin;
  const link = askRow(showTools, collected);
  expect(link?.textContent).toBe("Open Travel Desk's run");
  expect(link?.dataset.runId).toBe(CHILD);
  expect(link?.closest("details, [hidden]")).toBeNull();
  expect(parseRoute(link?.getAttribute("href") ?? "")).toMatchObject({ kind: "entry", entryId: "travel-desk", runId: CHILD, view: "trace", from: origin });
});

it.each([false, true])("omits open and collected sender links without a run ID (tool calls shown: %s)", (showTools) => {
  expect(askRow(showTools, { ...collected, runId: null })).toBeNull();
  expect(askRow(showTools, { ...open, runId: null })).toBeNull();
});
