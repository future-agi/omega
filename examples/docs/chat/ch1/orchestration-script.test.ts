// The fixture drives the real chat tool and checks the model-visible tool result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./orchestration-script.ts";
import { withoutReminders } from "./scripted-model.ts";

function orchestrationResult(requests: readonly { messages: readonly { role: string; content?: unknown }[] }[]): Record<string, unknown> {
  for (const request of [...requests].reverse()) {
    for (const message of [...request.messages].reverse()) {
      if (message.role !== "tool" || typeof message.content !== "string") continue;
      const parsed: unknown = JSON.parse(withoutReminders(message.content));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && "status" in parsed) {
        return parsed as Record<string, unknown>;
      }
    }
  }
  throw new Error("the scripted model received no orchestration result");
}

test("run_orchestration_script returns an exact sandbox checkpoint", { timeout: 90_000 }, async () => {
  const run = await main();
  const result = orchestrationResult(run.requests);
  assert.equal(result.status, run.checkpoint.status);
  if (run.checkpoint.status === "done") {
    assert.equal(result.result, 1);
    assert.equal(run.checkpoint.line, "checkpoint: run_orchestration_script status=done result=1");
    assert.equal(result.result, 1);
  } else {
    assert.equal(run.checkpoint.status, "failed");
    assert.equal(result.reason, "sandbox_unavailable");
    assert.equal(typeof result.error, "string");
    assert.match(result.error as string, /^orchestration scripts need (?:an OS|a runtime-proven macOS) sandbox/u);
    assert.equal(run.checkpoint.line, `checkpoint: run_orchestration_script status=failed reason=sandbox_unavailable error=${result.error}`);
  }
});
