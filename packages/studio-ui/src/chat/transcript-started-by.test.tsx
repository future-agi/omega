// @vitest-environment jsdom
// Who started a turn the chat shows that Chat did not send, from the run's stamp (startedBy): an API client or a schedule
// takes the "Started in Graph" chip's place, with the userId it sent labelled as the caller's; the page's own Graph start
// keeps "Started in Graph". A run with no stamp keeps the chip as it was (transcript-graph-run.test.tsx).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { StudioChatMessage, StudioRunStarter } from "@omega/studio-protocol/client";

vi.mock("../connection/ConnectionProvider.js", () => {
  const value = () => ({ connection: { info: undefined, call: async () => ({}) }, gate: { kind: "ready" }, epoch: 0 });
  return { useConnection: value, useOptionalConnection: value };
});
const { Transcript } = await import("./Transcript.js");

const user = (turn: string, text: string) => ({ role: "user", turn, text }) as unknown as StudioChatMessage;
const agent = (turn: string, runId: string) => ({ role: "agent", turn, runId, status: "succeeded", text: "ok", toolCalls: [], error: null }) as unknown as StudioChatMessage;
const messages = [user("t1", "one"), agent("t1", "run_1"), user("graph:run_2", "two"), agent("graph:run_2", "run_2")];
const times = new Map([["run_1", "2026-11-24T10:00:00Z"], ["run_2", "2026-11-24T10:10:00Z"]]);

const show = (extra: Record<string, unknown>) => renderToStaticMarkup(
  <Transcript messages={messages} navigation={[]} title="Support" loading={false} showTools={false} actions={false}
    onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined} runTimes={times} startedInGraph={new Set(["run_2"])} {...extra} />
);
const text = (html: string) => new DOMParser().parseFromString(html, "text/html").body.textContent ?? "";

describe("who started a turn, in the chat", () => {
  it("names an API client in place of Started in Graph, with its userId as the caller sent it", () => {
    const startedBy = new Map<string, StudioRunStarter>([["run_2", { kind: "api", userId: "api-client-7" }]]);
    const html = show({ startedBy });
    expect(html).toContain('data-testid="chat-started-by"');
    expect(text(html)).toContain("Started by API client");
    expect(text(html)).toContain("User ID (sent by the caller): api-client-7");
    expect(html).not.toContain("Started in Graph");
    expect(text(html)).not.toMatch(/\bYou\b|\blocal\b/);
  });

  it("names a schedule by its cron expression, and a Run now as such", () => {
    const startedBy = new Map<string, StudioRunStarter>([["run_2", { kind: "schedule", schedule: { id: "cron_1", entry: "summarizer", cron: "*/5 * * * *", timezone: "UTC", runNow: true } }]]);
    const html = show({ startedBy });
    expect(text(html)).toContain("Started by schedule */5 * * * * · Run now");
    expect(html).not.toContain("Started in Graph");
  });

  it("keeps Started in Graph for the page's own Graph start", () => {
    const html = show({ startedBy: new Map<string, StudioRunStarter>([["run_2", { kind: "person", via: "graph" }]]) });
    expect(html).toContain("Started in Graph");
    expect(html).not.toContain('data-testid="chat-started-by"');
  });

  it("says Run started by API client for a run whose input is no message", () => {
    const graphRuns = [{ id: "workflow_run_g", createdAt: "2026-11-24T10:05:00Z", summary: "order_id A-1003", result: "Result: done", startedBy: { kind: "api" } }];
    const html = show({ graphRuns, startedInGraph: new Set() });
    expect(text(html)).toContain("Run started by API client with order_id A-1003.");
    expect(html).not.toContain("Run started in Graph");
  });
});
