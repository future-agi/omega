#!/usr/bin/env node
// g1-handle-channel - the G1 entry's client for the stage runner's handle: one JSON object per line, requests on
// standard output, replies on standard input, one request outstanding at a time.
//
// Why each rule exists: a refused request voids the whole run, so every request is checked BEFORE it is sent (task id
// in the given list, seed an integer 5-8, block an already normalized str of at most 6000 code points, roles system,
// user or assistant, maxTokens an integer clamped to 2000) and a failed check stops the entry locally instead of
// becoming a refusal. Chat content is scrubbed (scrubChatText) so no text names a task in a form the handle refuses.
// A trial reply's recorded value must be one of the six (pass, fail, timeout_arm, cap_arm, infra, invalid): any other
// value, or none, is a contract drift and breaks the channel (reason recorded-value-outside-contract), so a measurement
// never goes on counting it as invalid in silence; the value itself is never repeated.
// A cap error or a refusal latches: later calls are answered locally and nothing more is sent. The end line is last and
// gets no reply. A request counts as sent (its id in stats()) only once its line was written. Non-ASCII is escaped as
// \uXXXX so the line is the same bytes whatever the other side's stdin encoding is.
// The client reads lines through an injected readLine() and writes through an injected write(line, callback), so it
// holds no stream, no network and no environment.

import { fileURLToPath } from "node:url";
import { BLOCK_MAX_CHARS, codePointLength, isNormalizedBlock, scrubChatText } from "../components/g1-learned-block.mjs";
import { G1_SEEDS, RECORDED_VALUE_REASON, recordedValueOf } from "../components/g1-generation-loop.mjs";

export const G1_HANDLE_CHANNEL_PROTOCOL = "omega-g1-handle-channel/v1";
export const CHAT_MAX_TOKENS = 2000;
export const CHAT_ROLES = Object.freeze(["system", "user", "assistant"]);

/** A request failed a check before it was sent (the entry exits 4; nothing reached the stage runner). */
export class G1LocalError extends Error {
  constructor(message) {
    super(message);
    this.name = "G1LocalError";
  }
}

/**
 * The channel broke: end of input, a reply that is not one JSON object, an id that does not match, a bad shape, or a
 * recorded value outside the six. `reason` names the last of these (RECORDED_VALUE_REASON); it is null for the others.
 */
export class G1ChannelError extends Error {
  constructor(message, reason = null) {
    super(message);
    this.name = "G1ChannelError";
    this.reason = reason;
  }
}

export function escapeNonAscii(json) {
  return String(json).replace(/[\u007f-\uffff]/g, (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
}

function clampMaxTokens(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? Math.min(value, CHAT_MAX_TOKENS) : CHAT_MAX_TOKENS;
}

export function createHandleChannel({ readLine, write, taskIds } = {}) {
  const allowed = new Set(taskIds instanceof Set ? taskIds : Array.isArray(taskIds) ? taskIds : []);
  const counts = { trial: { calls: 0, ids: [] }, chat: { calls: 0, ids: [] } };
  let lastId = 0;
  let pending = false;
  let latch = null;
  let ended = false;
  let capped = false;
  let refused = false;
  let sent = 0;

  const writeLine = (message) => new Promise((resolveWrite, rejectWrite) => {
    const line = escapeNonAscii(JSON.stringify(message)) + "\n";
    try {
      write(line, (error) => (error ? rejectWrite(new G1ChannelError("a request could not be written")) : resolveWrite()));
    } catch {
      rejectWrite(new G1ChannelError("a request could not be written"));
    }
  });

  async function readReply(id) {
    for (;;) {
      const line = await readLine();
      if (line === null || line === undefined) throw new G1ChannelError("the channel closed before a reply");
      const text = String(line).trim();
      if (!text) continue;
      let reply;
      try {
        reply = JSON.parse(text);
      } catch {
        throw new G1ChannelError("a reply is not JSON");
      }
      if (!reply || typeof reply !== "object" || Array.isArray(reply)) throw new G1ChannelError("a reply is not one JSON object");
      if (reply.id !== id) throw new G1ChannelError("a reply id does not match its request");
      return reply;
    }
  }

  async function exchange(kind, body) {
    if (pending) throw new G1LocalError("a request is already outstanding");
    pending = true;
    try {
      lastId += 1;
      const id = lastId;
      await writeLine({ id, ...body });
      counts[kind].calls += 1;
      counts[kind].ids.push(id);
      sent += 1;
      return await readReply(id);
    } finally {
      pending = false;
    }
  }

  function errorOf(reply) {
    if (reply.ok === false && typeof reply.error === "string") {
      if (reply.error === "cap") {
        capped = true;
        latch = latch || "cap";
        return { ok: false, error: "cap" };
      }
      refused = true;
      latch = "refused";
      return { ok: false, error: "refused" };
    }
    throw new G1ChannelError("a reply is neither ok nor a known error");
  }

  function open() {
    if (ended) throw new G1LocalError("the handle is closed: the end line was sent");
    return latch ? { ok: false, error: latch } : null;
  }

  async function trial(taskId, seed, block) {
    const latched = open();
    if (latched) return latched;
    if (typeof taskId !== "string" || !allowed.has(taskId)) throw new G1LocalError("a trial for a task outside the given list was stopped before sending");
    if (typeof seed !== "number" || !Number.isInteger(seed) || !G1_SEEDS.includes(seed)) throw new G1LocalError("only the seeds 5, 6, 7 and 8 may be sent");
    if (typeof block !== "string" || codePointLength(block) > BLOCK_MAX_CHARS || !isNormalizedBlock(block)) {
      throw new G1LocalError("a block must be a normalized str of at most 6000 code points");
    }
    const reply = await exchange("trial", { call: "trial", taskId, seed, block });
    if (reply.ok === true) {
      if (!reply.result || typeof reply.result !== "object" || Array.isArray(reply.result)) throw new G1ChannelError("a trial reply has no result object");
      if (recordedValueOf(reply.result) === null) {
        const missing = reply.result.recorded === undefined || reply.result.recorded === null;
        throw new G1ChannelError(missing ? "a trial reply has no recorded value" : "a trial reply's recorded value is not one of the six", RECORDED_VALUE_REASON);
      }
      return { ok: true, result: reply.result };
    }
    return errorOf(reply);
  }

  async function chat(messages, maxTokens) {
    const latched = open();
    if (latched) return latched;
    if (!Array.isArray(messages) || messages.length === 0) throw new G1LocalError("chat messages must be a non-empty list");
    const clean = messages.map((message) => {
      if (!message || typeof message !== "object" || !CHAT_ROLES.includes(message.role) || typeof message.content !== "string") {
        throw new G1LocalError("each chat message must be {role, content} with the role system, user or assistant");
      }
      return { role: message.role, content: scrubChatText(message.content) };
    });
    const reply = await exchange("chat", { call: "chat", messages: clean, maxTokens: clampMaxTokens(maxTokens) });
    if (reply.ok === true) {
      return { ok: true, status: typeof reply.status === "number" ? reply.status : null, text: typeof reply.text === "string" ? reply.text : null };
    }
    return errorOf(reply);
  }

  /** The last line: {id, call: "end", artifactPath, sha256}. It gets no reply and is sent after a cap or a refusal too. */
  async function end(artifactPath, sha256) {
    if (ended) throw new G1LocalError("the end line was already sent");
    if (pending) throw new G1LocalError("a request is already outstanding");
    ended = true;
    lastId += 1;
    await writeLine({ id: lastId, call: "end", artifactPath, sha256 });
    sent += 1;
  }

  function close() {
    ended = true;
  }

  function stats() {
    return {
      trial: { calls: counts.trial.calls, ids: counts.trial.ids.slice() },
      chat: { calls: counts.chat.calls, ids: counts.chat.ids.slice() },
      capped,
      refused,
      sent,
    };
  }

  return { trial, chat, end, close, stats };
}

/** Selftest over an in-memory line pair. It sends chats and error replies only: no trial is answered pass or fail. */
export async function runG1HandleChannelSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => { if (condition) pass += 1; else { fail += 1; console.error("[g1-handle-channel] FAIL " + name); } };
  const pair = (answer) => {
    const queued = [];
    const requests = [];
    return {
      requests,
      readLine: async () => (queued.length ? queued.shift() : null),
      write: (line, callback) => {
        const request = JSON.parse(line);
        requests.push({ line, request });
        if (request.call !== "end") {
          const reply = answer(request);
          if (reply !== undefined) queued.push(typeof reply === "string" ? reply : JSON.stringify(reply));
        }
        callback();
      },
    };
  };
  const rejects = async (promise, type) => { try { await promise; return false; } catch (error) { return error instanceof type; } };

  const chatPair = pair((r) => ({ id: r.id, ok: true, status: 200, text: "x" }));
  const client = createHandleChannel({ readLine: chatPair.readLine, write: chatPair.write, taskIds: ["listed"] });
  const reply = await client.chat([{ role: "user", content: "caf\u00e9 task_id=other; end" }], 99999);
  ok("chat reply passes through", reply.ok === true && reply.status === 200 && reply.text === "x");
  ok("maxTokens clamped to 2000", chatPair.requests[0].request.maxTokens === 2000);
  ok("content scrubbed of task-id positions", !/task_id/.test(chatPair.requests[0].request.messages[0].content));
  ok("line is ASCII", /^[\x20-\x7e]*\n$/.test(chatPair.requests[0].line));
  ok("unlisted task stopped before sending", await rejects(client.trial("other", 5, ""), G1LocalError) && chatPair.requests.length === 1);
  ok("seed outside 5-8 stopped", await rejects(client.trial("listed", 9, ""), G1LocalError));
  ok("unnormalized block stopped", await rejects(client.trial("listed", 5, " x"), G1LocalError));

  const capPair = pair((r) => ({ id: r.id, ok: false, error: "cap" }));
  const capped = createHandleChannel({ readLine: capPair.readLine, write: capPair.write, taskIds: ["listed"] });
  const first = await capped.trial("listed", 5, "");
  const second = await capped.chat([{ role: "user", content: "u" }], 10);
  ok("cap latches", first.error === "cap" && second.error === "cap" && capPair.requests.length === 1 && capped.stats().capped === true);
  await capped.end("artifact.txt", "0".repeat(64));
  ok("end line sent after a cap, and last", capPair.requests.at(-1).request.call === "end" && capPair.requests.length === 2);

  const oddPair = pair((r) => ({ id: r.id, ok: false, error: "something-else" }));
  const odd = createHandleChannel({ readLine: oddPair.readLine, write: oddPair.write, taskIds: ["listed"] });
  ok("unknown error kind is a refusal", (await odd.chat([{ role: "user", content: "u" }], 10)).error === "refused" && odd.stats().refused === true);

  const driftPair = pair((r) => ({ id: r.id, ok: true, result: { recorded: "skipped", transcript: "", feedback: "" } }));
  const drift = createHandleChannel({ readLine: driftPair.readLine, write: driftPair.write, taskIds: ["listed"] });
  ok("a recorded value outside the six breaks the channel with its reason", await (async () => {
    try { await drift.trial("listed", 5, ""); return false; } catch (error) { return error instanceof G1ChannelError && error.reason === RECORDED_VALUE_REASON; }
  })());

  const mismatchPair = pair((r) => ({ id: r.id + 1, ok: true, status: 200, text: "x" }));
  const mismatch = createHandleChannel({ readLine: mismatchPair.readLine, write: mismatchPair.write, taskIds: ["listed"] });
  ok("id mismatch is a channel error", await rejects(mismatch.chat([{ role: "user", content: "u" }], 10), G1ChannelError));
  const silentPair = pair(() => undefined);
  const silent = createHandleChannel({ readLine: silentPair.readLine, write: silentPair.write, taskIds: ["listed"] });
  ok("end of input is a channel error", await rejects(silent.chat([{ role: "user", content: "u" }], 10), G1ChannelError));
  ok("escape keeps the value", JSON.parse(escapeNonAscii(JSON.stringify({ t: "\u{1F41D}\u00e9" }))).t === "\u{1F41D}\u00e9");
  const failing = createHandleChannel({ readLine: async () => null, write: (line, callback) => callback(new Error("closed")), taskIds: ["listed"] });
  ok("a request that could not be written is a channel error and is not counted as sent",
    await rejects(failing.chat([{ role: "user", content: "u" }], 10), G1ChannelError) && failing.stats().chat.calls === 0 && failing.stats().sent === 0);

  console.log("[g1-handle-channel-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  runG1HandleChannelSelftest().then((passed) => { process.exitCode = passed ? 0 : 1; }, () => { process.exitCode = 1; });
}
