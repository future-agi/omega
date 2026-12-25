// A test agent process speaking omega-bridge/1, for the bridge package's and Studio's tests (never shipped: the
// package ships dist/ only). `node fake-bridge.mjs --mode <mode> [--entries <json>]`:
//   serve    answers every route; entries from --entries (default: one replay entry `echo`)
//   exit     writes a last line to stderr and exits 1 before it listens
//   silent   never listens (health never answers)
//   bad      describe answers another protocol
// It records what it saw under $OMEGA_BRIDGE_DATA: env.json (the variable names it got, and FAKE_LISTED's value),
// cancelled.json and forgotten.json (run ids and thread ids), pause-marker.json (each run's pauseMarker field), task-status.json (each run's taskStatus field). It exits when its stdin closes or after 120 s.
import { appendFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";

const args = process.argv.slice(2);
const option = (name, fallback) => { const at = args.indexOf(name); return at < 0 ? fallback : args[at + 1]; };
const mode = option("--mode", "serve");
const entries = JSON.parse(option("--entries", JSON.stringify([{ id: "echo", label: "Echo", state: "replay", streams: ["message"] }])));
const port = Number(process.env.OMEGA_BRIDGE_PORT);
const token = process.env.OMEGA_BRIDGE_TOKEN;
const data = process.env.OMEGA_BRIDGE_DATA;

process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
setTimeout(() => process.exit(0), 120_000).unref();

writeFileSync(path.join(data, "env.json"), JSON.stringify({ names: Object.keys(process.env).sort(), listed: process.env.FAKE_LISTED ?? null, values: { ...process.env } }));

if (mode === "exit") {
  process.stderr.write("Traceback (most recent call last):\nPermissionError: [Errno 13] Permission denied: '/app/cache'\n", () => process.exit(1));
} else {
  process.stdout.write("fake bridge starting\n");
}
if (mode === "silent") setInterval(() => undefined, 1_000);

const record = (file, value) => appendFileSync(path.join(data, file), `${JSON.stringify(value)}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const textOf = (input) => typeof input === "string" ? input : input !== null && typeof input === "object" && typeof input.message === "string" ? input.message : JSON.stringify(input);

// Native history here is a deterministic stand-in, not framework/SDK proof.
const nativeHistory = new Map();
const copyMode = option("--copy-mode", "ok");
// Copy modes: ok, busy, existing, lost, and for a fork fork-subgraph and fork-markers (the two fork-only refusals).
// Checkpoint modes: ok, unsupported, busy, invalid, failed, too-large, malformed-response;
// replay additionally supports terminal-error and slow-stream. These are simulated SDK snapshots.
const historyMode = option("--history-mode", "ok");
const replayMode = option("--replay-mode", "ok");
const checkpointHistory = [
  { checkpoint_id: "newer", parent_checkpoint_id: "older", checkpoint_ns: "", next: [], values: { count: 2 } },
  { checkpoint_id: "older", parent_checkpoint_id: null, checkpoint_ns: "", next: ["finish"], values: { count: 1 } }
];
const server = mode !== "serve" && mode !== "bad" ? undefined : createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end("{}"); return; }
  const url = new URL(req.url, "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/omega-bridge/v1/health") { res.writeHead(200, { "content-type": "application/json" }).end("{\"ok\":true}"); return; }
  if (req.method === "GET" && url.pathname === "/omega-bridge/v1/describe") {
    const body = mode === "bad" ? { protocol: "other/9", entries: [] } : { protocol: "omega-bridge/1", agent: { language: "node", version: process.versions.node }, entries, unknownField: 1 };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    return;
  }
  const checkpointRoute = /^\/omega-bridge\/v1\/threads\/([^/]+)\/(history|replay)$/.exec(url.pathname);
  if (req.method === "POST" && checkpointRoute) {
    const threadId = decodeURIComponent(checkpointRoute[1]);
    const operation = checkpointRoute[2];
    const checkpointMode = operation === "history" ? historyMode : replayMode;
    const reply = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body;
    try { body = JSON.parse(raw); } catch { reply(400, { error: `checkpoint_${operation}_invalid_request` }); return; }
    const keys = operation === "history" ? ["entryId", "limit"] : ["entryId", "runId", "checkpointId", "traceparent", "contentLane"];
    // Like bootstrap.py, a replay also takes configurable, context and checkpointIdentity, and pauseMarker only from an
    // entry that describes the pauseMarker capability (an older process answers 400 to the key it does not know).
    const marks = entries.find(entry => entry.id === body?.entryId)?.pauseMarker === "marked-pause-v1";
    const tasks = entries.find(entry => entry.id === body?.entryId)?.taskStatus === "task-status-v1";
    // The per-run options bootstrap.py's replay now takes too (durability, streamModes, breakpoints, nativeStreams, serverAuthUser, checkpoint_ns).
    const optional = operation === "history" ? [] : ["configurable", "context", "checkpointIdentity", "recursionLimit", "durability", "streamModes", "interruptBefore", "interruptAfter", "nativeStreams", "serverAuthUser", "checkpoint_ns",
      ...(marks ? ["pauseMarker"] : []), ...(tasks ? ["taskStatus"] : [])];
    const valid = body !== null && typeof body === "object" && !Array.isArray(body)
      && keys.every(key => Object.hasOwn(body, key)) && Object.keys(body).every(key => keys.includes(key) || optional.includes(key))
      && (!Object.hasOwn(body, "checkpointIdentity") || body.checkpointIdentity === true)
      && (!Object.hasOwn(body, "pauseMarker") || body.pauseMarker === true)
      && (!Object.hasOwn(body, "taskStatus") || body.taskStatus === true)
      && typeof body.entryId === "string" && (operation === "history"
        ? Number.isInteger(body.limit) && body.limit >= 1 && body.limit <= 100
        : [body.runId, body.checkpointId].every(value => typeof value === "string" && value.length > 0)
          && typeof body.traceparent === "string" && typeof body.contentLane === "boolean");
    record(`${operation}.json`, { threadId, body });
    if (!valid || checkpointMode === "invalid") { reply(400, { error: `checkpoint_${operation}_invalid_request` }); return; }
    if (checkpointMode === "unsupported" || entries.find(entry => entry.id === body.entryId)?.checkpointReplay !== "idle-root-sdk-v1") {
      reply(409, { error: `checkpoint_${operation}_unsupported` }); return;
    }
    if (checkpointMode === "busy") { reply(409, { error: "thread_busy" }); return; }
    if (checkpointMode === "failed") { reply(500, { error: `checkpoint_${operation}_failed` }); return; }
    if (operation === "history") {
      if (checkpointMode === "too-large") { reply(413, { error: "checkpoint_history_too_large" }); return; }
      reply(200, { entryId: body.entryId, threadId, checkpoints: checkpointHistory.slice(0, body.limit),
        ...(checkpointMode === "malformed-response" ? { extra: "private diagnostic" } : {}) });
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const send = (kind, value) => res.write(`event: ${kind}\ndata: ${JSON.stringify(value)}\n\n`);
    let closed = false;
    res.on("close", () => { closed = true; record("replay-closed.json", body.runId); });
    if (checkpointMode === "malformed-response") { res.end("event: message\ndata: not JSON\n\n"); return; }
    // The run route's stand-in checkpoint ids (sdk-1, sdk-2) replay too.
    if (checkpointMode === "terminal-error" || !(checkpointHistory.some(checkpoint => checkpoint.checkpoint_id === body.checkpointId)
      || ["sdk-1", "sdk-2"].includes(body.checkpointId))) {
      send("error", { message: "Unknown or foreign checkpoint", code: "checkpoint_not_found" }); res.end(); return;
    }
    if (Object.hasOwn(body, "taskStatus")) record("task-status.json", { entryId: body.entryId, taskStatus: body.taskStatus, replay: true });
    send("message", { text: body.contentLane ? "replaying" : "" });
    if (checkpointMode === "slow-stream") {
      for (let waited = 0; waited < 10_000 && !closed; waited += 100) await sleep(100);
      if (closed) return;
    }
    send("update", { node: "finish", data: { count: 2 } });
    send("final", { output: "done" });
    res.end();
    return;
  }
  const copy = /^\/omega-bridge\/v1\/threads\/([^/]+)\/copy$/.exec(url.pathname);
  if (req.method === "POST" && copy) {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { entryId, targetThreadId, checkpointId } = JSON.parse(raw);
    const sourceThreadId = decodeURIComponent(copy[1]);
    const forking = checkpointId !== undefined;
    record("copied.json", { entryId, sourceThreadId, targetThreadId, ...(forking ? { checkpointId } : {}) });
    const described = entries.find(entry => entry.id === entryId);
    // A fork (checkpointId given) is its own capability (threadFork), a whole copy is threadCopy. Simulated SDK history: the
    // checkpoint "older" holds the first turn, "newer" the first two; the source thread is never written.
    if (forking && (typeof checkpointId !== "string" || checkpointId === "" || checkpointId.length > 200 || /[\u0000-\u001f\u007f]/.test(checkpointId))) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid_thread_copy_request" })); return;
    }
    const depth = forking ? ["older", "newer"].indexOf(checkpointId) + 1 : 0;
    const error = forking ? (described?.threadFork !== "idle-root-checkpoint-v1" ? "thread_copy_unsupported"
      : copyMode === "busy" ? "thread_busy" : nativeHistory.has(targetThreadId) || copyMode === "existing" ? "thread_copy_target_exists"
        : copyMode === "fork-subgraph" ? "thread_fork_subgraph_unsupported" : copyMode === "fork-markers" ? "thread_fork_markers_unsupported"
          : depth === 0 ? "checkpoint_not_found" : null)
      : described?.threadCopy !== "idle-full-history-v1" ? "thread_copy_unsupported"
        : copyMode === "busy" ? "thread_busy" : nativeHistory.has(targetThreadId) || copyMode === "existing" ? "thread_copy_target_exists" : null;
    if (error) { res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ error })); return; }
    nativeHistory.set(targetThreadId, [...(nativeHistory.get(sourceThreadId) ?? [])].slice(0, forking ? depth : undefined));
    if (copyMode === "lost") { res.destroy(); return; }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "copied", threadId: targetThreadId }));
    return;
  }
  const cancel = /^\/omega-bridge\/v1\/runs\/([^/]+)\/cancel$/.exec(url.pathname);
  if (req.method === "POST" && cancel) { record("cancelled.json", decodeURIComponent(cancel[1])); res.writeHead(200).end("{}"); return; }
  const thread = /^\/omega-bridge\/v1\/threads\/([^/]+)$/.exec(url.pathname);
  if (req.method === "DELETE" && thread) { const id = decodeURIComponent(thread[1]); record("forgotten.json", id); nativeHistory.delete(id); res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "forgotten" })); return; }
  if (req.method === "POST" && url.pathname === "/omega-bridge/v1/runs") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const run = JSON.parse(raw);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const send = (kind, value) => res.write(`event: ${kind}\ndata: ${JSON.stringify(value)}\n\n`);
    let closed = false;
    res.on("close", () => { closed = true; });
    const said = textOf(run.input);
    record("runs.json", { entryId: run.entryId, checkpointIdentity: Object.hasOwn(run, "checkpointIdentity") ? run.checkpointIdentity : null });
    res.write(": keep-alive\n\n");
    send("ignored-kind", { anything: true });
    if (Object.hasOwn(run, "pauseMarker")) record("pause-marker.json", { entryId: run.entryId, pauseMarker: run.pauseMarker });
    if (Object.hasOwn(run, "taskStatus")) record("task-status.json", { entryId: run.entryId, taskStatus: run.taskStatus });
    // An input or answer carrying `taskFrames` sends each item as the body of a `task` frame (live subgraph status), then
    // an interrupt (`interruptFrame`), an error (`fail`) or a final.
    const carrier = run.resume !== null ? run.resume : run.input;
    const taskScript = carrier !== null && typeof carrier === "object" && Array.isArray(carrier.taskFrames) ? carrier : undefined;
    if (taskScript !== undefined) for (const body of taskScript.taskFrames) send("task", body);
    // An input with `asks` (a list of {id, value}) asks them one after the other, each under its own interrupt id.
    const asks = run.input !== null && typeof run.input === "object" && Array.isArray(run.input.asks) ? run.input.asks : undefined;
    if (asks !== undefined) {
      const answered = Object.keys(run.resume?.__omega_command__?.resume_map ?? {});
      const next = asks[Math.max(-1, ...answered.map((id) => asks.findIndex((ask) => ask.id === id))) + 1];
      if (next === undefined) send("final", { output: "all answered" }); else send("interrupt", { pause: "interrupt", value: [next] });
      res.end();
      return;
    }
    // An input or answer carrying `interruptFrame` sends exactly that interrupt frame body (marked pause frames).
    const scripted = taskScript !== undefined ? (Object.hasOwn(taskScript, "interruptFrame") ? taskScript : undefined) : [run.resume, run.input].find((value) => value !== null && typeof value === "object" && Object.hasOwn(value, "interruptFrame"));
    if (scripted !== undefined) { send("interrupt", scripted.interruptFrame); res.end(); return; }
    if (taskScript !== undefined) {
      if (taskScript.fail === true) send("error", { message: "ValueError: the agent refused", code: "agent_error" });
      else if (taskScript.cancel === true) send("cancelled", {});
      else send("final", { output: "done" });
      res.end();
      return;
    }
    if (run.resume !== null) { send("final", { output: `resumed: ${textOf(run.resume)}` }); res.end(); return; }
    if (said.includes("fail")) { send("error", { message: "ValueError: the agent refused\nsecond line", code: "agent_error" }); res.end(); return; }
    if (said.includes("interrupt")) { send("interrupt", { value: { question: "Approve?" } }); res.end(); return; }
    if (said.includes("custom")) send("custom", { name: "progress", data: { step: 1 } });
    if (said.includes("update")) send("update", { node: "plan", data: { planned: true } });
    // A deterministic stand-in for SDK checkpoint identity, sent when asked (or regardless, to test it is ignored).
    if (run.checkpointIdentity === true || said.includes("checkpoints-anyway")) {
      send("checkpoint", { checkpointId: "sdk-1", next: ["tools"] });
      send("checkpoint", { checkpointId: "sdk-2", next: [] });
    }
    const first = run.history.find((turn) => turn.role === "user");
    const native = ["threadCopy", "threadFork"].some(key => entries.find(entry => entry.id === run.entryId)?.[key] !== undefined);
    const history = nativeHistory.get(run.threadId) ?? [];
    const reply = native ? `native ${history.length}; first ${history[0] ?? "-"}`
      : `turn ${run.history.length / 2 + 1}; history ${run.history.length}; first ${first === undefined ? "-" : textOf(first.content)}; previous ${JSON.stringify(run.previous)}`;
    if (native && run.threadId !== null) nativeHistory.set(run.threadId, [...history, said]);
    send("message", { text: reply.slice(0, 10) });
    if (said.includes("slow")) {
      for (let waited = 0; waited < 10_000 && !closed; waited += 100) await sleep(100);
      if (closed) return;
    }
    send("message", { text: reply.slice(10) });
    const count = run.previous !== null && typeof run.previous === "object" && typeof run.previous.count === "number" ? run.previous.count : 0;
    send("final", { output: reply, save: { count: count + 1 } });
    res.end();
    return;
  }
  res.writeHead(404).end("{}");
});
server?.listen(port, "127.0.0.1");
