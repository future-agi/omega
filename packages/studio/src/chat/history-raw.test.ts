// Row 28 (fi-security stored-lane ruling, L2): the stored content lane is a masked display copy. A later chat turn's
// history takes a reply's text only from the raw stored step output (object content or a plain string output),
// never from streamed lane text, so masking that copy can never change what the model is sent.
import type { JsonObject, JsonValue } from "@omega/core";
import type { StudioChatTurnInput, StudioRunView } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { historyTextOf, replyOf } from "./attempts.js";
import { StudioChatTree, type StudioChatAttempt } from "./transcript.js";

const agentStep = (status: string, output?: JsonValue) => ({ nodeId: "agent", kind: "agent", status, superstep: 0, startedAt: "t",
  endedAt: "t", input: "x", ...(output === undefined ? {} : { output }) });
const view = (id: string, status: string, steps: unknown[]) => ({ id, status, steps, output: null }) as unknown as StudioRunView;
// What the stored lane holds after masking: a display copy, never model input.
const storedLane: JsonObject[] = [
  { kind: "workflow.model.stream", runtimeRunId: "m", turn: 0, modelStream: { kind: "model.stream.delta", text: "key=[redacted] streamed" } }
];
const turn = (id: string, message: string, after: string | null): StudioChatTurnInput => ({ message, history: [], chat: { turn: id, after } });
function attempt(runId: string, chatTurn: StudioChatTurnInput, run: StudioRunView): StudioChatAttempt {
  const historyText = historyTextOf(run);
  return { runId, turn: chatTurn, reply: replyOf(run, storedLane), ...(historyText === undefined ? {} : { historyText }) };
}

describe("a chat turn's history never takes the stored (masked) lane text", () => {
  it("ROW28-L2-DROP a succeeded run with no raw step output contributes no assistant message, though its display text is streamed", () => {
    const run = view("r1", "succeeded", [agentStep("succeeded")]);
    const first = attempt("r1", turn("t1", "hi", null), run);
    expect(first.reply.text).toBe("key=[redacted] streamed");
    expect(historyTextOf(run)).toBeUndefined();
    expect(new StudioChatTree([first]).historyAfter("r1")).toEqual([{ role: "user", content: "hi" }]);
  });

  it("ROW28-L2-OBJECT a succeeded reply's history text is its raw stored output content, not the lane copy", () => {
    const run = view("r1", "succeeded", [agentStep("succeeded", { content: "key=production", toolResults: [] })]);
    const first = attempt("r1", turn("t1", "hi", null), run);
    expect(new StudioChatTree([first]).historyAfter("r1"))
      .toEqual([{ role: "user", content: "hi" }, { role: "assistant", content: "key=production" }]);
  });

  it("ROW28-L2-STRING a succeeded agent step with a plain string output stays in history as that raw string", () => {
    const run = view("r1", "succeeded", [agentStep("succeeded", "plain production answer")]);
    const first = attempt("r1", turn("t1", "hi", null), run);
    expect(new StudioChatTree([first]).historyAfter("r1"))
      .toEqual([{ role: "user", content: "hi" }, { role: "assistant", content: "plain production answer" }]);
  });

  it("ROW28-L2-CONTROL failed, cancelled and waiting replies stay out of history whatever they streamed", () => {
    for (const status of ["failed", "cancelled", "waiting"]) {
      const run = view("r1", status, [agentStep(status === "waiting" ? "waiting" : status, { content: "partial", toolResults: [] })]);
      const first = attempt("r1", turn("t1", "hi", null), run);
      expect(new StudioChatTree([first]).historyAfter("r1"), status).toEqual([{ role: "user", content: "hi" }]);
    }
  });
});
