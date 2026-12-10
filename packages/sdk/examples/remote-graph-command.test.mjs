// LangGraph's Command through remoteGraph (JavaScript) and RemoteGraph (Python) against a real `omega serve` on
// 127.0.0.1. The project is the Studio fixture's keyless `wait-answer` workflow (input -> plan, a wait node -> final),
// copied into the checkout's .omega directory: a run waits at `plan` until it is answered, and the answer is the plan
// node's output. invoke -> interrupt -> invoke(Command resume) -> the completed output, in both clients. An auth module
// logs every operation the server is asked for, so the log shows a refused Command sent nothing.
// No API key, no model call. Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/remote-graph-command.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect, remoteGraph } from "../dist/index.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const SOURCE_ENTRY = join(REPO, "packages/studio/fixtures/studio-fixture/entries/wait-answer.ts");
const PYTHON_CLIENT = join(REPO, "sdks/python/omega_client/src");
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
const MANIFEST = {
  name: "remote-graph-command",
  entries: [{ id: "wait-answer", kind: "workflow", module: "./entries/wait-answer.ts", export: "workflow", label: "Wait for an answer" }],
  auth: { path: "./auth.mjs:auth" }
};
// Admits any bearer caller as one user and allows everything; it writes one log line per operation asked for.
const AUTH_MODULE = `
export const authenticate = ({ headers }) =>
  typeof headers.authorization === "string" && headers.authorization.startsWith("Bearer ") ? { kind: "user", id: "e2e-user" } : null;
export const auth = {
  authenticate,
  auth: { "*": (request) => { process.stdout.write("operation " + request.operationId + "\\n"); return { allow: true }; } }
};
`;
const TIMEOUT_MS = 30_000;

let root = "";
let project = "";
let url = "";
let serve;
let serveLog = "";

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** The operations the server logged after `mark`, once its output has been read. */
async function operationsSince(mark) {
  await sleep(300);
  return serveLog.slice(mark).split("\n").filter((line) => line.startsWith("operation ")).map((line) => line.slice("operation ".length));
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "omega-remote-graph-command-"));
  // Inside the checkout so the copied entry resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "remote-graph-command-project-"));
  mkdirSync(join(project, "entries"));
  cpSync(SOURCE_ENTRY, join(project, "entries/wait-answer.ts"));
  writeFileSync(join(project, "omega.studio.json"), JSON.stringify(MANIFEST, null, 2));
  writeFileSync(join(project, "auth.mjs"), AUTH_MODULE);
  const port = await freePort();
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, TMPDIR: tmpdir(), OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1",
    NODE_NO_WARNINGS: "1", OMEGA_SERVE_TOKEN: `sha256:${DIGEST}`,
    ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS })
  };
  serve = spawn(process.execPath, [CLI, "serve", "--project", project, "--host", "127.0.0.1", "--port", String(port),
    "--store", join(root, "runs.sqlite")], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  serve.stdout.setEncoding("utf8").on("data", (chunk) => { serveLog += chunk; });
  serve.stderr.setEncoding("utf8").on("data", (chunk) => { serveLog += chunk; });
  url = `http://127.0.0.1:${port}`;
  // One overall startup budget; each probe is bounded by what is left of it.
  const deadline = Date.now() + 60_000;
  while (serve.exitCode === null && serve.signalCode === null && Date.now() < deadline) {
    const left = Math.max(1, Math.min(2_000, deadline - Date.now()));
    if ((await fetch(`${url}/health`, { signal: AbortSignal.timeout(left) }).catch(() => undefined))?.status === 200) return;
    await sleep(100);
  }
  throw new Error(`omega serve did not answer /health:\n${serveLog}`);
});

after(async () => {
  try {
    // A child that already ended (by exit code or by signal) emits no further exit event.
    if (serve !== undefined && serve.exitCode === null && serve.signalCode === null) {
      const exited = once(serve, "exit");
      serve.kill("SIGTERM");
      const kill = setTimeout(() => serve.kill("SIGKILL"), 10_000);
      await exited;
      clearTimeout(kill);
    }
  } finally {
    if (root !== "") rmSync(root, { recursive: true, force: true });
    if (project !== "") rmSync(project, { recursive: true, force: true });
  }
});

const ANSWER = { plan: "pro", seats: 3, note: "js" };

/** The shape of LangGraph JS's Command: a class instance whose fields are own fields, goto defaulting to []. */
class Command {
  lg_name = "Command";
  lc_direct_tool_output = true;
  goto = [];
  constructor({ resume, update, graph }) { this.resume = resume; this.update = update; this.graph = graph; }
}

test("remoteGraph invoke and stream resume a waiting thread with a LangGraph Command", { timeout: 120_000 }, async () => {
  let sent = 0;
  const client = connect(url, { token: TOKEN, fetch: (input, init) => { sent += 1; return fetch(input, init); } });
  const signal = () => AbortSignal.timeout(TIMEOUT_MS);
  const thread = await client.threads.create({ entryId: "wait-answer", name: "js graph resume" });
  const graph = remoteGraph(client, { entry: "wait-answer" }).withConfig({ configurable: { thread_id: thread.id } });
  const first = await graph.invoke({ ticket: "js-1" }, { signal: signal() });
  assert.equal(typeof first.runId, "string", JSON.stringify(first));
  assert.ok(Array.isArray(first.__interrupt__), "a waiting run returns the interrupt shape");

  const refusals = [
    [graph, { resume: ANSWER, goto: [] }, /^command\.goto is a node name/],
    [graph, new Command({ resume: ANSWER, graph: "__parent__" }), /^command\.graph is not sent by a client/],
    [graph, { resume: ANSWER, ticket: "js-2" }, /^Send input or a Command, not both/],
    [remoteGraph(client, { entry: "wait-answer" }), { resume: ANSWER }, /^A Command resumes the thread named by configurable\.thread_id/]
  ];
  for (const [target, input, message] of refusals) {
    const mark = serveLog.length, before = sent;
    await assert.rejects(target.invoke(input, { signal: signal() }), (error) => error.code === "invalid_request" && message.test(error.message));
    assert.equal(sent, before, "a refused Command sends no request");
    assert.deepEqual(await operationsSince(mark), [], "the server was asked for nothing");
  }
  // A native workflow takes a goto, checked against its graph before any interrupt is claimed: a goto to a node the
  // workflow does not have is refused with a 409 naming the node, and the run keeps waiting.
  const gotoMark = serveLog.length;
  await assert.rejects(graph.invoke({ resume: ANSWER, goto: "nowhere" }, { signal: signal() }), (error) =>
    error.status === 409 && error.code === "invalid_run" && error.details?.field === "command.goto" && error.details?.nodeId === "nowhere" &&
      error.message.includes('command.goto names "nowhere", a node this workflow does not have'));
  assert.deepEqual(await operationsSince(gotoMark), ["createThreadRun", "resumeRun", "updateThreadState"],
    "one run request, authorized as a resume and its goto as a state write");

  assert.equal((await client.interrupts.list({ threadId: thread.id })).interrupts.length, 1, "the run still waits");

  const mark = serveLog.length;
  const output = await graph.invoke({ resume: ANSWER }, { signal: signal() });
  assert.deepEqual(output?.value, ANSWER, `the plan node's output is the resume value: ${JSON.stringify(output)}`);
  assert.equal((await client.runs.get(first.runId)).status, "succeeded", "the waiting run carried on");
  const operations = await operationsSince(mark);
  assert.ok(operations.includes("listInterrupts") && operations.includes("resolveInterrupt"), operations.join(","));
  assert.ok(!operations.some((operation) => /^create.*Run/.test(operation)), `no run was started: ${operations.join(",")}`);

  // The stream form with a LangGraph Command instance: a second thread waits, and the resumed run streams to its end.
  const other = await client.threads.create({ entryId: "wait-answer", name: "js graph stream" });
  const otherGraph = graph.withConfig({ configurable: { thread_id: other.id } });
  const waiting = await otherGraph.invoke({ ticket: "js-3" }, { signal: signal() });
  assert.equal(typeof waiting.runId, "string");
  let end;
  for await (const part of otherGraph.stream(new Command({ resume: { plan: "team", seats: 9 } }), { signal: signal() })) {
    if (part.event === "studio.end") end = part.data;
  }
  assert.equal(end?.status, "succeeded", serveLog);
  assert.deepEqual((await client.runs.get(waiting.runId)).output?.value, { plan: "team", seats: 9 });
});

/** Runs a Python program with the checkout's client; it prints one JSON line. Bounded by a timeout. */
async function python(program, extraEnv = {}) {
  const child = spawn("python3", ["-I", "-c", program], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const kill = setTimeout(() => child.kill("SIGKILL"), 60_000);
  const [code] = await once(child, "exit");
  clearTimeout(kill);
  assert.equal(code, 0, `exit ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}\nserver:\n${serveLog}`);
  return JSON.parse(stdout.trim().split("\n").at(-1));
}

const PY_PRELUDE = `
import asyncio, json, os, sys, types
from dataclasses import dataclass
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError, RemoteGraph
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"], timeout=30)
`;
// LangGraph is not a dependency of this checkout: a stand-in langgraph.types module with Command's dataclass shape is
// loaded, as importing langgraph would load it. This is not LangGraph acceptance evidence.
const PY_LANGGRAPH = `
@dataclass
class Command:
    graph: object = None
    update: object = None
    resume: object = None
    goto: object = ()
langgraph, lg_types = types.ModuleType("langgraph"), types.ModuleType("langgraph.types")
lg_types.Command, langgraph.types = Command, lg_types
sys.modules.update({"langgraph": langgraph, "langgraph.types": lg_types})
`;

test("the Python RemoteGraph resumes a waiting thread with a Command against the same server", { timeout: 180_000 }, async () => {
  const started = await python(`${PY_PRELUDE}
thread = client.threads.create({"entryId": "wait-answer", "name": "py graph resume"})
first = RemoteGraph(client, entry="wait-answer").invoke({"ticket": "py-1"}, {"configurable": {"thread_id": thread["id"]}})
print(json.dumps({"thread": thread["id"], "first": first}))
`);
  assert.equal(typeof started.first.run_id, "string", JSON.stringify(started));
  assert.ok(Array.isArray(started.first.__interrupt__), "a waiting run returns the interrupt shape");

  const mark = serveLog.length;
  const refused = await python(`${PY_PRELUDE}${PY_LANGGRAPH}
graph = RemoteGraph(client, entry="wait-answer")
config = {"configurable": {"thread_id": os.environ["THREAD"]}}
out = []
for command, cfg in (({"resume": 1, "goto": "nowhere"}, config), (Command(update={"a": 1}), config),
                     ({"resume": 1, "ticket": "py-2"}, config), ({"resume": 1}, None)):
    try:
        graph.invoke(command, cfg)
        out.append("accepted")
    except RemoteAgentError as error:
        out.append([error.code, str(error).split(":")[0]])
print(json.dumps(out))
`, { THREAD: started.thread });
  // A goto to a node the workflow does not have (409), and an update without the answer (400), reach the server, which
  // refuses them for a native workflow before anything is decided.
  assert.deepEqual(refused, [["invalid_run", 'command.goto names "nowhere", a node this workflow does not have'],
    ["invalid_run", "A workflow entry's waiting interrupt takes command.resume, its answer; command.update goes with it, and command.goto goes with it or runs alone"],
    ["invalid_request", "Send input or a Command, not both"], ["invalid_request", "A Command resumes the thread named by configurable.thread_id"]]);
  assert.deepEqual(await operationsSince(mark),
    ["createThreadRun", "resumeRun", "updateThreadState", "createThreadRun", "resumeRun", "updateThreadState"],
    "only the two commands reached the server, each authorized as a resume and its goto or update as a state write");

  const resumeMark = serveLog.length;
  const resumed = await python(`${PY_PRELUDE}${PY_LANGGRAPH}
thread = os.environ["THREAD"]
graph = RemoteGraph(client, entry="wait-answer").with_config({"configurable": {"thread_id": thread}})
waiting = client.interrupts.list(thread_id=thread)["interrupts"]
output = graph.invoke({"resume": {"plan": "basic", "seats": 2, "note": "py"}})
other = client.threads.create({"entryId": "wait-answer", "name": "py graph stream"})
other_graph = graph.with_config({"configurable": {"thread_id": other["id"]}})
pause = other_graph.invoke({"ticket": "py-3"})
async def collect():
    return [part async for part in other_graph.astream(Command(resume={"plan": "team", "seats": 4}))]
events = asyncio.run(collect())
end = [part["data"] for part in events if part["event"] == "studio.end"]
print(json.dumps({"waiting": len(waiting), "value": (output or {}).get("value"), "pause": pause, "end": end,
                  "other": (client.runs.get(pause["run_id"]).get("output") or {}).get("value")}))
`, { THREAD: started.thread });
  assert.equal(resumed.waiting, 1, "the refused Commands left the run waiting");
  assert.deepEqual(resumed.value, { plan: "basic", seats: 2, note: "py" }, "the plan node's output is the resume value");
  assert.equal(resumed.end.at(-1)?.status, "succeeded", serveLog);
  assert.deepEqual(resumed.other, { plan: "team", seats: 4 });
  const operations = await operationsSince(resumeMark);
  assert.ok(operations.includes("resolveInterrupt"), operations.join(","));
});
