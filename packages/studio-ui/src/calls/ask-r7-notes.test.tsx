// @vitest-environment jsdom
import type { StudioChatAgentMessage } from "@omega/studio-protocol/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { expect, it, vi } from "vitest";
import { Transcript } from "../chat/Transcript.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { RunTraceScreen } from "./RunTraceScreen.js";

vi.mock("./useRunTrace.js", () => ({
  useRunTrace: () => ({ state: "failed", message: "Temporary trace read failure", reload: vi.fn() })
}));

const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
const noop = () => undefined;
const pending: StudioChatAgentMessage = {
  role: "agent", turn: "turn-1", runId: "run_planner", status: "running", text: "", error: null,
  toolCalls: [{
    id: "ask-1", name: "ask_agent", ok: true, error: null, arguments: { agent: "travel-desk", request: "Where did Rowan stay?" },
    ask: { status: "timed_out", code: "ask_timeout", open: true, agentId: "travel-desk", agentName: "Travel Desk", runId: "run_desk", sent: 1, limit: 2 },
    result: { status: "timed_out", askId: "ask_lisbon", open: true }, askWait: { timeoutMs: 3_000, limit: 2 }
  }]
};

function render(screen: ReactElement): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<ConnectionProvider connection={connection}>{screen}</ConnectionProvider>);
  return host;
}

function transcript(message: StudioChatAgentMessage, showTools = false, actions = false) {
  return render(<Transcript messages={[message]} navigation={[]} title="Trip Planner" loading={false} showTools={showTools}
    actions={actions} onChoose={noop} onEdit={noop} onRetry={noop} />);
}

function expectRetryExplanation(button: Element | null, expected: string): void {
  expect(button).not.toBeNull();
  expect([button?.getAttribute("aria-label"), button?.getAttribute("title"), button?.textContent?.trim()]).toContain(expected);
}

it("identifies what Retry loads on a failed standalone run trace", () => {
  const host = render(<RunTraceScreen runId="run_desk" entryId="travel-desk" from={undefined} />);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Temporary trace read failure");
  expectRetryExplanation(host.querySelector("button"), "Retry loading this run's trace");
});

it("distinguishes Retry on a settled chat reply from the trace load retry", () => {
  const host = transcript({ ...pending, status: "succeeded", text: "Here are the results." }, false, true);
  expectRetryExplanation(host.querySelector('[data-testid="chat-retry"]'), "Retry answering this message");
});

it.each([false, true])("uses plain timeout status on the ask row (tool calls shown: %s)", (showTools) => {
  const host = transcript(pending, showTools);
  const row = host.querySelector(showTools ? '[data-testid="chat-tool-call"][data-call-id="ask-1"] summary' : '[data-testid="chat-ask"]');
  expect(row?.querySelector(".status-word")?.textContent).toBe("Stopped waiting · answer can be collected later");
});

it("names the open ask and explains later collection in the active chat headline", () => {
  const host = transcript(pending);
  expect(host.querySelector('[data-testid="chat-ask-line"]')?.textContent)
    .toBe("Trip Planner is working on it · asked Travel Desk (ask-1): stopped waiting, answer can be collected later · 1 of 2 asks sent");
});
