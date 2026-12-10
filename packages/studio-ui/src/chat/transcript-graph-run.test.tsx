// A Graph run with a non-message input reads in the transcript, in order: "Run started in Graph with <summary>" and
// "Open in Graph". A turn started in Graph with one message is marked as such. Words: a turn is a turn, a run is a run.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioChatMessage } from "@omega/studio-protocol/client";
import { Transcript } from "./Transcript.js";

const user = (turn: string, text: string) => ({ role: "user", turn, text }) as unknown as StudioChatMessage;
const agent = (turn: string, runId: string) => ({ role: "agent", turn, runId, status: "succeeded", text: "ok", toolCalls: [], error: null }) as unknown as StudioChatMessage;
const messages = [user("t1", "one"), agent("t1", "run_1"), user("t2", "two"), agent("t2", "run_2")];
const times = new Map([["run_1", "2026-11-24T10:00:00Z"], ["run_2", "2026-11-24T10:10:00Z"]]);

const show = (extra: Record<string, unknown>) => renderToStaticMarkup(
  <Transcript messages={messages} navigation={[]} title="Support" loading={false} showTools={false} actions={false}
    onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined} {...extra} />
);

describe("a run started in Graph, in the transcript", () => {
  const graphRuns = [{ id: "workflow_run_g", createdAt: "2026-11-24T10:05:00Z", summary: "order_id A-1003 · priority high", result: "Result: status shipped" }];

  it("is one row between the turns it sits between, with its summary and a way to open it", () => {
    const html = show({ graphRuns, runTimes: times, onOpenGraphRun: () => undefined });
    expect(html).toContain('data-testid="chat-graph-run"');
    expect(html).toContain("Run started in Graph with order_id A-1003 · priority high");
    expect(html).toContain("Open in Graph");
    expect(html.indexOf("chat-graph-run")).toBeGreaterThan(html.indexOf(">one<"));
    expect(html.indexOf("chat-graph-run")).toBeLessThan(html.indexOf(">two<"));
    expect(html).not.toContain("workflow_run_g");
    expect(html).toMatch(/<li[^>]*data-testid="chat-graph-run"/);
  });
  it("shows the run's result in the row, as part of the conversation, with a way back to the run", () => {
    const html = show({ graphRuns, runTimes: times, onOpenGraphRun: () => undefined });
    expect(html).toContain('data-testid="chat-graph-result"');
    expect(html).toContain("Result: status shipped");
    expect(html.indexOf("Run started in Graph")).toBeLessThan(html.indexOf("Result: status shipped"));
    expect(html.indexOf("Result: status shipped")).toBeLessThan(html.indexOf("Open in Graph"));
  });
  it("marks the row to bring into view when the chat opens on that run", () => {
    expect(show({ graphRuns, runTimes: times, focusRun: "workflow_run_g" })).toContain('data-focus="true"');
    expect(show({ graphRuns, runTimes: times })).not.toContain('data-focus="true"');
  });
  it("leaves what replies do to the reply box, so the row says it once", () => {
    expect(show({ graphRuns, runTimes: times, onOpenGraphRun: () => undefined })).not.toContain("Replies here");
  });
  it("marks a turn started in Graph with one message", () => {
    const html = show({ startedInGraph: new Set(["run_2"]), runTimes: times });
    expect(html).toContain('data-testid="chat-from-graph"');
    expect(html).toContain("Started in Graph");
    expect(html.split('data-testid="chat-from-graph"')).toHaveLength(2);
  });
  it("adds nothing when no run was started in Graph", () => {
    const html = show({ runTimes: times });
    expect(html).not.toContain("chat-graph-run");
    expect(html).not.toContain("chat-from-graph");
  });
});
