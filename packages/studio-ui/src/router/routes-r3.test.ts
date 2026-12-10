// A subagent's deep link on a thread: `subagentDeepLink` builds the thread's route when the panel is on a thread, so
// the copied link opens the same thread (with the run and the subagent), and the entry's route otherwise.
import { describe, expect, it } from "vitest";
import { parseRoute, subagentDeepLink } from "./routes.js";

describe("the subagent deep link on a thread", () => {
  it("builds the thread's hash when a thread is named", () => {
    expect(subagentDeepLink("support", "run_7", "sess_2", "thread_1")).toBe("#/t/thread_1?run=run_7&subagent=sess_2");
    expect(parseRoute(subagentDeepLink("support", "run 7", "s/2", "t 1"))).toEqual({ kind: "thread", threadId: "t 1", runId: "run 7", xray: 0, subagent: "s/2" });
  });

  it("builds the entry's hash without a thread", () => {
    expect(subagentDeepLink("support", "run_7", "sess_2", undefined)).toBe("#/e/support?run=run_7&subagent=sess_2");
  });
});
