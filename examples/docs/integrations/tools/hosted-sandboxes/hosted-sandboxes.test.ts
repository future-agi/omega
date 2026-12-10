// The hosted-sandbox examples, keyless: each runs against a fake server that executes commands.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startFakeDaytona, startFakeE2B } from "@omega/sandbox-hosted-provider/testing";
import { main as daytona } from "./daytona-no-key.ts";
import { main as agent } from "./daytona-agent-no-key.ts";
import { main as live } from "./daytona.ts";
import { main as conformance } from "./conformance-no-key.ts";
import { main as e2b } from "./e2b.ts";
import { main as e2bNoKey } from "./e2b-no-key.ts";

test("the Daytona provider example makes a workspace, runs commands and refuses to leave it", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await daytona(), [
    "python3 hello.py -> hello from the sandbox (exit 0)",
    'failing command -> exit 3, stderr "oops"',
    "outside the workspace -> path_escape"
  ]);
});

test("the agent example runs the model's program in the sandbox and answers from its output", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await agent();
  assert.equal(result.toolResults[0]?.ok, true);
  assert.equal(log.mock.calls[0]!.arguments[0], 'run_python -> {"exitCode":0,"stdout":"1 4 9 16 25\\n","stderr":""}');
  assert.equal(log.mock.calls[1]!.arguments[0], "answer: The program printed 1 4 9 16 25.");
});

test("the E2B example runs a command through the Connect command stream", async (t) => {
  t.mock.method(console, "log", () => {});
  const fake = await startFakeE2B();
  try {
    assert.equal(await e2b({ apiKey: fake.apiKey, apiUrl: fake.url, envdUrl: (id) => `${fake.url}/envd/${id}` }), "42");
    assert.equal(fake.sandboxes.size, 0);
  } finally {
    await fake.close();
  }
});

test("the E2B no-key runner prints the line the page shows", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  assert.equal(await e2bNoKey(), "42");
  assert.equal(log.mock.calls[0]!.arguments[0], "6 * 7 in the sandbox -> 42");
});

test("the conformance example passes every core case on the fake and deletes the machine", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const report = await conformance();
  assert.equal(report.failed, 0);
  assert.equal(log.mock.calls[0]!.arguments[0], "10 passed, 0 failed");
});

test("a wrong key fails the way the service does, naming the variable", async () => {
  const fake = await startFakeDaytona();
  try {
    await assert.rejects(live({ apiKey: "wrong", apiUrl: fake.url }), /DAYTONA_API_KEY/);
  } finally {
    await fake.close();
  }
});
