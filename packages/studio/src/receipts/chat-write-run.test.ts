// A chat send, edit or retry starts a run: its receipt is filed under that new run (the answer's id), so the run record
// of the turn it started says who started it, and a retry names the run it repeats in its detail, never on the old run.
// Deterministic fixtures only.
import { describe, expect, it } from "vitest";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { describeWrite } from "./write-receipts.js";

const OLD = "workflow_run_old0123456789";
const NEW = "workflow_run_new0123456789";
const THREAD = "thread_0123456789abcdef";

function draft(operationId: string, body: object, params: Record<string, string>) {
  const route = { method: "POST", path: "/studio/v1/x/{id}", group: "api", operationId } as unknown as StudioRoute;
  const context = {
    params, url: new URL(`http://127.0.0.1:4191/studio/v1/threads/${THREAD}/chat`),
    state: { devStore: { threads: { linkOf: () => ({ threadId: THREAD }) } } }
  } as unknown as StudioRouteContext;
  return describeWrite(operationId, route, context, body, params.runId);
}

describe("a chat write's receipt", () => {
  it("files a sent message under the run it started", () => {
    const sent = draft("sendChatMessage", { id: NEW, threadId: THREAD, status: "queued" }, { threadId: THREAD });
    expect(sent).toMatchObject({ action: "write", summary: "Sent a message", runId: NEW, threadId: THREAD });
    expect(sent.detail).toEqual({ status: "queued" });
  });

  it("files an edit under the run it started", () => {
    const edited = draft("editChatMessage", { id: NEW, threadId: THREAD, status: "queued" }, { threadId: THREAD, turnId: "turn_1" });
    expect(edited).toMatchObject({ action: "write", summary: "Edited a message and asked again", runId: NEW, threadId: THREAD });
  });

  it("files a retry under the new run and names the retried run in its detail", () => {
    const retried = draft("retryChatReply", { id: NEW, threadId: THREAD, status: "queued" }, { threadId: THREAD, runId: OLD });
    expect(retried).toMatchObject({ action: "write", summary: "Asked for the reply again", runId: NEW, threadId: THREAD });
    expect(retried.detail).toEqual({ status: "queued", retriedRunId: OLD });
  });

  it("keeps the path's run when the answer names none", () => {
    const retried = draft("retryChatReply", {}, { threadId: THREAD, runId: OLD });
    expect(retried.runId).toBe(OLD);
  });
});
