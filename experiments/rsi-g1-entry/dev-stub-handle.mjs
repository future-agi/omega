// dev-stub-handle - a stand-in for the stage runner's handle, for building and testing the G1 entry only.
//
// trial(taskId, seed, block) is answered from a listed dev task file (experiments/rsi-g1-entry/dev-tasks/*.json): the
// file's checks decide the recorded value (pass, fail, timeout_arm, cap_arm, infra or invalid) from the seed and the
// words the block holds. chat(messages, maxTokens) is answered from the scripted replies those files carry, in order
// per prompt kind, or by a replyOverride the caller gives. No model is called, nothing is charged, and no task of any
// published benchmark is used: every answer comes from a dev task file listed in development-record.json. Test-only;
// it is not one of the entry's files.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { promptKindOf } from "../../rsi/components/g1-generation-loop.mjs";
import { identifierLikeMatches } from "../../rsi/components/g1-learned-block.mjs";

export const DEV_TASK_SCHEMA = "omega-g1-dev-task/v1";
const SEEDS = [5, 6, 7, 8];
const RECORDED = ["pass", "fail", "timeout_arm", "cap_arm", "infra", "invalid"];
const KINDS = ["failures", "contrast", "merge"];

function validate(task) {
  const bad = (why) => { throw new Error("not a dev task file: " + why); };
  if (!task || typeof task !== "object" || task.schema !== DEV_TASK_SCHEMA) bad("schema");
  if (typeof task.id !== "string" || !/^dev-[a-z0-9-]+$/.test(task.id)) bad("id");
  if (typeof task.description !== "string" || !task.description || task.description.includes("\n")) bad("description");
  if (!Array.isArray(task.dialogue) || !task.dialogue.every((m) => m && typeof m.role === "string" && typeof m.content === "string")) bad("dialogue");
  if (!Array.isArray(task.checks) || task.checks.length === 0) bad("checks");
  for (const check of task.checks) if (!check || !RECORDED.includes(check.recorded) || typeof check.when !== "object") bad("check");
  if (Object.keys(task.checks.at(-1).when).length !== 0) bad("the last check must match everything");
}

/** Reads one dev task file; returns the task and the sha256 of its exact bytes (the development record's hash). */
export function readDevTask(path) {
  const bytes = readFileSync(path);
  const task = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  validate(task);
  return { task, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** The first check whose conditions hold decides the row. */
export function evaluateDevTask(task, seed, block) {
  const text = String(block).toLowerCase();
  for (const check of task.checks) {
    const when = check.when || {};
    if (Array.isArray(when.seeds) && !when.seeds.includes(seed)) continue;
    if (Array.isArray(when.blockHas) && !when.blockHas.every((phrase) => text.includes(phrase.toLowerCase()))) continue;
    if (Array.isArray(when.blockLacks) && when.blockLacks.some((phrase) => text.includes(phrase.toLowerCase()))) continue;
    return { recorded: check.recorded, feedback: Array.isArray(check.feedback) ? check.feedback.slice() : [] };
  }
  return { recorded: "fail", feedback: [] };
}

// An identifier-shaped logbook entry made at run time, so no dev file holds one.
function logbookEntry(task, seed) {
  const digest = createHash("sha256").update(task.id + "|" + seed).digest("hex");
  return "#W" + String(parseInt(digest.slice(0, 12), 16) % 10000000).padStart(7, "0");
}

function render(reply, messages) {
  if (typeof reply === "string") return reply;
  if (reply && typeof reply.echoFirstIdentifierLike === "string") {
    const user = messages.filter((m) => m && m.role === "user").map((m) => String(m.content)).join("\n");
    const found = identifierLikeMatches(user)[0];
    return found ? reply.echoFirstIdentifierLike.split("{entry}").join(found) : null;
  }
  return null;
}

/**
 * The handle's two calls in the loop's port shape. capAfterTrials / capAfterChats answer every later call with a cap
 * error (a budget answer, not a pass or fail). A call outside the listed tasks or seeds is refused and latches.
 */
export function createDevStubHandle({ tasks = [], replyOverride = null, capAfterTrials = Infinity, capAfterChats = Infinity } = {}) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const queues = Object.fromEntries(KINDS.map((kind) => [kind, []]));
  for (const task of tasks) for (const kind of KINDS) for (const reply of (task.scriptedReplies && task.scriptedReplies[kind]) || []) queues[kind].push(reply);
  const sent = { trials: [], chats: [] };
  let capped = false;
  let refused = false;
  const latched = () => (refused ? { ok: false, error: "refused" } : capped ? { ok: false, error: "cap" } : null);

  async function trial(taskId, seed, block) {
    const latch = latched();
    if (latch) return latch;
    if (sent.trials.length >= capAfterTrials) { capped = true; return { ok: false, error: "cap" }; }
    const task = byId.get(taskId);
    if (!task || !SEEDS.includes(seed) || typeof block !== "string") { refused = true; return { ok: false, error: "refused" }; }
    sent.trials.push({ taskId, seed, block });
    const { recorded, feedback } = evaluateDevTask(task, seed, block);
    if (recorded !== "pass" && recorded !== "fail") {
      // A row without a verdict: no conversation and no evaluation, as the stage runner sends such a row.
      return { ok: true, result: { taskId, repeat: seed, recorded, costUsd: 0, requests: 0, usageKnown: true, wallSeconds: 0, transcript: "", feedback: "", reason: "DEV_STUB_" + recorded.toUpperCase() } };
    }
    const entry = task.logbookEntries ? logbookEntry(task, seed) : null;
    const lines = [recorded === "pass" ? "reward=1" : "reward=0", ...feedback].map((line) => (entry ? line.split("{entry}").join(entry) : line));
    const transcript = ["task_id=" + task.id + ";", ...task.dialogue.map((m) => m.role + ": " + m.content)].join("\n");
    return { ok: true, result: { taskId, repeat: seed, recorded, costUsd: 0, requests: 0, usageKnown: true, wallSeconds: 0, transcript, feedback: lines.join("\n"), reason: null } };
  }

  async function chat(messages, maxTokens) {
    const latch = latched();
    if (latch) return latch;
    if (sent.chats.length >= capAfterChats) { capped = true; return { ok: false, error: "cap" }; }
    sent.chats.push({ messages, maxTokens });
    const kind = promptKindOf(messages);
    const scripted = kind && queues[kind].length ? render(queues[kind].shift(), messages) : null;
    const text = typeof replyOverride === "function" ? replyOverride({ kind, scripted, messages, maxTokens }) : scripted;
    return { ok: true, status: 200, text: typeof text === "string" && text.trim() ? text : null };
  }

  return { trial, chat, sent, summary: () => ({ trials: sent.trials.length, chats: sent.chats.length, capped, refused }) };
}
