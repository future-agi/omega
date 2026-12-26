/**
 * Cookbook 70: put an external runtime behind Omega's runtime-adapter bridge, and serve an Omega graph
 * workflow the same way so that it survives a restart.
 *
 * Part A: your own HTTP service (here a small summarizer on 127.0.0.1) speaks the
 * omega-runtime-adapter-bridge/v0 protocol. The `omega runtime-adapter` CLI saves its manifest, checks
 * readiness, promotes it, invokes it with a bearer credential read from the environment, polls the job
 * to completion, and refuses to dispatch once the adapter is retired.
 *
 * Part B: @omega/workflow-graph-provider serves a graph workflow (draft, approval, publish) behind the
 * same protocol. The run stops at the approval, the provider shuts down, a new provider starts on the
 * same run store, the approval is recorded with its approver, and the resume continues the run.
 *
 * Keyless by default: Part A has no model at all, and Part B's writer agent is a scripted model. With
 * OMEGA_LIVE_MODEL=<vendor>:<model> (or OMEGA_LIVE_VERTEX=1 for Gemini on Vertex AI) the writer runs on that model: one call.
 *
 *     node examples/cookbook/70-external-runtime-adapter/index.mjs
 */
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  FileWorkflowRunStore,
  OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
  OmegaRuntime,
  ProviderRegistry,
  dispatchOmegaRuntimeAdapterBridge,
  workflowApprovalQueue
} from "@omega/core";
import { startOmegaGraphWorkflowRuntimeProvider } from "@omega/workflow-graph-provider";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

export const ADAPTER_ID = "summarizer_runtime";
export const CREDENTIAL_REF = "credential:summarizer-token";
export const REPORT = "Checkout failed for 14 minutes. A bad config push disabled the payment route. We rolled it back.";

// A request that fails, say because its caller hangs up, gets 500 and the server goes on. Node logs no reason: catch and log what you need.
EventEmitter.captureRejections = true;

// 1. The external runtime: any HTTP service that answers the bridge protocol. POST /invoke receives
//    { protocol, adapterId, invocation: { id, operation, objective, input, ... } } and answers with a
//    status; GET /status/{id} reports on the job later. This one queues a summary job, finishes it when
//    polled, and answers 401 to any request without its bearer token. `requests` records every request.
export async function startSummarizerRuntime({ token }) {
  const jobs = new Map();
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization ?? null });
    const send = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { status: "failed", output: "missing or wrong bearer token" });
    if (req.method === "POST" && req.url === "/invoke") {
      const packet = parseJson(raw);
      if (packet?.protocol !== OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL || packet.adapterId !== ADAPTER_ID || !packet.invocation?.id) {
        return send(400, { status: "failed", output: "not an Omega bridge packet for this runtime" });
      }
      jobs.set(packet.invocation.id, packet.invocation);
      return send(202, { status: "running", output: "queued" });
    }
    const job = req.method === "GET" && req.url.startsWith("/status/") ? jobs.get(decodeURIComponent(req.url.slice("/status/".length))) : undefined;
    if (job === undefined) return send(404, { status: "failed", output: `no such job or route: ${req.url}` });
    return send(200, { status: "succeeded", output: summarize(job.input), traceRefs: [`trace:summarizer:${job.id}`] });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  };
}

function summarize(text) {
  const sentences = String(text).split(/(?<=\.)\s+/);
  return `${sentences[0]} (${sentences.length} sentences)`;
}

// 2. The manifest: the file you hand the CLI. `save` and `check` refuse a file that does not declare
//    id, kind, runtimeProtocols and capabilities (F-055). requiredCredentialRefs names a credential,
//    never its value: the CLI resolves it when it calls the runtime and sends `Authorization: Bearer`.
export function summarizerManifest(baseUrl) {
  return {
    id: ADAPTER_ID,
    name: "Summarizer runtime",
    kind: "agent_runtime",
    runtimeProtocols: ["webhook"],
    capabilities: ["agent_run", "trace_export"],
    modalities: ["text", "event"],
    endpoint: `${baseUrl}/invoke`,
    statusEndpoint: `${baseUrl}/status/{invocationId}`,
    requiredCredentialRefs: [CREDENTIAL_REF]
  };
}

// 3. Run the real CLI in a child process. It has to be asynchronous: the runtime above lives in this
//    process, and a blocking spawnSync would stop it from answering the CLI. HOME is the throwaway
//    project directory, the update check is off, and ambient Google and Vertex credentials are dropped.
const OMEGA_BIN = join(dirname(fileURLToPath(import.meta.url)), "../../../packages/cli/dist/index.js");
const execFileAsync = promisify(execFile);

export async function omega(args, { cwd, env = {} }) {
  const childEnv = { ...process.env, HOME: cwd, OMEGA_NO_UPDATE_CHECK: "1", ...env };
  delete childEnv.GOOGLE_APPLICATION_CREDENTIALS;
  for (const name of ["OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS"]) delete childEnv[name];
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [OMEGA_BIN, ...args], { cwd, env: childEnv, timeout: 60_000 });
    return { exit: 0, stdout, stderr, json: parseJson(stdout) };
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    return { exit: error.code, stdout: error.stdout, stderr: error.stderr, json: parseJson(error.stdout) };
  }
}

// 4. The operator flow, one CLI command per step, all against .omega/runtime-adapters.json in `dir`.
//    --resolve-credentials reads the credential from the environment: SUMMARIZER_TOKEN for
//    credential:summarizer-token. Without it the CLI resolves nothing and sends nothing (F-054).
export async function runOperatorFlow({ dir, token = "demo-token-not-a-secret" }) {
  const runtime = await startSummarizerRuntime({ token });
  const steps = {};
  const step = async (name, args, env) => (steps[name] = await omega(["runtime-adapter", ...args, "--json"], { cwd: dir, env }));
  const withToken = { SUMMARIZER_TOKEN: token };
  try {
    writeFileSync(join(dir, "summarizer.manifest.json"), JSON.stringify(summarizerManifest(runtime.baseUrl), null, 2));
    await step("save", ["save", "summarizer.manifest.json"]);
    await step("check", ["check", ADAPTER_ID, "--required-protocol", "webhook", "--resolved-credential-ref", CREDENTIAL_REF, "--save"]);
    await step("promote", ["promote", ADAPTER_ID, "--reason", "Summarizer smoke passed"]);
    await step("invoke", ["invoke", ADAPTER_ID, "--objective", "Summarize the incident", "--input", REPORT, "--id", "summary-1", "--resolve-credentials"], withToken);
    await step("pollWithoutCredentials", ["invocation-poll", "summary-1"]);
    await step("poll", ["invocation-poll", "summary-1", "--resolve-credentials"], withToken);
    await step("retire", ["retire", ADAPTER_ID, "--reason", "Replaced by summarizer v2"]);
    await step("invokeAfterRetire", ["invoke", ADAPTER_ID, "--objective", "Summarize again", "--input", REPORT, "--resolve-credentials"], withToken);
    return { steps, requests: runtime.requests };
  } finally {
    await runtime.close();
  }
}

// 5. Part B: an Omega graph workflow served as a runtime. A writer agent drafts release notes, a person
//    approves, the output node publishes the draft. An approval node does not stop the run on "no": it
//    outputs { approved: false } and moves on, so the edge into `publish` is conditional.
export const APPROVAL_ID = "publish";
export const CHANGES = "Sync is twice as fast. Fixed the login loop on expired sessions.";

export function releaseNotesWorkflow(modelId) {
  return {
    id: "release-notes",
    name: "Release notes",
    entryNodeIds: ["input"],
    outputNodeId: "publish",
    nodes: [
      { id: "input", kind: "input" },
      { id: "draft", kind: "agent", config: { agent: { id: "writer", name: "Writer", instructions: "Write two short lines of release notes for these changes.", model: modelId, tools: [] } } },
      { id: "review", kind: "approval", config: { approvalId: APPROVAL_ID, reason: "Publish these release notes?" } },
      { id: "publish", kind: "output", config: { inputFrom: "nodes.draft.content" } }
    ],
    edges: [
      { id: "input-draft", source: "input", target: "draft" },
      { id: "draft-review", source: "draft", target: "review" },
      { id: "review-publish", source: "review", target: "publish", condition: { path: "output.approved", equals: true } }
    ]
  };
}

export function createModel() {
  return liveOrScripted({
    scripted: { id: "scripted-writer", turns: ["Release 2.4: sync is twice as fast.\nFixed: the login loop on expired sessions."] },
    maxCalls: 2
  });
}

// 6. The provider: an HTTP server on 127.0.0.1 with the same /invoke and /status routes. Its workflow
//    runs are written to a FileWorkflowRunStore, so restarting it means starting a new one on that file.
export function startReleaseNotesProvider({ storePath, model }) {
  return startOmegaGraphWorkflowRuntimeProvider({
    id: "release_notes_flow",
    workflow: releaseNotesWorkflow(model.id),
    runtimeFactory: () => new OmegaRuntime({ providers: new ProviderRegistry().register(model) }),
    workflowStore: new FileWorkflowRunStore(storePath)
  });
}

// 7. Run to the approval, stop the provider, start a new one, answer the approval. Every call sends the
//    provider's bearer token (`provider.headers`). The approval is recorded with its approver, and the
//    resume names the invocation and checkpoint the first run returned. Both are sent only while the
//    approval is still pending in the store, so a second resume is never sent (the provider would refuse it anyway).
export async function runApprovalAcrossRestart({ dir, model = createModel(), decision = { approved: true, approver: "ana@example.com", reason: "Reviewed" } }) {
  const storePath = join(dir, "workflow-runs.json");
  const first = await startReleaseNotesProvider({ storePath, model });
  const started = await dispatchOmegaRuntimeAdapterBridge(first.manifest, {
    operation: "workflow_run",
    objective: "Draft the 2.4 release notes",
    input: CHANGES,
    conversationId: "release-2.4"
  }, { headers: first.headers });
  await first.close();

  const pendingWhileDown = workflowApprovalQueue(await new FileWorkflowRunStore(storePath).list());
  const cliApprovals = await omega(["workflow", "approvals", "--run-store", storePath, "--json"], { cwd: dir });

  const second = await startReleaseNotesProvider({ storePath, model });
  try {
    const resumed = await resumeIfPending({ provider: second, storePath, waiting: started.invocation, decision });
    const resumedAgain = await resumeIfPending({ provider: second, storePath, waiting: started.invocation, decision });
    const records = await new FileWorkflowRunStore(storePath).list();
    return { started: started.invocation, pendingWhileDown, cliApprovals, resumed, resumedAgain, records, modelCalls: model.calls };
  } finally {
    await second.close();
  }
}

export async function resumeIfPending({ provider, storePath, waiting, decision }) {
  const { workflowRunId, terminalCheckpointId } = waiting.metadata.responseMetadata;
  const queue = workflowApprovalQueue(await new FileWorkflowRunStore(storePath).list());
  if (!queue.some((item) => item.runId === workflowRunId && item.approvalId === APPROVAL_ID)) return undefined;
  await provider.approve({
    invocationId: waiting.id,
    checkpointId: terminalCheckpointId,
    approvalId: APPROVAL_ID,
    ...decision
  });
  const { invocation } = await dispatchOmegaRuntimeAdapterBridge(provider.manifest, {
    operation: "workflow_resume",
    objective: "Resume after review",
    conversationId: waiting.conversationId,
    metadata: { previousInvocationId: waiting.id, checkpointId: terminalCheckpointId }
  }, { headers: provider.headers });
  return invocation;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

if (isMain(import.meta.url)) {
  // The workflow run store is encrypted at rest. The provider and the reviewer's CLI must open it with the same key:
  // give both the same OMEGA_STORE_KEY (or the same Omega home). This CLI runs with its own HOME, so unless you set
  // OMEGA_STORE_KEY, the recipe makes one key for this run and both sides use it.
  process.env.OMEGA_STORE_KEY ??= (await import("node:crypto")).randomBytes(32).toString("base64");
  const { steps, requests } = await runOperatorFlow({ dir: tempDir("omega-cookbook-70-a-") });
  console.log(`save: exit ${steps.save.exit}, adapter ${steps.save.json.record.adapterId}`);
  console.log(`check: exit ${steps.check.exit}, ${steps.check.json.readiness.status}`);
  console.log(`promote: exit ${steps.promote.exit}, ${steps.promote.json.record.status}`);
  console.log(`invoke: exit ${steps.invoke.exit}, ${steps.invoke.json.record.status}`);
  console.log(`poll without credentials: exit ${steps.pollWithoutCredentials.exit}, blocked=${steps.pollWithoutCredentials.json.blocked} saved=${steps.pollWithoutCredentials.json.saved}`);
  console.log(`poll: exit ${steps.poll.exit}, ${steps.poll.json.record.status} -> ${steps.poll.json.record.invocation.output}`);
  console.log(`retire: exit ${steps.retire.exit}; invoke after retire: exit ${steps.invokeAfterRetire.exit}, ${steps.invokeAfterRetire.json.code}`);
  console.log(`runtime received: ${requests.map((request) => `${request.method} ${request.path}`).join(", ")}`);

  const flow = await runApprovalAcrossRestart({ dir: tempDir("omega-cookbook-70-b-") });
  console.log(`workflow_run: ${flow.started.status} at approval "${flow.pendingWhileDown[0]?.approvalId}"`);
  console.log(`pending while the provider was down: ${flow.pendingWhileDown.length} (omega workflow approvals: ${flow.cliApprovals.json.approvals.length})`);
  console.log(`workflow_resume after restart: ${flow.resumed.status}`);
  console.log(`second resume: ${flow.resumedAgain === undefined ? "not sent, the approval is no longer pending" : flow.resumedAgain.status}`);
  console.log(`run store: ${flow.records.map((record) => record.status).join(", ")}; writer model calls: ${flow.modelCalls}`);
  console.log(`published:\n${flow.resumed.output}`);
}
