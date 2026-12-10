// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import type { StudioAskOutcome, StudioChatAgentMessage } from "@omega/studio-protocol/client";
import { expect, it } from "vitest";
import { ChatAskState } from "./ChatAskState.js";
import { ToolCallRow } from "./ToolCallRow.js";
import { applyChatFrame, crossTurnCollects, liveReply, withLiveReply } from "./chat-model.js";

const callId = "provider-reuses-id";
const open = (desk: string): StudioAskOutcome => ({
  status: "timed_out", open: true, agentId: desk, agentName: desk, runId: null, code: "ask_timeout", sent: 1, limit: 2
});
const history = (desk: string): StudioChatAgentMessage => ({
  role: "agent", turn: desk, runId: `run-${desk}`, status: "succeeded", text: "", error: null, toolCalls: [{
    id: callId, name: "ask_agent", arguments: { request: `Ask ${desk}` }, result: { askId: `handle-${desk}`, open: true }, error: null, ok: true, ask: open(desk)
  }]
});
const toolFrame = (kind: string, fields: Record<string, unknown>) => ({ event: kind, data: JSON.stringify({ kind, metadata: { toolCall: {
  source: "model", ...fields
} } }) });
const collect = (askId?: string) => toolFrame("studio.tool.finished", {
  callId: "rail-collect", toolName: "ask_agent_result", ok: true, askId,
  result: { answer: "Train at 10." }, ask: { ...open("Rail Desk"), status: "done", open: false }, collects: { callId, afterMs: 1600 }
});

it("matches a cross-turn live collect and refresh to the handle rather than the reused call id", () => {
  const messages = [history("Rail Desk"), history("Air Desk")];
  const live = applyChatFrame(liveReply("run-collect"), collect("handle-Rail Desk"));
  expect(crossTurnCollects(messages, live)).toEqual(["run-Rail Desk"]);
  const [rail, air] = withLiveReply(messages, live) as readonly StudioChatAgentMessage[];
  expect(rail?.toolCalls[0]?.ask?.collectedBy?.callId).toBe("rail-collect");
  expect(air).toBe(messages[1]);
});

it("does not let a handleless legacy collect settle either of two sends with the same call id", () => {
  const messages = [history("Rail Desk"), history("Air Desk")];
  const live = applyChatFrame(liveReply("run-collect"), collect());
  expect(crossTurnCollects(messages, live)).toEqual([]);
  expect(withLiveReply(messages, live)).toEqual(messages);
});

it("keeps Rail Desk collected and Air Desk working in separate live chat rows with the same call id", () => {
  const frames = ["Rail Desk", "Air Desk"].flatMap((desk) => [
    toolFrame("studio.tool.started", { callId, toolName: "ask_agent", arguments: { agent: desk, request: `Ask ${desk}` } }),
    toolFrame("studio.tool.finished", { callId, toolName: "ask_agent", ok: true, ask: open(desk), askId: `handle-${desk}` })
  ]);
  const live = [...frames, collect("handle-Rail Desk")].reduce(applyChatFrame, liveReply("run-current"));
  const [reply] = withLiveReply([{ ...history("Rail Desk"), runId: live.runId, status: "running", toolCalls: [] }], live);
  if (reply?.role !== "agent") throw new Error("Expected the live reply");
  expect(reply.toolCalls.filter((call) => call.name === "ask_agent").map((call) => [call.ask?.agentName, call.ask?.open]))
    .toEqual([["Rail Desk", false], ["Air Desk", true]]);
  const html = document.createElement("div");
  html.innerHTML = renderToStaticMarkup(<ChatAskState message={reply} agent="Trip Planner" tools={live.tools} names={new Map()} toolsShown={false} />);
  expect(Array.from(html.querySelectorAll('[data-testid="chat-ask"] .status-word'), (row) => row.textContent)).toEqual([
    "Answer collected 1.6 s after the ask (rail-collect)",
    "Stopped waiting · answer can be collected later",
    "Answered by Rail Desk"
  ]);
});

it.each(["failed", "timed_out", "stopped"] as const)("shows the next action for %s in tool and Asks rows", (status) => {
  const message = history("Travel Desk");
  const ask: StudioAskOutcome = { ...open("Travel Desk"), open: false, ...(status === "stopped" ? {} : {
    collectedBy: { callId: "rail-collect", afterMs: 1600, status }
  }) };
  const call = { ...message.toolCalls[0]!, ask };
  const reply = { ...message, toolCalls: [call] };
  const html = document.createElement("div");
  html.innerHTML = renderToStaticMarkup(<>
    <ul><ToolCallRow call={call} caller="Trip Planner" /></ul>
    <ChatAskState message={reply} agent="Trip Planner" tools={undefined} names={new Map()} toolsShown={false} />
  </>);
  const expected = status === "stopped" ? "Timed out · stopped · resend the question"
    : `Collect ${status === "failed" ? "failed" : "timed out"} 1.6 s after the ask (rail-collect) · ask wait timed out · check the collect call for its code`;
  expect(Array.from(html.querySelectorAll("summary .status-word, [data-testid='chat-ask'] .status-word"), (row) => row.textContent))
    .toEqual([expected, expected]);
});
