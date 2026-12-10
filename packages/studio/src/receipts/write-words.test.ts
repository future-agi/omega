// A write's receipt summary is what the page's run record shows (verdict S1-r10; STUDIO-10X §4 and calm rule 9): it
// says turn, conversation and pause point, never run, thread or breakpoint, and it names no id, not even the route's.
import { describe, expect, it } from "vitest";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { describeWrite } from "./write-receipts.js";

const RUN = "workflow_run_0123456789abcdef";
const THREAD = "thread_0123456789abcdef";

function summary(operationId: string, body: object, params: Record<string, string> = {}): string {
  const route = { method: "POST", path: "/studio/v1/x/{id}", group: "api", operationId } as unknown as StudioRoute;
  const context = {
    params, url: new URL(`http://127.0.0.1:4191/studio/v1/runs/${RUN}/x?thread=${THREAD}`),
    state: { devStore: { threads: { linkOf: () => ({ threadId: THREAD }) } } }
  } as unknown as StudioRouteContext;
  return describeWrite(operationId, route, context, body, params.runId).summary;
}

describe("a write's words in the run record", () => {
  const said = [
    summary("createThreadRun", { id: RUN, threadId: THREAD, entryId: "support", status: "queued" }, { threadId: THREAD }),
    summary("createRun", { id: RUN, status: "queued" }),
    summary("cancelRun", { status: "cancelled" }, { runId: RUN }),
    summary("continueRun", { status: "running" }, { runId: RUN }),
    summary("resumeRun", { status: "running" }, { runId: RUN }),
    summary("putRunBreakpoints", { breakpoints: { before: ["final"], after: [] } }, { runId: RUN }),
    summary("putRunBreakpoints", { breakpoints: { before: [], after: [] } }, { runId: RUN }),
    summary("createThread", { id: THREAD, name: "My order A-1001 never arrived" }),
    summary("createThread", { id: THREAD }),
    summary("updateThread", { name: "Refunds" }, { threadId: THREAD }),
    summary("deleteThread", { threadId: THREAD, deletedRunIds: [RUN, RUN] }, { threadId: THREAD }),
    summary("copyThread", { id: THREAD, name: "Refunds (copy)" }, { threadId: THREAD }),
    summary("sendChatMessage", {}, { threadId: THREAD }),
    summary("retryChatReply", {}, { threadId: THREAD, runId: RUN }),
    summary("addDatasetRow", {}, { datasetName: "support" }),
    summary("activatePresetVersion", {}, { presetId: "preset_1" }),
    summary("someLaterWrite", {}, { runId: RUN })
  ];

  it("says turn, conversation and pause point", () => {
    expect(said.slice(0, 12)).toEqual([
      "Started a turn of support", "Started a turn of an agent", "Cancelled the turn", "Continued the turn",
      "Continued the turn with a decision", "Set pause points before final", "Cleared the turn's pause points",
      "Started the conversation My order A-1001 never arrived", "Started the conversation", "Renamed the conversation to Refunds",
      "Deleted the conversation and 2 turns", "Copied the conversation to Refunds (copy)"
    ]);
    expect(said.slice(12)).toEqual(["Sent a message", "Asked for the reply again", "Added a test", "Chose a version of a setting", "Made a change in Studio"]);
  });

  it("never says run, thread, breakpoint or receipt, and names no id or route", () => {
    for (const words of said) {
      expect(words).not.toMatch(/\b[Rr]uns?\b|[Tt]hread|[Bb]reakpoint|[Rr]eceipt|workflow_run_|\/studio\/|POST|preset_/);
    }
  });
});
