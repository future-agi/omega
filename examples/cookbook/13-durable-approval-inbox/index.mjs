/**
 * Cookbook 13: a durable approval inbox. The agent asks; a person approves later, from a terminal.
 *
 * A gated tool call does not wait for an answer. It is queued as a permission request in a JSON file
 * and refused for now, and the run finishes. A person approves the request with `omega permissions
 * approve`, a separate process that only shares the file. The approval creates a grant, and the next
 * run's call is covered by it and goes through. The grant lasts as long as the tool's permission
 * declares: here, until someone revokes it.
 *
 * Keyless by default: a scripted model plays the LLM and the recipe runs the whole loop in a temp
 * directory (run, approve with the real CLI, run again). With OMEGA_LIVE_VERTEX=1 the first run uses
 * Gemini through Vertex AI (three model calls at most); the second run stays scripted to keep within the cap.
 *
 *     node examples/cookbook/13-durable-approval-inbox/index.mjs                     # the whole loop
 *     node examples/cookbook/13-durable-approval-inbox/index.mjs --store inbox.json  # one run against a store you keep
 */
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FilePermissionStore, InMemoryTraceSink, PermissionController, createPermissionApprovalHandler, runAgent, tool } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { isLive, lastToolOutputs, liveOrScripted, scriptedModel } from "@omega/core/testing";

// 1. The gated tool. `approval.mode: "always"` sends every call to the approval handler. The
//    `permissions` entry names what is being granted, and its `duration` says how long an approval
//    lasts: "per-call", "workflow" (the same run), "session", or "until-revoked". Pass
//    `duration: null` to leave `permissions` out; then an approval covers only the call that asked.
export function createDeployTool(actions = [], { duration = "until-revoked" } = {}) {
  const permissions = duration
    ? [
        {
          id: "deploy.release",
          label: "Deploy releases",
          surface: "process",
          grants: ["execute"],
          scope: "workspace",
          reason: "Ships a new version to customers.",
          risk: "high",
          duration
        }
      ]
    : undefined;
  return tool({
    name: "deploy_release",
    description: "Deploy a release of a service to staging or prod.",
    inputSchema: { service: "string", version: "string", environment: { type: "string", enum: ["staging", "prod"] } },
    annotations: {
      risk: "high",
      approval: { mode: "always", reason: "Deploys change what customers run." },
      ...(permissions ? { permissions } : {})
    },
    execute: ({ service, version, environment }) => {
      actions.push(`deploy_release ${service}@${version} -> ${environment}`);
      return { service, version, environment, deployed: true };
    }
  });
}

// 2. The inbox: a permission controller over a JSON file. Its approval handler never waits. It
//    answers "approved" when an active grant covers the call, and otherwise queues a request in the
//    file and answers "denied: Permission required; queued request <id>."
export function openInbox(storePath) {
  const controller = new PermissionController(new FilePermissionStore(storePath));
  return { controller, approveTool: createPermissionApprovalHandler(controller) };
}

// 3. The model. It asks to deploy, then reports what came back: the deploy, or the queued request.
export const SCRIPT = {
  id: "scripted-deployer",
  turns: [
    { content: "", toolCalls: [{ id: "call_deploy", name: "deploy_release", arguments: { service: "checkout", version: "2.3.1", environment: "prod" } }] },
    (request) => {
      const [deploy] = lastToolOutputs(request);
      if (deploy.output.approval === "rejected") {
        return { content: `Not deployed yet. ${deploy.output.reason} Run me again once it is approved.` };
      }
      return { content: `Deployed ${deploy.output.service} ${deploy.output.version} to ${deploy.output.environment}.` };
    }
  ]
};

export function createModel() {
  return liveOrScripted({ scripted: SCRIPT, maxCalls: 3 });
}

// 4. One agent run against the inbox. Grants are matched on the tool, the agent id and the run's
//    user (and workspace, when set), so the agent gets a fixed `id` and every run names its user.
export async function runDeployAgent({
  storePath,
  model = createModel(),
  userId = "alice",
  question = "Ship checkout 2.3.1 to prod.",
  duration,
  maxTurns,
  actions = [],
  trace = new InMemoryTraceSink()
}) {
  const { approveTool } = openInbox(storePath);
  const result = await runAgent(
    {
      id: "deploy-agent",
      name: "Deploy agent",
      instructions: "You ship releases. To deploy, always call the deploy_release tool right away with the service, version and environment the user gives you: never ask the user for approval or an id first, because the tool itself queues the approval request. After the tool answers, report the result. If it was queued for approval, say so and give the request id.",
      model: model.id,
      tools: [createDeployTool(actions, duration === undefined ? {} : { duration })]
    },
    question,
    { providers: [model], approveTool, trace, run: { userId }, ...(maxTurns !== undefined ? { maxTurns } : {}) }
  );
  return { result, actions, trace };
}

// 5. The human side is the omega CLI: a separate process that reads and writes the same file.
const CLI = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));

export function omegaPermissions(args, storePath) {
  const home = tempDir("omega-cookbook-13-home-");
  const env = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1" };
  delete env.OMEGA_HOME;
  const run = spawnSync(process.execPath, [CLI, "permissions", ...args, "--permission-store", storePath], {
    cwd: home,
    env,
    encoding: "utf8"
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

function printRun(label, { result, actions }) {
  console.log(`${label} answer:`, result.content);
  for (const call of result.toolResults) {
    console.log(`${label} tool ${call.name} ok=${call.ok} ->`, call.ok ? JSON.stringify(call.content) : call.error);
  }
  console.log(`${label} ran:`, actions.length > 0 ? actions.join("; ") : "(nothing)");
}

if (isMain(import.meta.url)) {
  const storeAt = process.argv.indexOf("--store");
  if (storeAt !== -1) {
    // One run against a store you keep. Approve in another terminal, then run this again.
    const storePath = resolve(process.argv[storeAt + 1] ?? "tool-permissions.json");
    const run = await runDeployAgent({ storePath, ...(isLive() ? { maxTurns: 1 } : {}) });
    printRun("run", run);
    const pending = await openInbox(storePath).controller.store.listRequests({ status: "pending" });
    for (const request of pending) {
      console.log(`pending ${request.id}: approve with`);
      console.log(`  node packages/cli/dist/index.js permissions approve ${request.id} --permission-store ${storePath}`);
    }
  } else {
    // The whole loop in a temp directory: run, approve with the real CLI, run again.
    // The store is encrypted at rest. Your agent and the reviewer's CLI must open it with the same key: give both the
    // same OMEGA_STORE_KEY (or the same Omega home). This CLI runs with its own HOME, so unless you set
    // OMEGA_STORE_KEY, the recipe makes one key for this loop. --store mode above makes none and uses yours.
    process.env.OMEGA_STORE_KEY ??= (await import("node:crypto")).randomBytes(32).toString("base64");
    const storePath = join(tempDir("omega-cookbook-13-"), "tool-permissions.json");
    const first = await runDeployAgent({ storePath, ...(isLive() ? { maxTurns: 1 } : {}) });
    printRun("run 1", first);
    const [request] = await openInbox(storePath).controller.store.listRequests({ status: "pending" });
    if (request === undefined) {
      console.error("The model did not ask to deploy, so nothing was queued for approval.");
      process.exit(1);
    }

    console.log("$ omega permissions list");
    process.stdout.write(omegaPermissions(["list"], storePath).stdout);
    console.log("$ omega permissions approve", request.id, "--reviewer bob");
    const approval = omegaPermissions(["approve", request.id, "--reviewer", "bob", "--reason", "Change window is open"], storePath);
    process.stdout.write(approval.stdout);
    if (approval.status !== 0) {
      console.error(approval.stderr);
      process.exit(1);
    }
    console.log("$ omega permissions grants");
    process.stdout.write(omegaPermissions(["grants"], storePath).stdout);

    // A live run spends its call budget (three at most) on run 1, so run 2 always uses the scripted model.
    const second = await runDeployAgent({ storePath, model: scriptedModel(SCRIPT) });
    printRun("run 2", second);
    const covered = second.trace.events.find((event) => event.kind === "tool.approval.resolved");
    if (covered) console.log("run 2 approval:", covered.data.reason, JSON.stringify(covered.data.metadata ?? {}));
  }
}
