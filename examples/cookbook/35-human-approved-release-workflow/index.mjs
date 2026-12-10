/**
 * Cookbook 35: a human-approved release workflow. An agent drafts the release notes, the workflow
 * stops at an approval gate, and a release manager approves or rejects it from a terminal with the
 * `omega` CLI, in a different process. Only an approved release reaches the publish branch.
 *
 * Your service starts the release (through the SDK, where the model is) and saves the waiting run
 * to .omega/workflow-runs.json. The release manager runs `omega workflow approvals`, then
 * `omega workflow approve <runId>` or `approve --reject`, which resumes the run in the CLI process
 * and saves it back. A branch edge on `output.approved` picks publish or hold. Then your service
 * reads the finished run and acts on it.
 *
 * Keyless by default. With OMEGA_LIVE_VERTEX=1 the release writer runs on Gemini through Vertex
 * AI: one model call per release, two in total. The approval steps never call a model.
 *
 *     node examples/cookbook/35-human-approved-release-workflow/index.mjs
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FileWorkflowRunStore, createOmega } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

// 1. The graph and the agent are JSON files, so the CLI can read them too. The graph has two
//    output nodes and no outputNodeId: the run's output is whichever of them ran last.
export const RELEASE_WORKFLOW = JSON.parse(readFileSync(new URL("./release.workflow.json", import.meta.url), "utf8"));
export const WRITER_SPEC = JSON.parse(readFileSync(new URL("./release-writer.agent.json", import.meta.url), "utf8"));

export const RELEASES = [
  { version: "2.4.0", changes: ["Faster cold start", "Fixes the login redirect loop"] },
  { version: "2.5.0", changes: ["Drops Node 20", "New CSV export"] }
];

// 2. The scripted release writer. It reads the version and changes out of the prompt the draft
//    node's input template built ("Version 2.4.0. Changes: [...]").
function draftNotes(request) {
  const prompt = request.messages.findLast((message) => message.role === "user")?.content ?? "";
  const match = /^Version (\S+)\. Changes: (\[.*\])$/s.exec(prompt);
  if (match === null) throw new Error(`Unexpected draft prompt: ${prompt}`);
  const changes = JSON.parse(match[2]);
  return { content: `Release ${match[1]}\n${changes.map((change) => `- ${change}`).join("\n")}` };
}

export function createModel({ turns = 2 } = {}) {
  return liveOrScripted({ scripted: { id: "scripted-release-writer", turns: Array(turns).fill(draftNotes) }, maxCalls: 2 });
}

export const storePath = (dir) => join(dir, ".omega", "workflow-runs.json");

// 3. Your service starts a release: the draft runs, the approval node stops the run, and the
//    waiting run is saved where `omega workflow` looks by default (.omega/workflow-runs.json).
export async function startRelease({ dir, release, model = createModel(), workflow = RELEASE_WORKFLOW }) {
  const app = createOmega({ providers: [model], agents: [{ ...WRITER_SPEC, model: model.id }] });
  const run = await app.runWorkflow(workflow, release);
  return new FileWorkflowRunStore(storePath(dir)).save({ workflow, input: { input: release }, run });
}

// 4. The release manager's side is the omega CLI, run as a separate process in the same directory.
//    The CLI's npm package name is @future-agi/omega; this example runs the checkout build.
const CLI = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));

export function omega(dir, args) {
  const env = { ...process.env, HOME: dir, OMEGA_NO_UPDATE_CHECK: "1" };
  delete env.OMEGA_LIVE_VERTEX;
  const result = spawnSync(process.execPath, [CLI, ...args, "--json"], { cwd: dir, env, encoding: "utf8" });
  return { status: result.status, json: result.stdout.trim() ? JSON.parse(result.stdout) : null, stderr: result.stderr };
}

export const pendingApprovals = (dir) => omega(dir, ["workflow", "approvals"]).json.approvals;

export function decide(dir, runId, { approve, reason }) {
  return omega(dir, ["workflow", "approve", runId, "--approval", "release-approval", ...(approve ? [] : ["--reject"]), "--reason", reason]);
}

// 5. Back in your service: act on the finished run. The graph's branch edge already decided;
//    only a run that ended on the publish node writes the changelog.
export async function publishIfApproved({ dir, runId }) {
  const record = await new FileWorkflowRunStore(storePath(dir)).get(runId);
  const output = record?.run.output;
  if (record?.status !== "succeeded" || output?.action !== "publish") {
    return { published: false, status: record?.status ?? "missing", action: output?.action ?? null };
  }
  appendFileSync(join(dir, "CHANGELOG.md"), `${output.notes}\n\n`);
  return { published: true, status: record.status, action: output.action };
}

if (isMain(import.meta.url)) {
  // The run store is encrypted at rest. Your service and the release manager's CLI must open it with the same key:
  // give both the same OMEGA_STORE_KEY (or the same Omega home). This CLI runs with its own HOME, so unless you set
  // OMEGA_STORE_KEY, the recipe makes one key for this run and both sides use it.
  process.env.OMEGA_STORE_KEY ??= (await import("node:crypto")).randomBytes(32).toString("base64");
  const dir = tempDir("omega-cookbook-35-");
  const model = createModel();
  const [first, second] = [await startRelease({ dir, release: RELEASES[0], model }), await startRelease({ dir, release: RELEASES[1], model })];
  for (const approval of pendingApprovals(dir)) {
    console.log(`pending: ${approval.approvalId} for ${approval.runId === first.id ? "2.4.0" : "2.5.0"}`);
  }
  const approved = decide(dir, first.id, { approve: true, reason: "Notes match the changes." });
  console.log(`2.4.0 approved -> ${approved.json.run.status}, output.action=${approved.json.run.output.action}`);
  const rejected = decide(dir, second.id, { approve: false, reason: "Dropping Node 20 needs a migration note." });
  console.log(`2.5.0 rejected -> ${rejected.json.run.status}, output.action=${rejected.json.run.output.action}`);
  for (const record of [first, second]) {
    const result = await publishIfApproved({ dir, runId: record.id });
    console.log(`${record.input.input.version}: published=${result.published}`);
  }
  console.log(`pending after: ${pendingApprovals(dir).length}`);
  console.log(`CHANGELOG.md:\n${readFileSync(join(dir, "CHANGELOG.md"), "utf8").trimEnd()}`);
}
