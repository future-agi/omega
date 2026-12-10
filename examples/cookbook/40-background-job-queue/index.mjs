/**
 * Cookbook 40: a background job queue for agent runs. Producers queue durable runs; a pool of
 * workers drains them, each run exactly once; a worker killed mid-run is recovered.
 *
 * Everything shares one SQLite run store. `omega run --durable --queued` puts support tickets on the
 * queue, three `omega worker` processes drain it at the same time, and the store shows every ticket
 * ran once. Then a drill: a worker is killed with SIGKILL while its model call is in flight, the run
 * stays `running`, and a worker started with `--recover-stale-after-ms` requeues it and runs it again
 * from the start. Last, the same queue is drained from inside your own process with
 * `DurableRunWorker`, which is how an agent with your own tools and model runs in the background.
 *
 * Keyless by default: the CLI workers use the built-in echo model or a local fake OpenAI-compatible
 * server, and a scripted model plays the in-process agent. With OMEGA_LIVE_VERTEX=1 only the
 * in-process agent runs on Gemini through Vertex AI (at most three calls).
 *
 *     node examples/cookbook/40-background-job-queue/index.mjs
 */
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DurableRunController,
  DurableRunWorker,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  SqliteDurableRunStore,
  ToolRegistry,
  tool
} from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted, startFakeOpenAIServer, toolOutputs } from "@omega/core/testing";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const CLI = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));
export const RUN_STORE = ".omega/runs.sqlite";

// The CLI runs in the project directory with its own HOME, so it never touches your real ~/.omega.
// OMEGA_* and OTEL_* variables from your shell are dropped so trace export stays off. It is spawned
// asynchronously so several workers can run at once and this process can kill one.
export function startOmega(dir, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OMEGA_|OTEL_)/.test(key)));
  const child = spawn(process.execPath, [CLI, ...args], { cwd: dir, env: { ...env, HOME: join(dir, ".home"), OMEGA_NO_UPDATE_CHECK: "1" } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const done = new Promise((resolveDone) => child.on("close", (status, signal) => {
    let json;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = undefined;
    }
    resolveDone({ status, signal, stdout, stderr, json });
  }));
  return { child, done };
}
export const omega = (dir, args) => startOmega(dir, args).done;

export function createProject(dir = tempDir("omega-cookbook-40-")) {
  mkdirSync(join(dir, ".home"), { recursive: true });
  for (const spec of ["omega.agent.json", "refund.agent.json"]) copyFileSync(join(HERE, spec), join(dir, spec));
  return dir;
}

export async function readRuns(dir) {
  const store = await SqliteDurableRunStore.open(join(dir, RUN_STORE));
  try {
    return await store.list();
  } finally {
    store.close();
  }
}

export const TICKETS = [
  "Ticket 101: the mobile app logs me out every hour.",
  "Ticket 102: I was charged twice for one order.",
  "Ticket 103: how do I export my invoices?",
  "Ticket 104: the dashboard shows yesterday's numbers.",
  "Ticket 105: please delete my account.",
  "Ticket 106: two-factor codes arrive late."
];

// 1. Producers. Each ticket becomes a durable run with status "queued" in the SQLite store. Nothing
//    runs yet. Several producers can write to the store at the same time.
export async function enqueueTickets(dir, tickets = TICKETS) {
  const results = await Promise.all(tickets.map((ticket) =>
    omega(dir, ["run", "--spec", "omega.agent.json", "--input", ticket, "--durable", "--queued", "--run-store", RUN_STORE, "--json"])
  ));
  for (const result of results) if (result.status !== 0) throw new Error(`omega run --queued exited ${result.status}: ${result.stderr}`);
  return results.map((result) => result.json.run);
}

// 2. A pool of workers on the same store. Each claim is atomic, so two workers never get the same
//    run. --watch keeps a worker polling; --idle-timeout-ms stops it at its first empty poll once
//    2000 ms have passed since it started.
export async function drainWithPool(dir, size = 3) {
  const workers = Array.from({ length: size }, (_, index) => omega(dir, [
    "worker", "--run-store", RUN_STORE, "--worker-id", `pool-${index + 1}`,
    "--watch", "--max-runs", "100", "--idle-timeout-ms", "2000", "--poll-ms", "100", "--json"
  ]));
  return (await Promise.all(workers)).map((result) => ({ status: result.status, ...result.json }));
}

// 3. The stale-run drill. The refund agent's model is served by a local fake OpenAI-compatible server
//    whose first reply never comes. Worker A claims the run and is killed mid-call, leaving the run
//    "running". A worker without --recover-stale-after-ms leaves it alone; one with the flag requeues
//    it and runs it again from the start.
export async function staleRunDrill(dir) {
  const server = await startFakeOpenAIServer({ turns: [() => new Promise(() => {}), { content: "Approve the refund for order 88: it was charged twice." }] });
  const provider = ["--provider", "chat-completions", "--provider-id", "support-model", "--base-url", server.baseUrl, "--model", "fake-model"];
  try {
    const queued = await omega(dir, ["run", "--spec", "refund.agent.json", "--input", "Refund request for order 88.", "--durable", "--queued", "--run-store", RUN_STORE, "--json"]);
    const runId = queued.json.run.id;

    const workerA = startOmega(dir, ["worker", "--run-store", RUN_STORE, ...provider, "--worker-id", "worker-a", "--json"]);
    for (const started = Date.now(); server.requests.length === 0; ) {
      if (Date.now() - started > 30_000) throw new Error("worker-a never called the model");
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    }
    workerA.child.kill("SIGKILL");
    const killed = await workerA.done;
    const afterKill = (await readRuns(dir)).find((run) => run.id === runId);

    const withoutFlag = await omega(dir, ["worker", "--run-store", RUN_STORE, ...provider, "--worker-id", "worker-b", "--json"]);
    const recovered = await omega(dir, ["worker", "--run-store", RUN_STORE, ...provider, "--worker-id", "worker-c", "--recover-stale-after-ms", "500", "--json"]);
    const final = (await readRuns(dir)).find((run) => run.id === runId);
    return { runId, killed, afterKill, withoutFlag: { status: withoutFlag.status, ...withoutFlag.json }, recovered: { status: recovered.status, ...recovered.json }, final, modelRequests: server.requests.length };
  } finally {
    await server.close();
  }
}

// 4. Drain from your own process. The CLI worker can only run built-in tools and its one provider;
//    DurableRunWorker runs claimed runs on whatever runtime you give it: your tools, your model.
export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order's payment and delivery status.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }) => ({ orderId, charges: 2, amountUsd: 42, delivered: true })
});

export const TRIAGE_TURNS = [
  (request) => {
    const ticket = request.messages.findLast((message) => message.role === "user").content;
    return { content: "", toolCalls: [{ id: "call_lookup", name: "lookup_order", arguments: { orderId: /order (\d+)/.exec(ticket)[1] } }] };
  },
  (request) => {
    const order = toolOutputs(request).at(-1).output;
    return { content: `Order ${order.orderId} was charged ${order.charges} times for $${order.amountUsd}: refund one charge. Urgency: high.` };
  }
];

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-triage", turns: TRIAGE_TURNS }, maxCalls: 3 });
}

export async function drainInProcess(dir, { model = createModel(), ticket = "Ticket 107: order 88 shows two charges." } = {}) {
  const store = await SqliteDurableRunStore.open(join(dir, RUN_STORE));
  try {
    const tools = new ToolRegistry();
    tools.register(lookupOrder);
    // maxTurns: 1 gives one turn to call tools and one to answer, which can be retried once: three calls at most.
    const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(model), maxTurns: 1 });
    const controller = new DurableRunController({ runtime, store, trace: new InMemoryTraceSink() });
    const agent = {
      id: "order-triage",
      name: "Order triage",
      instructions: "Look up the order named in the ticket with lookup_order, then say what to do and how urgent it is, in one sentence.",
      model: model.id,
      tools: ["lookup_order"]
    };
    const submitted = await controller.submit(agent, { input: ticket });
    // idleTimeoutMs: 0 stops at the first empty poll. With maxRuns alone, the library worker keeps
    // polling until it has run maxRuns runs.
    const worker = new DurableRunWorker({ controller, workerId: "in-process", maxRuns: 10, idleTimeoutMs: 0 });
    return { submitted, result: await worker.run() };
  } finally {
    store.close();
  }
}

export async function runJobQueue({ dir = createProject(), model = createModel() } = {}) {
  const queued = await enqueueTickets(dir);
  const pool = await drainWithPool(dir);
  const afterPool = await readRuns(dir);
  const drill = await staleRunDrill(dir);
  const inProcess = await drainInProcess(dir, { model });
  return { dir, queued, pool, afterPool, drill, inProcess };
}

if (isMain(import.meta.url)) {
  const { queued, pool, afterPool, drill, inProcess } = await runJobQueue();
  const drained = pool.flatMap((worker) => worker.worker.runs.map((run) => run.id));
  const ranOwnInput = afterPool.every((run) => run.output?.content === `Echo: ${run.input.input}`);
  console.log(`queued ${queued.length} tickets with omega run --durable --queued`);
  console.log(`${pool.length} workers drained ${drained.length} runs, ${new Set(drained).size} distinct; worker exit codes ${pool.map((w) => w.status).join(",")}; stopped: ${[...new Set(pool.map((w) => w.worker.stoppedReason))].join(",")}`);
  console.log(`store: ${afterPool.filter((run) => run.status === "succeeded").length} of ${afterPool.length} succeeded; every run answered its own ticket: ${ranOwnInput ? "yes" : "no"}`);
  console.log(`drill: worker-a killed by ${drill.killed.signal} mid model call; run left ${drill.afterKill.status} (assigned to ${drill.afterKill.metadata.assignedWorkerId})`);
  console.log(`drill: worker-b without the flag: ${drill.withoutFlag.exit.reason}`);
  console.log(`drill: worker-c with --recover-stale-after-ms 500: ${drill.final.status}, "${drill.final.output.content}"; model requests for this one run: ${drill.modelRequests}`);
  const run = inProcess.result.runs[0];
  console.log(`in-process worker: ${run.status}; tools called: ${run.output.toolResults.map((r) => r.name).join(", ")}; answer: ${run.output.content}`);
}
