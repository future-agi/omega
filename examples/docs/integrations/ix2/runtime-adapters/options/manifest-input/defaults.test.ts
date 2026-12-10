// The defaults a manifest fills in, per kind, and the enum check at build time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./defaults.ts";

test("defaults follow the kind, the id is sanitized, and unknown enum values are refused", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const bare = await main();
  assert.equal(bare.id, "nightly-summarizer");
  assert.equal(bare.protocol, "omega-runtime-adapter-bridge/v0");
  assert.deepEqual(bare.requiredCredentialRefs, []);
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.deepEqual(lines.slice(0, 6), [
    'id nightly-summarizer, name "Nightly Summarizer", kind hybrid_runtime',
    "protocols custom; auth api_key; risk high",
    "tags runtime,adapter,bridge; modalities text,event,image,audio,video,file",
    "agent_runtime: agent_run, tool_call, streaming, trace_export, secret_binding",
    "workflow_runtime: agent_run, workflow_run, workflow_resume, tool_call, checkpoint, trace_export, eval_export, secret_binding",
    "tool_runtime: tool_call, trace_export, secret_binding, sandbox"
  ]);
  assert.match(lines[6]!, /^refused: Runtime adapter manifest capabilities is not supported: "telepathy"\./);
});
