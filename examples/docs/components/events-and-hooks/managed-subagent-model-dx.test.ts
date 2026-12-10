import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { withReplay } from "@omega/core/testing";
import { main } from "./managed-subagent-model.ts";

test("a local managed task routes its member call and reports the serving model", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [] }, main);
  const { outcome, lead, researcher } = result;

  assert.deepEqual(requests, []);
  assert.equal(outcome.kind, "completed");
  assert.deepEqual(outcome.result.subagentModel, {
    providerId: "scripted", modelId: "researcher", policy: "allowed-list"
  });
  assert.equal(outcome.result.finalMessage?.text, "Bees share locations with a waggle dance.");
  assert.equal(lead.calls, 2);
  assert.deepEqual(lead.requests[0]?.tools.map(({ name }) => name), ["research"]);
  assert.match(String(lead.requests[1]?.messages.find(({ role }) => role === "tool")?.content),
    /A waggle dance\./);
  assert.equal(researcher.calls, 1);
  assert.deepEqual(researcher.requests[0]?.messages.filter(({ role }) => role === "user")
    .map(({ content }) => content), ["How do bees share locations?"]);
});

test("an unlisted managed member model is denied before any model call", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [] }, () => main("scripted/alternate"));
  const { outcome, lead, researcher } = result;

  assert.deepEqual(requests, []);
  assert.equal(outcome.kind, "denied");
  assert.equal(outcome.result.failureCode, "subagent_model_not_allowed");
  assert.match(outcome.reason, /scripted\/alternate.*scripted\/researcher/);
  assert.deepEqual([lead.calls, researcher.calls], [0, 0]);
});

test("a malformed managed allow-list entry identifies the invalid field before dispatch", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: [] }, () =>
    main("scripted/researcher", ["scripted/researcher", "scripted/not valid"]));
  const { outcome, lead, researcher } = result;

  assert.equal(outcome.kind, "denied");
  assert.equal(outcome.result.failureCode, "subagent_model_invalid");
  assert.match(outcome.reason, /subagentModelPolicy\.modelIds\[1\]/);
  assert.deepEqual([lead.calls, researcher.calls], [0, 0]);
});

test("a reported model mismatch flags the trace and receipt without blocking the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [] }, () =>
    main(undefined, undefined, "researcher-v2"));
  const { outcome, researcher } = result;

  assert.deepEqual(requests, []);
  assert.equal(researcher.calls, 1);
  assert.equal(outcome.kind, "completed");
  assert.deepEqual(outcome.result.subagentModel, {
    providerId: "scripted", modelId: "researcher-v2", policy: "allowed-list", servedModelMismatch: true
  });
  assert.equal(outcome.result.finalMessage?.text, "Bees share locations with a waggle dance.");
  assert.deepEqual(log.mock.calls[0]?.arguments, ["model.subagent.served: servedModelMismatch=true"]);
});


test("a listed model that the host cannot resolve points callers to a registered id", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [] }, () =>
    main("scripted/alternate", ["scripted/alternate"]));
  const { outcome, lead, researcher } = result;
  const hint = 'The host cannot resolve subagentModelId "scripted/alternate". ' +
    "Send a provider/model id that one of the host's model providers registers.";

  assert.deepEqual(requests, []);
  assert.equal(outcome.kind, "denied");
  assert.equal(outcome.result.failureCode, "model_override_unsupported");
  assert.equal(outcome.reason, hint);
  assert.deepEqual([lead.calls, researcher.calls], [0, 0]);
  assert.deepEqual(log.mock.calls[0]?.arguments, ["model_override_unsupported", hint]);
});

test("an explicit managed selection without a resolver is denied before dispatch", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [] }, () =>
    main(undefined, undefined, undefined, false));
  const { outcome, lead, researcher } = result;

  assert.deepEqual(requests, []);
  assert.equal(outcome.kind, "denied");
  assert.equal(outcome.result.failureCode, "model_override_unsupported");
  assert.deepEqual([lead.calls, researcher.calls], [0, 0]);
});

for (const [flag, line] of [
  ["--unlisted-model", 'subagent_model_not_allowed Subagent model "scripted/alternate" is not in the allowed list: scripted/researcher.'],
  ["--invalid-list", "subagent_model_invalid subagentModelPolicy.modelIds[1] must not contain whitespace."],
  ["--no-resolver", "model_override_unsupported The host does not support explicit subagentModelId overrides. " +
    "Omit subagentModelId and use the inherit policy, or ask the host operator to enable overrides."]
] as const) {
  test(`the keyless managed example prints the denial for ${flag}`, () => {
    const file = fileURLToPath(new URL("./managed-subagent-model.ts", import.meta.url));
    const stdout = execFileSync(process.execPath, [file, flag], { encoding: "utf8" });
    assert.equal(stdout, `${line}\n`);
  });
}
