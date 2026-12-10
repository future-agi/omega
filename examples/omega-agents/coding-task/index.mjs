/**
 * Omega Agents example: a coding task with a reviewer in the loop.
 *
 * An agent fixes a bug in a small project whose tests fail, and a person approves the change later,
 * from another process:
 *
 *   1. An onboarding session stores the project's conventions in long-term memory.
 *   2. The fix session plans with todos, recalls the conventions, has a test-reader specialist list
 *      the cases while it reads the code, then proposes two edits in one turn.
 *   3. Your policy answers each edit: test/ is never changed (denied at once), and every change to
 *      src/ waits for a person. With durable approvals the run stops there ("suspended") and the
 *      process can exit; the pending edit is on disk, not in memory.
 *   4. A reviewer, in a new process, reads the pending edit and approves (or denies) it; the run
 *      continues from the same turn and the edit runs exactly once.
 *   5. Your check runs the project's own tests in a child process: they fail before and pass after,
 *      and the test file is byte-for-byte unchanged.
 *
 * Keyless by default (a scripted model plays both agents). With OMEGA_LIVE_VERTEX=1 it runs on
 * Gemini through Vertex AI (or OMEGA_LIVE_MODEL=<vendor>:<model>), capped at 32 model calls per agent handle.
 *
 *     node examples/omega-agents/coding-task/index.mjs                                    # every step in one process
 *     node examples/omega-agents/coding-task/index.mjs --workspace DIR --until-approval   # steps 1-3, then exit
 *     node examples/omega-agents/coding-task/index.mjs --workspace DIR --approve          # steps 4-5 (or --deny)
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createOmegaAgent, createOmegaAgentMemoryGate, readOmegaAgentSession } from "../../../packages/agent-harness/dist/agents/index.js";
import { isMain } from "../../cookbook/_shared/fixtures.mjs";
import { collect, exampleModel, modelLabel, prepareWorkspace } from "../_shared/support.mjs";
import { codingReply, SOURCE_PATH, TEST_PATH, TEST_READER } from "./model.mjs";

const FIXTURE = fileURLToPath(new URL("./workspace", import.meta.url));
export const SESSION = "fix-slugify";
export const TASK = "The slugify tests fail. Find out why and fix the code.";

// 1. Your policy, asked once per exact call. `"suspend"` stops a durable run at this turn so a person
//    can answer later; true and false answer now. It is not part of the session, so a reviewer's
//    process may use another one.
export function reviewPolicy(log = []) {
  return (request, { sessionId }) => {
    const path = String(request.arguments.path ?? "");
    const decision = request.toolName === "memory_remember" ? true
      : path.startsWith("test/") ? false // the tests are the specification: never edited by the agent
      : path.startsWith("src/") ? "suspend" // every source change waits for a person
      : false;
    log.push({ sessionId, tool: request.toolName, path, decision });
    return decision;
  };
}

// 2. The agent. A resume must use the same configuration (model, instructions, memory scope,
//    specialists, durable approvals), so every process builds it here.
export function createCodingAgent({ workspaceRoot, model = exampleModel(codingReply, { id: "scripted-coder", maxLiveCalls: 32 }), approval = reviewPolicy() }) {
  return createOmegaAgent({
    provider: model,
    workspaceRoot,
    instructions: "You fix bugs in this JavaScript project. Change src/ only; the tests in test/ are the specification.",
    approval,
    memory: {
      scope: "project",
      gate: createOmegaAgentMemoryGate([
        { sessionId: "onboarding", scope: "project", rights: ["write"] },
        { sessionId: SESSION, scope: "project", rights: ["read"] }
      ])
    },
    delegation: { subagents: [TEST_READER] },
    durableApprovals: true,
    maxModelCalls: 16
  });
}

// 3. Your check: the project's own tests, in a child process, and the test file's bytes.
export function runProjectTests(workspaceRoot) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // a parent `node --test` would otherwise capture this run's report
  const child = spawnSync(process.execPath, ["--test", "--test-reporter=tap"], { cwd: workspaceRoot, env, encoding: "utf8", timeout: 60_000 });
  const count = (name) => Number(new RegExp(`^# ${name} (\\d+)$`, "m").exec(child.stdout)?.[1] ?? NaN);
  return { exit: child.status, pass: count("pass"), fail: count("fail") };
}

export function checkFix(workspaceRoot) {
  const tests = runProjectTests(workspaceRoot);
  const sha = (root) => createHash("sha256").update(readFileSync(join(root, TEST_PATH))).digest("hex");
  const testFileUnchanged = sha(workspaceRoot) === sha(FIXTURE);
  return { ok: tests.exit === 0 && tests.fail === 0 && testFileUnchanged, tests, testFileUnchanged };
}

/** Steps 1-3: store the conventions, then run the fix session until it waits for a reviewer. */
export async function proposeFix({ workspaceRoot, model, log = [] }) {
  const agent = await createCodingAgent({ workspaceRoot, approval: reviewPolicy(log), ...(model ? { model } : {}) });
  try {
    const onboarding = await collect(agent, { sessionId: "onboarding", task: "Remember how this project is tested." });
    const fix = await collect(agent, { sessionId: SESSION, task: TASK });
    return { agent, onboarding, fix, log };
  } finally {
    await agent.close();
  }
}

/**
 * Step 4: a reviewer reads what waits (no claim, no write) and answers every pending call: `approve`
 * for a change to src/, and no to anything else, since the reviewer only reviewed source changes.
 */
export async function reviewFix({ workspaceRoot, approve, model, log = [] }) {
  const snapshot = await readOmegaAgentSession(workspaceRoot, SESSION);
  if (snapshot?.execution !== "suspended" || !snapshot.pendingApproval) return { snapshot, resumed: undefined };
  const { approvalId, requests } = snapshot.pendingApproval;
  const decisions = Object.fromEntries(requests.map((request) => [request.callId, approve && String(request.arguments.path).startsWith("src/")]));
  const agent = await createCodingAgent({ workspaceRoot, approval: reviewPolicy(log), ...(model ? { model } : {}) });
  try {
    return { snapshot, resumed: { decisions, ...(await collect(agent, { sessionId: SESSION, resume: { approvalId, decisions } })) } };
  } finally {
    await agent.close();
  }
}

export function proposalLines({ fix, log }, workspaceRoot) {
  const { result } = fix;
  return [
    `model: ${modelLabel()}`,
    `workspace: ${workspaceRoot}`,
    ...log.map((entry) => `policy ${entry.tool} ${entry.path} (${entry.sessionId}): ${entry.decision === "suspend" ? "waits for a reviewer" : entry.decision ? "approved" : "denied"}`.replace("  (", " (")),
    ...(result.delegations ?? []).map((record) => `delegation ${record.agent}: ${record.status}, ${record.output}`),
    `run: ${result.status} after ${result.modelCalls} model calls`,
    ...(result.pendingApproval?.requests ?? []).map((request) => `pending ${request.toolName} ${request.arguments.path}: ${request.arguments.oldText} => ${request.arguments.newText}`)
  ];
}

export function reviewLines({ snapshot, resumed }, approve, check) {
  if (!resumed) return [`review: nothing to review (session ${SESSION} is ${snapshot?.execution ?? "missing"})`];
  const { result } = resumed;
  return [
    ...snapshot.pendingApproval.requests.map((request) => `review ${request.toolName} ${request.arguments.path}: ${resumed.decisions[request.callId] ? "approved" : "denied"}`),
    ...result.todos.items.map((todo) => `todo ${todo.status}: ${todo.title}`),
    `run: ${result.status}, ${result.modelCalls} model calls in all; answer: ${result.output}`,
    `check: tests ${check.tests.pass} passed, ${check.tests.fail} failed; ${TEST_PATH} ${check.testFileUnchanged ? "unchanged" : "CHANGED"}; ${check.ok ? "accepted" : "REJECTED"}`
  ];
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--workspace");
  if (at !== -1 && (!args[at + 1] || args[at + 1].startsWith("--"))) throw new Error("--workspace needs a directory");
  const dir = at === -1 ? undefined : resolve(args[at + 1]);
  const decision = args.includes("--deny") ? false : args.includes("--approve") ? true : undefined;
  // Resolve the CLI argument once for every mode; the agent API still requires an absolute root.
  let workspaceRoot = dir ? resolve(dir) : undefined;
  if (decision === undefined) {
    workspaceRoot = prepareWorkspace(FIXTURE, workspaceRoot, "omega-agents-coding-");
    const before = runProjectTests(workspaceRoot);
    console.log(`before: tests ${before.pass} passed, ${before.fail} failed`);
    const proposal = await proposeFix({ workspaceRoot });
    for (const line of proposalLines(proposal, workspaceRoot)) console.log(line);
    if (args.includes("--until-approval")) process.exit(proposal.fix.result.status === "suspended" ? 0 : 1);
  }
  if (!workspaceRoot) throw new Error("--approve and --deny need --workspace DIR from an earlier --until-approval run");
  const approve = decision ?? true;
  const review = await reviewFix({ workspaceRoot, approve });
  const check = checkFix(workspaceRoot);
  for (const line of reviewLines(review, approve, check)) console.log(line);
  process.exitCode = review.resumed && check.ok ? 0 : 1;
}
