import { parseStudioRunAnalytics, studioAuthorization, type StudioRunListPage } from "@omega/studio-protocol";
import { expect, it } from "vitest";
import { startW5 } from "../../e2e/run-protocol-project.js";
import { runAnalyticsLimit } from "./run-stats.js";

it("cuts equal-createdAt runs in the scoped public list's order", async () => {
  const w5 = await startW5({ identity: { mode: "serve" } });
  const previous = runAnalyticsLimit.maxRuns;
  try {
    const since = "2026-01-01T00:00:00.000Z", until = "2026-01-01T01:00:00.000Z";
    for (const [id, owner, status] of [["0", "bob", "cancelled"], ["Z", "alice", "failed"], ["a", "alice", "succeeded"]] as const) {
      const thread = `thread-${id}`;
      w5.devStore.threads.create({ id: thread, entryId: "talk", name: thread, metadata: { owner, "omega:stamped": ["owner"] }, createdAt: since, updatedAt: since });
      w5.devStore.threads.link({ runId: id, threadId: thread, entryId: "talk", createdAt: since });
      w5.devStore.index.start({ id, workflowId: "talk", traceId: id, executionId: id, createdAt: since, startedAt: since,
        workflow: { id: "talk", name: "Talk", nodes: [], edges: [] }, input: { input: {} }, steps: [], checkpoints: [], status }, undefined);
    }
    const scoped = async (suffix: string) => {
      const response = await fetch(`${w5.server.url}/studio/v1/runs${suffix}`, { headers: {
        authorization: studioAuthorization(w5.server.token), "x-omega-thread-scope": JSON.stringify({ owner: "alice" })
      } });
      expect(response.status).toBe(200);
      return response.json();
    };
    runAnalyticsLimit.maxRuns = 1;
    const page = await scoped("?limit=1") as StudioRunListPage;
    expect(page.total).toBe(2);
    expect(page.runs).toHaveLength(1);
    const answer = parseStudioRunAnalytics(await scoped(`/analytics?${new URLSearchParams({ since, until })}`));
    expect(answer).toMatchObject({ truncated: true, read: 1, unreadable: 0 });
    expect(answer.total.statuses[page.runs[0]!.status]).toBe(1);
  } finally {
    runAnalyticsLimit.maxRuns = previous;
    await w5.close();
  }
});
