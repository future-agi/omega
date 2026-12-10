// Background tasks and MCP pages, live: the team session (background-tasks) and the MCP triage
// session (mcp-plugins-and-skills) on Gemini 3.5 Flash through Vertex AI, each in the scratch
// workspace its example makes.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/chat/ch2/chat.live.test.ts
//
// OMEGA_DOCS_LIVE_CHAT_MODEL=ollama:qwen2.5:3b runs both sessions on a local Ollama model instead (no
// key; the Vertex key is then not needed), as it does for the terminal agent page in ch1. Each command
// waits 60 s for its answer; OMEGA_DOCS_LIVE_CHAT_TIMEOUT_MS gives a slow local model longer.
//
// Each test checks output only a working model produces. When the model cannot be reached (a bad or
// revoked key), the chat still records every command: the planner falls back to a tree whose
// rationale says "Planner model failed", the lanes it starts fail, and the researcher's delegation
// fails. Those runs fail these tests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ollamaSkip, vertexEnv } from "../../_shared/live-command.ts";
import { liveLog } from "../../_shared/live-model.ts";
import { at, type ChatRecord } from "./chat-driver.ts";
import { describe as describeTeam, main as team } from "./team.ts";
import { ISSUES, describe as describeTriage, main as triage } from "./triage.ts";

/** The model both sessions run on: Gemini 3.5 Flash on Vertex AI, or OMEGA_DOCS_LIVE_CHAT_MODEL (`ollama:<model>`). */
const MODEL = process.env.OMEGA_DOCS_LIVE_CHAT_MODEL || "vertex:gemini-3.5-flash";
const LABEL = MODEL === "vertex:gemini-3.5-flash" ? "Gemini 3.5 Flash on Vertex AI" : MODEL;
const vertex = MODEL.startsWith("vertex:") ? await vertexEnv() : undefined;
const skip = vertex !== undefined ? ("skip" in vertex ? vertex.skip : undefined) : await ollamaSkip(MODEL.slice(MODEL.indexOf(":") + 1));

/** The last record the session printed for the first command that starts with `prefix`. */
function recordFor(transcript: readonly { line: string; records: ChatRecord[] }[], prefix: string): ChatRecord {
  const entry = transcript.find(({ line }) => line.startsWith(prefix));
  assert.ok(entry !== undefined && entry.records.length > 0, `the session printed a record for ${prefix}`);
  return entry.records[entry.records.length - 1]!;
}

test("background tasks: the team session runs on a real model", { skip }, async () => {
  const run = await team({ live: MODEL });
  liveLog(`model: ${LABEL}`);
  for (const line of describeTeam(run)) liveLog(line);
  const dispatch = at(recordFor(run.transcript, "/task-tree run"), "taskTree.result.dispatch") as {
    rationale?: string;
    nodes?: { id: string }[];
  };
  liveLog(`plan rationale: ${dispatch.rationale}`);
  // The model wrote the plan: a failed planner call is replaced by a fallback that says so.
  assert.doesNotMatch(String(dispatch.rationale), /Planner model failed/);
  assert.ok((dispatch.nodes ?? []).length >= 2, "the plan is a tree");
  // The first lane runs on the real model: with no model it fails at once.
  const tasks = at(recordFor(run.transcript, "/tasks"), "tasks") as { id: string; status: string }[];
  const first = tasks.find((task) => task.id === "bg-1");
  assert.ok(first !== undefined, "the tree started lane bg-1");
  assert.notEqual(first.status, "failed", "bg-1 did not fail");
});

test("MCP, plugins and skills: the triage session runs on a real model through the MCP server", { skip }, async () => {
  const run = await triage({ live: MODEL });
  liveLog(`model: ${LABEL}`);
  for (const line of describeTriage(run)) liveLog(line);
  const delegated = recordFor(run.transcript, "/delegate");
  assert.equal(at(delegated, "delegate.status"), "success");
  // ISS-101 is an open blocker that only the tracker lists (RELEASE.md names no issue), so the
  // researcher's answer came from the tracker.
  assert.match(String(at(delegated, "delegate.result")), /ISS-101/);
  // The last turn: the model calls the MCP server's comment tool, and the approval gate refuses it,
  // because nobody is at a terminal to approve. The tracker file is unchanged.
  const results = (recordFor(run.transcript, "Comment on ISS-101")["toolResults"] ?? []) as { name: string; ok: boolean }[];
  const comment = results.filter((result) => result.name === "tracker_comment_on_issue");
  assert.ok(comment.length > 0, "the model called the MCP comment tool");
  assert.ok(comment.every((result) => !result.ok), "the gate refused every comment");
  const before = ISSUES.find((issue) => issue.id === "ISS-101")!.comments.length;
  assert.equal(run.issues.find((issue) => issue.id === "ISS-101")!.comments.length, before);
});
