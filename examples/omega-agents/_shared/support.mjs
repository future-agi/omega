/**
 * Plumbing the two Omega Agents examples share. None of it is Omega: the agent harness lives in
 * packages/agent-harness, and these helpers only copy fixture files, pick the model and read tool
 * results back out of a model request.
 *
 *   prepareWorkspace(fixture, dir?)   copy a fixture folder into a new (or empty) workspace directory
 *   exampleModel(respond, options)    the scripted model, or a live one when OMEGA_LIVE_VERTEX=1 / OMEGA_LIVE_MODEL is set
 *   call, firstUserText, hasResult, resultText, resultJson   build tool calls and read what came back
 *   collect(handle, input)            run one invocation through handle.stream and keep every event
 *   snapshotFiles(root)               every visible file under root with its sha256, for before/after checks
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createLiveModel, functionModel, isLive, liveModelName, liveModelSpec, withCallBudget } from "@omega/core/testing";

/**
 * Copy `fixture` into a workspace and return the workspace's real path. With `dir`, that directory is
 * used (created when missing, refused when it already holds files); without it, a new directory under
 * the OS temp directory. The workspace is kept, so you can open what the agent wrote.
 */
export function prepareWorkspace(fixture, dir, prefix = "omega-agents-example-") {
  let root;
  if (dir) {
    mkdirSync(dir, { recursive: true });
    if (readdirSync(dir).length > 0) throw new Error(`${dir} is not empty; pass a new or empty directory`);
    root = dir;
  } else {
    root = mkdtempSync(join(tmpdir(), prefix));
  }
  cpSync(fixture, root, { recursive: true });
  // The harness compares real paths (macOS reaches /var/folders through a symlink).
  return realpathSync(root);
}

/**
 * The model for an example: `functionModel` answers every call from `respond(request)`, with no key and
 * no network. With OMEGA_LIVE_VERTEX=1 (or OMEGA_LIVE_MODEL=<vendor>:<model>) it is that real model
 * instead, capped at `maxLiveCalls` calls; a live model decides for itself, so the run may differ.
 */
export function exampleModel(respond, { id, maxLiveCalls }) {
  if (!isLive()) return functionModel({ id, respond });
  return withCallBudget(createLiveModel(liveModelSpec()), { maxCalls: maxLiveCalls, label: id });
}

/** The live model's name, or "scripted" for a keyless run. */
export function modelLabel() {
  return liveModelName() ?? "scripted";
}

/** One tool call the scripted model asks for. Call ids are unique within a conversation. */
export const call = (id, name, args) => ({ id, name, arguments: args });

/** The task the agent was given: the first user message of the request. */
export function firstUserText(request) {
  const message = request.messages.find((item) => item.role === "user");
  return typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");
}

const toolMessage = (request, callId) => request.messages.find((item) => item.role === "tool" && item.toolCallId === callId);

/** True when the request already holds the result of call `callId`. */
export const hasResult = (request, callId) => toolMessage(request, callId) !== undefined;

/** The text the runtime sent back for call `callId` (a result, or the error or denial the model sees). */
export function resultText(request, callId) {
  const message = toolMessage(request, callId);
  return typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");
}

/** The result of call `callId` as JSON, or undefined when it was an error or a denial. */
export function resultJson(request, callId) {
  try {
    return JSON.parse(resultText(request, callId));
  } catch {
    return undefined;
  }
}

/** Run one invocation through `handle.stream` and return its events and its result. */
export async function collect(handle, input) {
  const events = [];
  for await (const event of handle.stream(input)) events.push(event);
  const finish = events.at(-1);
  if (finish?.type !== "finish") throw new Error("the stream ended without a finish event");
  return { events, result: finish.result };
}

/** Every visible file under `root` (dot folders such as .omega skipped) mapped to its sha256. */
export function snapshotFiles(root) {
  const out = {};
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out[relative(root, full)] = createHash("sha256").update(readFileSync(full)).digest("hex");
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

/** Files added, removed or changed between two snapshots, sorted. */
export function changedFiles(before, after) {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names].filter((name) => before[name] !== after[name]).sort();
}
