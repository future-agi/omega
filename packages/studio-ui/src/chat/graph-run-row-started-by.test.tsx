// Deterministic fixtures only: a run with an input that is no message, started by an API client or a schedule, reads in
// the chat with its full Started by line: the userId the caller sent (labelled as such), and a deleted schedule marked
// deleted. A run started in Graph keeps its own row words, with no Started by line.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Transcript } from "./Transcript.js";

const show = (graphRuns: readonly unknown[]) => renderToStaticMarkup(
  <Transcript messages={[]} navigation={[]} title="Support" loading={false} showTools={false} actions={false}
    onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined} graphRuns={graphRuns as never} runTimes={new Map()} />
);
const run = (startedBy: unknown) => ({ id: "run_g", createdAt: "2026-11-24T10:05:00Z", summary: "order_id A-1003", result: "Result: ok", startedBy });

describe("a non-message run's row in the chat names who started it in full", () => {
  it("an API client, with the userId it sent", () => {
    const html = show([run({ kind: "api", userId: "api-client-7" })]);
    expect(html).toContain('data-testid="chat-graph-started-by"');
    expect(html).toContain("Started by API client");
    expect(html).toContain("User ID (sent by the caller): api-client-7");
    expect(html).not.toMatch(/\bYou\b|Started in Graph|\blocal\b/u);
  });
  it("a deleted schedule, marked deleted", () => {
    const html = show([run({ kind: "schedule", schedule: { id: "c", entry: "support", cron: "0 6 * * *", timezone: "UTC", deleted: true } })]);
    expect(html).toContain("Started by schedule 0 6 * * * (deleted)");
  });
  it("no Started by line for a run started in Graph", () => {
    expect(show([run({ kind: "person", via: "graph" })])).not.toContain("chat-graph-started-by");
  });
});
