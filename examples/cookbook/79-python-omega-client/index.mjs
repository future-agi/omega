// Cookbook 79: Python `omega-client` SDK end-to-end loopback verification.
// Keyless and deterministic: run with `node examples/cookbook/79-python-omega-client/index.mjs`.
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "../_shared/fixtures.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const PYTHON_SDK_SRC = join(REPO_ROOT, "sdks/python/omega_client/src");
const DEMO_SCRIPT = fileURLToPath(new URL("./client_demo.py", import.meta.url));
const DEMO_TOKEN = "omega-loopback-demo-token-0001";

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      try {
        resolveBody(raw ? JSON.parse(raw) : {});
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on("error", rejectBody);
  });
}

function runPythonAsync(args, env) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn("python3", args, { cwd: REPO_ROOT, env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", rejectRun);
    child.on("close", (status) => resolveRun({ status, stdout, stderr }));
  });
}

// A request that fails, say because its caller hangs up, gets 500 and the server goes on. Node logs no reason: catch and log what you need.
EventEmitter.captureRejections = true;

/** Minimal loopback Omega deployment server implementing the /studio/v1 routes used by omega-client. */
export async function startLoopbackDeployment(expectedToken = DEMO_TOKEN) {
  const threads = new Map();
  let runSeq = 0;

  const server = createServer(async (req, res) => {
    const auth = req.headers.authorization ?? "";
    if (auth !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "unauthorized", message: `Bearer auth rejected for ${auth}` } }));
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/studio/v1/entries") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ entries: [{ id: "support", name: "Support Desk", kind: "agent" }] }));
      return;
    }

    if (req.method === "POST" && pathname === "/studio/v1/threads") {
      const body = await readJsonBody(req);
      const id = "thr_demo_1";
      threads.set(id, { id, entryId: body.entryId ?? "support", values: {} });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id, entryId: body.entryId ?? "support", status: "idle" }));
      return;
    }

    const runMatch = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(pathname);
    if (req.method === "POST" && runMatch) {
      const thread = threads.get(runMatch[1]);
      if (!thread) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "not_found", message: "Unknown thread" } }));
        return;
      }
      const body = await readJsonBody(req);
      const input = String(body.input ?? "");
      runSeq += 1;
      let output;
      if (input.startsWith("remember ")) {
        const [k, v] = input.slice("remember ".length).split("=");
        thread.values[k] = v;
        output = { reply: `Saved ${k}=${v}.` };
      } else if (input.startsWith("recall ")) {
        const k = input.slice("recall ".length).trim();
        output = { reply: `${k} is ${thread.values[k] ?? "unknown"}.` };
      } else {
        output = { reply: `Echo: ${input}` };
      }
      const runId = `run_demo_${runSeq}`;
      res.writeHead(200, {
        "content-type": "application/json",
        "content-location": `/studio/v1/runs/${runId}`,
        "studio-thread-id": thread.id
      });
      res.end(JSON.stringify({ id: runId, threadId: thread.id, entryId: thread.entryId, status: "succeeded", output }));
      return;
    }

    const stateMatch = /^\/studio\/v1\/threads\/([^/]+)\/state$/.exec(pathname);
    if (req.method === "GET" && stateMatch) {
      const thread = threads.get(stateMatch[1]);
      if (!thread) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "not_found", message: "Unknown thread" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ threadId: thread.id, values: thread.values }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: `Unhandled route ${req.method} ${pathname}` } }));
  });

  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    close: () => new Promise((resolveClose) => server.close(() => resolveClose()))
  };
}

export async function runPythonClientDemo() {
  const deployment = await startLoopbackDeployment(DEMO_TOKEN);
  try {
    const existingPythonPath = process.env.PYTHONPATH ? `${PYTHON_SDK_SRC}:${process.env.PYTHONPATH}` : PYTHON_SDK_SRC;
    const py = await runPythonAsync(
      [DEMO_SCRIPT, deployment.baseUrl, DEMO_TOKEN],
      { ...process.env, PYTHONPATH: existingPythonPath, PYTHONDONTWRITEBYTECODE: "1" }
    );
    if (py.status !== 0) {
      throw new Error(`python3 client_demo.py exited ${py.status}: ${py.stderr || py.stdout}`);
    }
    return JSON.parse(py.stdout.trim());
  } finally {
    await deployment.close();
  }
}

if (isMain(import.meta.url)) {
  const result = await runPythonClientDemo();
  console.log(`python omega-client entry=${result.entryId} | thread=${result.threadId}`);
  console.log(`turn 1: ${result.firstOutput.reply}`);
  console.log(`turn 2: ${result.secondOutput.reply} | state=${JSON.stringify(result.stateValues)}`);
  console.log(`bearer token redacted on 401 error: ${result.tokenMaskedOnError}`);
}
