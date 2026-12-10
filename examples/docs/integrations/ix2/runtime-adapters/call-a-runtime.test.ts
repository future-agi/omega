// The bridge: one POST with the protocol packet and the credential as a bearer header (never in the
// body), then a status GET on the templated URL. A required credential that does not resolve blocks
// the call before anything is sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startStandInRuntime } from "./stand-in-runtime.ts";
import { main } from "./call-a-runtime.ts";
import { TOKEN, main as output } from "./call-a-runtime-output.ts";

test("the job is accepted, then polled to success, with the token only in the header", async (t) => {
  t.mock.method(console, "log", () => {});
  const runtime = await startStandInRuntime({ token: TOKEN });
  try {
    const { sent, polled } = await main(runtime.url, { SUMMARIZER_TOKEN: TOKEN });
    assert.equal(sent.invocation.status, "accepted");
    assert.equal(polled.invocation.status, "succeeded");
    assert.equal(runtime.requests[0]!.headers["x-omega-runtime-adapter"], "incident-summarizer");
    assert.equal(runtime.requests[1]!.headers["x-omega-runtime-adapter-invocation"], "incident-42");
    assert.equal(runtime.requests.some((request) => request.raw.includes(TOKEN)), false);
    assert.equal(JSON.stringify(sent.request).includes(TOKEN), false, "the recorded request holds no secret");
  } finally {
    await runtime.close();
  }
});

test("without the variable, dispatch is blocked and the runtime is never called", async (t) => {
  t.mock.method(console, "log", () => {});
  const runtime = await startStandInRuntime({ token: TOKEN });
  try {
    const { sent, polled } = await main(runtime.url, {});
    assert.equal(sent.invocation.status, "failed");
    assert.equal(sent.response.blocked, true);
    assert.equal(sent.invocation.output, "Runtime adapter dispatch was blocked because a required credential could not be resolved.");
    assert.equal(polled.invocation.status, "failed");
    assert.equal(runtime.requests.length, 0);
  } finally {
    await runtime.close();
  }
});

test("the output script prints what the runtime received", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "dispatch: accepted",
    "poll: succeeded: Summary for incident-42: two services restarted, no data lost.",
    "runtime got: POST /invoke, protocol omega-runtime-adapter-bridge/v0, adapter incident-summarizer",
    '  invocation: incident-42 agent_run "Summarize the incident"',
    "  authorization: Bearer <token>",
    "  credential evidence: credential:summarizer-token resolved, value sent in body: false",
    "runtime got: GET /status/incident-42"
  ]);
});
