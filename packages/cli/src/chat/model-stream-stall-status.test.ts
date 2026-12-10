import { MODEL_STREAM_STALL_RETRY_STATUS, ModelStreamStalledError, type ModelStreamEvent } from "@omega/core";
import { describe, expect, it } from "vitest";
import { isTransientChatError } from "./retry-policy.js";
import { handleStreamRender } from "./stream-records.js";

function render(event: ModelStreamEvent): string {
  const buffer: string[] = [];
  handleStreamRender(event, { stdout: { write(value: string) { buffer.push(value); return true; } } }, () => undefined);
  return buffer.join("");
}

describe("model stream stall in the chat transcript", () => {
  it("prints the status line carried by a stall retraction", () => {
    const text = render({
      kind: "model.stream.retracted",
      metadata: { code: "MODEL_STREAM_STALLED", status: MODEL_STREAM_STALL_RETRY_STATUS, retry: 1, maxRetries: 1 }
    });
    expect(text).toContain("Model stream stalled; retrying (1/1)…");
  });

  it("prints nothing for a retraction of another kind", () => {
    expect(render({ kind: "model.stream.retracted", metadata: { reason: "verification_not_passed" } })).toBe("");
  });

  it("does not re-run the whole turn after the stalled call was sent twice", () => {
    expect(isTransientChatError(new ModelStreamStalledError({ phase: "idle", afterMs: 45_000, providerId: "gateway", attempts: 2 }))).toBe(false);
  });
});
