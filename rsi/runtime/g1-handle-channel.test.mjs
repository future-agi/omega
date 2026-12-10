// T2: the line-channel client of the G1 entry, against an in-process fake line channel. Every trial answer comes
// from a listed dev task file through the dev stub (experiments/rsi-g1-entry/dev-stub-handle.mjs); the server below
// only frames lines and, where a case says so, answers with a cap, a refusal or a broken reply instead.
import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CHAT_MAX_TOKENS,
  CHAT_ROLES,
  G1ChannelError,
  G1LocalError,
  G1_HANDLE_CHANNEL_PROTOCOL,
  createHandleChannel,
  escapeNonAscii,
  runG1HandleChannelSelftest,
} from "./g1-handle-channel.mjs";
import { RECORDED_VALUES } from "../components/g1-generation-loop.mjs";
import { createDevStubHandle, readDevTask } from "../../experiments/rsi-g1-entry/dev-stub-handle.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEV = (name) => join(ROOT, "experiments/rsi-g1-entry/dev-tasks", name + ".json");
const GREENHOUSE = "dev-greenhouse-rota";
const ORCHARD = "dev-orchard-marker";
const TASK_IDS = new Set([GREENHOUSE, ORCHARD]);
// The reason a channel error names when a trial reply's recorded value is outside the six or missing.
const RECORDED_VALUE_REASON = "recorded-value-outside-contract";

function stub() {
  return createDevStubHandle({ tasks: [readDevTask(DEV(GREENHOUSE)).task, readDevTask(DEV(ORCHARD)).task] });
}

// plan: one entry per request that gets a reply; undefined = answer through the stub.
function lineServer(handle, plan = []) {
  const queued = [];
  const waiters = [];
  let closed = false;
  const lines = [];
  const requests = [];
  const deliver = (line) => (waiters.length ? waiters.shift()(line) : queued.push(line));
  const eof = () => { closed = true; while (waiters.length) waiters.shift()(null); };
  const readLine = () => {
    if (queued.length) return Promise.resolve(queued.shift());
    if (closed) return Promise.resolve(null);
    return new Promise((done) => waiters.push(done));
  };
  async function answer(request, forced) {
    const id = request.id;
    if (forced === "cap") return JSON.stringify({ id, ok: false, error: "cap" });
    if (forced === "refused") return JSON.stringify({ id, ok: false, error: "refused" });
    if (forced === "strange") return JSON.stringify({ id, ok: false, error: "budget-exceeded" });
    if (forced === "no-error-field") return JSON.stringify({ id, ok: false });
    if (forced === "mismatch") return JSON.stringify({ id: id + 1, ok: true, status: 200, text: "x" });
    if (forced === "nonjson") return "not json";
    if (forced === "array") return "[1, 2]";
    if (forced === "result-not-object") return JSON.stringify({ id, ok: true, result: "pass" });
    if (forced === "recorded-drifted") return JSON.stringify({ id, ok: true, result: { recorded: "drifted-value-xyz", transcript: "", feedback: "" } });
    if (forced === "recorded-wrong-case") return JSON.stringify({ id, ok: true, result: { recorded: "PASS", transcript: "", feedback: "" } });
    if (forced === "recorded-null") return JSON.stringify({ id, ok: true, result: { recorded: null, transcript: "", feedback: "" } });
    if (forced === "recorded-absent") return JSON.stringify({ id, ok: true, result: { transcript: "", feedback: "" } });
    if (typeof forced === "string" && forced.startsWith("recorded:")) return JSON.stringify({ id, ok: true, result: { recorded: forced.slice(9), transcript: "", feedback: "" } });
    if (forced === "blank-then-reply") { deliver(""); return JSON.stringify({ id, ok: true, status: 200, text: "after a blank line" }); }
    if (request.call === "trial") {
      const out = await handle.trial(request.taskId, request.seed, request.block);
      return JSON.stringify(out.ok ? { id, ok: true, result: out.result } : { id, ok: false, error: out.error });
    }
    const out = await handle.chat(request.messages, request.maxTokens);
    return JSON.stringify(out.ok ? { id, ok: true, status: out.status, text: out.text, costUsd: 0, requests: 0 } : { id, ok: false, error: out.error });
  }
  const write = (line, callback) => {
    lines.push(line);
    const request = JSON.parse(line);
    requests.push(request);
    if (request.call === "end") { callback(); return; }
    const forced = plan.shift();
    if (forced === "eof") { callback(); eof(); return; }
    answer(request, forced).then((reply) => { callback(); deliver(reply); }, (error) => callback(error));
  };
  return { readLine, write, lines, requests };
}

function channel(plan, handle = stub()) {
  const server = lineServer(handle, plan);
  const client = createHandleChannel({ readLine: server.readLine, write: server.write, taskIds: TASK_IDS });
  return { server, client, handle };
}

test("protocol and limits", () => {
  assert.equal(G1_HANDLE_CHANNEL_PROTOCOL, "omega-g1-handle-channel/v1");
  assert.equal(CHAT_MAX_TOKENS, 2000);
  assert.deepEqual([...CHAT_ROLES], ["system", "user", "assistant"]);
});

test("one JSON object per line, ASCII only, ids 1..n, and each reply id is matched", async () => {
  const { server, client } = channel();
  const first = await client.trial(GREENHOUSE, 5, "");
  assert.equal(first.ok, true);
  assert.equal(first.result.recorded, "fail");
  const second = await client.chat([{ role: "system", content: "s" }, { role: "user", content: "caf\u00e9 \u{1F41D}" }], 300);
  assert.equal(second.ok, true);
  assert.equal(second.status, 200);
  const third = await client.trial(ORCHARD, 7, "- a rule");
  assert.equal(third.ok, true);
  assert.deepEqual(server.requests.map((r) => r.id), [1, 2, 3]);
  for (const line of server.lines) {
    assert.ok(line.endsWith("\n"), "a request is one line");
    assert.equal(line.indexOf("\n"), line.length - 1, "no line break inside a request");
    assert.match(line, /^[\x20-\x7e]*\n$/, "non-ASCII is escaped");
    const parsed = JSON.parse(line);
    assert.equal(typeof parsed, "object");
    assert.ok(!Array.isArray(parsed));
  }
  assert.deepEqual(server.requests[0], { id: 1, call: "trial", taskId: GREENHOUSE, seed: 5, block: "" });
  assert.equal(server.requests[1].messages[1].content, "caf\u00e9 \u{1F41D}");
  assert.equal(server.requests[1].maxTokens, 300);
  const stats = client.stats();
  assert.deepEqual(stats.trial, { calls: 2, ids: [1, 3] });
  assert.deepEqual(stats.chat, { calls: 1, ids: [2] });
  assert.equal(stats.capped, false);
  assert.equal(stats.refused, false);
});

test("escapeNonAscii keeps the JSON value and leaves only ASCII", () => {
  const value = { text: "caf\u00e9 \u{1F41D} \u2028" };
  const line = escapeNonAscii(JSON.stringify(value));
  assert.match(line, /^[\x20-\x7e]*$/);
  assert.deepEqual(JSON.parse(line), value);
});

test("a pre-send refusal of an unlisted task id never reaches the channel", async () => {
  const { server, client, handle } = channel();
  await assert.rejects(client.trial("dev-unlisted-task", 5, ""), G1LocalError);
  await assert.rejects(client.trial(7, 5, ""), G1LocalError);
  assert.equal(server.requests.length, 0);
  assert.equal(handle.summary().trials, 0);
});

test("only the seeds 5 to 8, as integers, are sent", async () => {
  for (const seed of [4, 9, "5", true, 5.5, null, undefined]) {
    const { server, client } = channel();
    await assert.rejects(client.trial(GREENHOUSE, seed, ""), G1LocalError, String(seed));
    assert.equal(server.requests.length, 0);
  }
  for (const seed of [5, 6, 7, 8]) {
    const { server, client } = channel();
    const out = await client.trial(GREENHOUSE, seed, "");
    assert.equal(out.ok, true);
    assert.equal(server.requests[0].seed, seed);
  }
});

test("a block is sent only as an already normalized str", async () => {
  for (const block of [null, undefined, 5, ["a"], " a", "a\u0000b", "## Learned guidance\na", "x".repeat(6001), "a task_id=x; b"]) {
    const { server, client } = channel();
    await assert.rejects(client.trial(GREENHOUSE, 5, block), G1LocalError, JSON.stringify(block));
    assert.equal(server.requests.length, 0);
  }
  const { server, client } = channel();
  await client.trial(GREENHOUSE, 6, "\u{1F41D}".repeat(6000));
  assert.equal(typeof server.requests[0].block, "string");
});

test("chat messages must be a non-empty list of {role, content} with an allowed role", async () => {
  for (const messages of [[], "text", [{ role: "tool", content: "x" }], [{ role: "user", content: 5 }], [{ content: "x" }], [null]]) {
    const { server, client } = channel();
    await assert.rejects(client.chat(messages, 100), G1LocalError, JSON.stringify(messages));
    assert.equal(server.requests.length, 0);
  }
  const { server, client } = channel();
  await client.chat([{ role: "system", content: "s" }, { role: "user", content: "u", name: "extra" }, { role: "assistant", content: "a" }], 100);
  assert.deepEqual(server.requests[0].messages, [{ role: "system", content: "s" }, { role: "user", content: "u" }, { role: "assistant", content: "a" }]);
});

test("maxTokens is always an int and never above 2000", async () => {
  const cases = [[5000, 2000], [2000, 2000], [300, 300], [undefined, 2000], [0, 2000], [-3, 2000], [1.5, 2000], ["900", 2000]];
  for (const [given, sent] of cases) {
    const { server, client } = channel();
    await client.chat([{ role: "user", content: "u" }], given);
    assert.equal(server.requests[0].maxTokens, sent, String(given));
    assert.ok(Number.isInteger(server.requests[0].maxTokens));
  }
});

test("outgoing chat content is scrubbed so no text names a task", async () => {
  const { server, client } = channel();
  await client.chat([{ role: "user", content: "see task_id=dev-orchard-unlisted; and task 12 now" }], 100);
  const sent = server.requests[0].messages[0].content;
  assert.doesNotMatch(sent, /task_id|unlisted|task 12/);
  assert.match(sent, /now$/);
});

test("outgoing chat content loses quoted numerals, and a block that holds one is never sent", async () => {
  const { server, client } = channel();
  await client.chat([{ role: "user", content: "the caller said \"12\" and '7' and kept \"x7\"" }], 100);
  assert.equal(server.requests[0].messages[0].content, "the caller said  and  and kept \"x7\"");
  for (const block of ["- say \"12\"", "- read '7' back"]) {
    const { server: idle, client: strict } = channel();
    await assert.rejects(strict.trial(GREENHOUSE, 5, block), G1LocalError, block);
    assert.equal(idle.requests.length, 0);
  }
});

test("outgoing chat content holds neither the marker form nor the labelled form, and a block that holds one is never sent", async () => {
  const { server, client } = channel();
  await client.chat([{ role: "user", content: "see mytask_id=5; and taſk_id: 3 and {\"taskId\": \"12\"} end" }], 100);
  assert.equal(server.requests[0].messages[0].content, "see my and  and {\" } end");
  for (const block of ["- mytask_id=5; rest", "- Keep the taſk_id: 3 rule", "- task\nid=3 rule"]) {
    const { server: idle, client: strict } = channel();
    await assert.rejects(strict.trial(GREENHOUSE, 5, block), G1LocalError, JSON.stringify(block));
    assert.equal(idle.requests.length, 0);
  }
});

test("a request that cannot be written is a channel error, and its id is not counted as sent", async () => {
  const failing = createHandleChannel({ readLine: async () => null, write: (line, callback) => callback(new Error("broken pipe")), taskIds: TASK_IDS });
  await assert.rejects(failing.trial(GREENHOUSE, 5, ""), G1ChannelError);
  assert.deepEqual(failing.stats().trial, { calls: 0, ids: [] });
  assert.equal(failing.stats().sent, 0);
  const throwing = createHandleChannel({ readLine: async () => null, write: () => { throw new Error("closed"); }, taskIds: TASK_IDS });
  await assert.rejects(throwing.chat([{ role: "user", content: "u" }], 10), G1ChannelError);
  assert.deepEqual(throwing.stats().chat, { calls: 0, ids: [] });
  assert.equal(throwing.stats().sent, 0);
  // A request that was written but got no reply was sent: its id is counted.
  const { client } = channel(["eof"]);
  await assert.rejects(client.trial(GREENHOUSE, 5, ""), G1ChannelError);
  assert.deepEqual(client.stats().trial, { calls: 1, ids: [1] });
  assert.equal(client.stats().sent, 1);
});

test("the client latches after a cap: later calls get cap locally and are not sent", async () => {
  const { server, client } = channel(["cap"]);
  assert.deepEqual(await client.trial(GREENHOUSE, 5, ""), { ok: false, error: "cap" });
  assert.deepEqual(await client.trial(GREENHOUSE, 6, ""), { ok: false, error: "cap" });
  assert.deepEqual(await client.chat([{ role: "user", content: "u" }], 10), { ok: false, error: "cap" });
  assert.equal(server.requests.length, 1);
  assert.equal(client.stats().capped, true);
  assert.equal(client.stats().refused, false);
});

test("the client latches after a refusal, and an unknown error kind counts as a refusal", async () => {
  for (const kind of ["refused", "strange"]) {
    const { server, client } = channel([kind]);
    assert.deepEqual(await client.chat([{ role: "user", content: "u" }], 10), { ok: false, error: "refused" });
    assert.deepEqual(await client.trial(GREENHOUSE, 5, ""), { ok: false, error: "refused" });
    assert.equal(server.requests.length, 1);
    assert.equal(client.stats().refused, true);
  }
});

test("a broken reply is a channel error", async () => {
  for (const kind of ["no-error-field", "mismatch", "nonjson", "array", "result-not-object", "eof"]) {
    const { client } = channel([kind]);
    await assert.rejects(client.trial(GREENHOUSE, 5, ""), G1ChannelError, kind);
  }
  assert.equal(new G1ChannelError("x").reason, null);
});

test("a trial reply whose recorded value is outside the six, or missing, breaks the channel with the reason recorded-value-outside-contract", async () => {
  for (const [kind, message] of [
    ["recorded-drifted", "a trial reply's recorded value is not one of the six"],
    ["recorded-wrong-case", "a trial reply's recorded value is not one of the six"],
    ["recorded-null", "a trial reply has no recorded value"],
    ["recorded-absent", "a trial reply has no recorded value"],
  ]) {
    const { server, client } = channel([kind]);
    let caught = null;
    try {
      await client.trial(GREENHOUSE, 5, "");
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof G1ChannelError, kind);
    assert.equal(caught.reason, RECORDED_VALUE_REASON, kind);
    assert.equal(caught.message, message, kind);
    assert.ok(!caught.message.includes("drifted-value-xyz"), "the value is never repeated");
    assert.deepEqual(client.stats().trial, { calls: 1, ids: [1] }, "the request was sent");
    assert.equal(server.requests.length, 1);
  }
  // Each of the six comes back as it is.
  for (const value of RECORDED_VALUES) {
    const { client } = channel(["recorded:" + value]);
    const out = await client.trial(GREENHOUSE, 5, "");
    assert.equal(out.ok, true, value);
    assert.equal(out.result.recorded, value);
  }
});

test("blank lines between replies are skipped", async () => {
  const { client } = channel(["blank-then-reply"]);
  const out = await client.chat([{ role: "user", content: "u" }], 10);
  assert.equal(out.text, "after a blank line");
});

test("a chat reply with null text or a non-200 status comes back as it is, for the loop to count as no proposal", async () => {
  const handle = createDevStubHandle({ tasks: [readDevTask(DEV(GREENHOUSE)).task], replyOverride: () => null });
  const { client } = channel([], handle);
  const out = await client.chat([{ role: "user", content: "u" }], 10);
  assert.deepEqual(out, { ok: true, status: 200, text: null });
});

test("one request at a time", async () => {
  const { client } = channel();
  const first = client.trial(GREENHOUSE, 5, "");
  await assert.rejects(client.trial(GREENHOUSE, 6, ""), G1LocalError);
  assert.equal((await first).ok, true);
});

test("the end line is last, gets no reply, and is sent after a cap too", async () => {
  const { server, client } = channel(["cap"]);
  await client.trial(GREENHOUSE, 5, "");
  const digest = "ab".repeat(32);
  await client.end("out/artifact.txt", digest);
  const last = server.requests.at(-1);
  assert.deepEqual(last, { id: 2, call: "end", artifactPath: "out/artifact.txt", sha256: digest });
  await assert.rejects(client.trial(GREENHOUSE, 5, ""), G1LocalError);
  await assert.rejects(client.end("out/artifact.txt", digest), G1LocalError);
  assert.equal(server.requests.length, 2);
});

test("the channel selftest passes", async () => {
  assert.equal(await runG1HandleChannelSelftest(), true);
});
