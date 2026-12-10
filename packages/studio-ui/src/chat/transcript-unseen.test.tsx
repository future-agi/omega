// "It did not see the earlier messages" is said on a Graph run, or a turn started in Graph, only when a chat message
// comes before it: Graph runs above it are not earlier messages.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioChatMessage } from "@omega/studio-protocol/client";
import { Transcript } from "./Transcript.js";

const user = (turn: string, text: string) => ({ role: "user", turn, text }) as unknown as StudioChatMessage;
const agent = (turn: string, runId: string) => ({ role: "agent", turn, runId, status: "succeeded", text: "ok", toolCalls: [], error: null }) as unknown as StudioChatMessage;
const graphRun = (id: string, createdAt: string) => ({ id, createdAt, summary: "order A-1001", result: "Result: shipped" });
const render = (props: Record<string, unknown>) => renderToStaticMarkup(
  <Transcript navigation={[]} title="Support" loading={false} showTools={false} actions={false}
    onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined} messages={[]} {...props} />
);
const unseenRows = (html: string) => html.match(/data-testid="chat-(graph|from-graph)-unseen"/g)?.length ?? 0;

describe("a Graph run that follows only other Graph runs", () => {
  it("does not say it missed earlier messages when no chat message is above it", () => {
    const html = render({ graphRuns: [graphRun("run_g1", "2026-11-24T09:00:00Z"), graphRun("run_g2", "2026-11-24T09:05:00Z")] });
    expect(unseenRows(html), "unseen marks").toBe(0);
  });
  it("does not say so on a turn started in Graph that follows only Graph runs", () => {
    const html = render({
      messages: [user("t1", "Where is my order?"), agent("t1", "run_1")], runTimes: new Map([["run_1", "2026-11-24T10:00:00Z"]]),
      graphRuns: [graphRun("run_g1", "2026-11-24T09:00:00Z")], startedInGraph: new Set(["run_1"])
    });
    expect(unseenRows(html), "unseen marks").toBe(0);
  });
  it("still says so once a chat message comes before it", () => {
    const html = render({
      messages: [user("t1", "one"), agent("t1", "run_1")], runTimes: new Map([["run_1", "2026-11-24T10:00:00Z"]]),
      graphRuns: [graphRun("run_g1", "2026-11-24T09:00:00Z"), graphRun("run_g2", "2026-11-24T10:05:00Z")]
    });
    expect(unseenRows(html), "unseen marks").toBe(1);
  });
});
