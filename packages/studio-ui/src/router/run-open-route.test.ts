// Opening a run from the Runs page or a project's page: a run with no conversation opens on its agent's graph with the run
// selected (`view=graph`), never on the agent's empty Chat; a run with a conversation opens on that conversation.
import { describe, expect, it } from "vitest";
import { runHref, runPageHref } from "../projects/project-words.js";
import { parseRoute } from "./routes.js";

describe("the route a listed run opens on", () => {
  it("opens a run with no conversation on its agent's graph with the run selected", () => {
    const href = runHref({ id: "run_b", threadId: null, entryId: "support-agent" });
    expect(href).toBe("#/e/support-agent?run=run_b&view=graph");
    expect(parseRoute(href!)).toMatchObject({ kind: "entry", entryId: "support-agent", runId: "run_b", view: "graph" });
  });

  it("opens a run on its conversation with the run selected", () => {
    const href = runHref({ id: "run_a", threadId: "thread_1", entryId: "support-agent" });
    expect(href).toBe("#/t/thread_1?run=run_a");
    expect(parseRoute(href!)).toMatchObject({ kind: "thread", threadId: "thread_1", runId: "run_a" });
  });

  it("encodes ids and opens nothing for a run with neither an agent nor a conversation", () => {
    expect(runHref({ id: "run/1", threadId: null, entryId: "a b" })).toBe("#/e/a%20b?run=run%2F1&view=graph");
    expect(runHref({ id: "run_c", threadId: null, entryId: null })).toBeUndefined();
  });

  it("opens a run of no agent or workflow of this project on its own trace, which needs none", () => {
    const run = { id: "run_c", workflowId: "old refund", threadId: null, entryId: null };
    expect(runPageHref(run)).toBe("#/e/old%20refund?run=run_c&view=trace");
    expect(parseRoute(runPageHref(run))).toMatchObject({ kind: "entry", runId: "run_c", view: "trace" });
    expect(runPageHref({ ...run, entryId: "support-agent" })).toBe("#/e/support-agent?run=run_c&view=graph");
    expect(runPageHref({ ...run, threadId: "thread_1" })).toBe("#/t/thread_1?run=run_c");
  });
});
