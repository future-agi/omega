// Manifest input: the defaults it fills in, how the task reaches the worker for each taskDelivery,
// what envVarRefs, cwd and timeoutMs do to a real run, and the input it refuses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as defaults } from "./defaults.ts";
import { main as runtimeNoKey } from "./runtime-no-key.ts";
import { main as runtime } from "./runtime.ts";
import { main as taskDelivery } from "./task-delivery.ts";
import { main as validation } from "./validation.ts";

test("only a command: the code-worker defaults, and an id that follows from the content", async (t) => {
  t.mock.method(console, "log", () => {});
  const { minimal, named, lines } = await defaults();
  assert.equal(minimal.adapterId.startsWith("worker-adapter-"), true);
  assert.equal(lines[4], "same content, same id: true");
  assert.equal(named.adapterId, "typo-fixer");
  assert.deepEqual(named.evidenceContract.expectedEvidence.at(-1), "omega-code-review-receipt/v0");
  assert.deepEqual(Object.keys(named.metadata ?? {}), ["team", "adapterKit", "adapterKitProtocol"]);
});

test("mode is kept, subagentRuntime reaches the profile, and an omitted one is inferred from the command's base name", async (t) => {
  t.mock.method(console, "log", () => {});
  const { minimal, named, profile, inferred, lines } = await defaults();
  assert.equal(minimal.mode, "single_command");
  assert.equal(minimal.subagentRuntime, "shell");
  assert.equal(named.mode, "interactive_terminal");
  assert.equal(named.subagentRuntime, "code-agent");
  assert.equal(profile.runtime, "code-agent", "the profile runs under the runtime the manifest names");
  assert.deepEqual(inferred, [
    "/usr/local/bin/omega -> omega",
    "review-cli -> review-agent",
    "my-coding-cli -> shell"
  ]);
  assert.equal(lines[5], "named: typo-fixer, review_worker, interactive_terminal, roles reviewer");
  assert.equal(
    lines[6],
    "profile runtime: code-agent; inferred: /usr/local/bin/omega -> omega, review-cli -> review-agent, my-coding-cli -> shell"
  );
});

test("memoryScope reaches the subagent profile; secretRefs is kept in the manifest and supplies no value", async (t) => {
  t.mock.method(console, "log", () => {});
  const { named, profile, lines } = await defaults();
  assert.deepEqual(profile.memoryScope, { namespace: "typo-fixer", tags: ["reviews"] });
  assert.deepEqual(named.secretRefs, ["GITHUB_TOKEN"]);
  assert.equal(profile.env, undefined, "a secret named in secretRefs is not copied, even when it is set");
  assert.deepEqual(lines.slice(9), [
    'profile memoryScope: {"namespace":"typo-fixer","tags":["reviews"]}',
    "secretRefs: GITHUB_TOKEN; profile env: {}"
  ]);
});

test("taskDelivery decides where the task goes", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await taskDelivery(), [
    "stdin: args: ; stdin: Fix the flaky test",
    "args: args: --task Fix the flaky test; stdin: ",
    "none: args: ; stdin: "
  ]);
});

test("envVarRefs lets one named variable through, cwd moves the start directory, timeoutMs stops a hung worker", async (t) => {
  t.mock.method(console, "log", () => {});
  const { env, lines } = await runtime({ DEPLOY_REGION: "eu-west-1", UPSTREAM_TOKEN: "placeholder-token" });
  assert.deepEqual(env, { DEPLOY_REGION: "eu-west-1" });
  assert.deepEqual(lines, ["cwd: service", "DEPLOY_REGION: eu-west-1, UPSTREAM_TOKEN: unset", "slow worker: timed_out"]);
});

test("bad input is refused with a message that names the field", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await validation(), [
    "empty command: Delegated worker adapter command is required.",
    "no roles: Delegated worker adapter requires at least one role.",
    "unknown role: Unsupported delegated worker adapter role: architect",
    "unknown capability: Unsupported delegated worker adapter capability: code-edit",
    "negative timeout: timeoutMs must be a positive number.",
    "zero lanes: maxConcurrentLanes must be a positive integer.",
    "fractional patch limit: patchMaxFiles must be a positive integer."
  ]);
});

test("the no-key runner prints what the worker saw", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await runtimeNoKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "cwd: service",
    "DEPLOY_REGION: eu-west-1, UPSTREAM_TOKEN: unset",
    "slow worker: timed_out"
  ]);
});
