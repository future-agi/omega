import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";

// Exercise built public exports and the actual executable, never mock the session store/runtime.
const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../../../..", import.meta.url));
const agents = pathToFileURL(path.join(repo, "packages/agent-harness/dist/agents/index.js")).href;
const testing = pathToFileURL(path.join(repo, "packages/core/dist/testing.js")).href;
const cliEntry = path.join(repo, "packages/agent-harness/dist/omega-agents-cli.js");
const dirs: string[] = [];
let server: Server | undefined;
afterEach(async () => {
  if (server) { server.closeAllConnections(); await new Promise<void>((resolve) => server!.close(() => resolve())); server = undefined; }
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function directory() { const dir = await mkdtemp(path.join(tmpdir(), "omega-auto-session-")); dirs.push(dir); return realpath(dir); }
const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, name, arguments: args });
const CHILD = `
import { createOmegaAgent } from ${JSON.stringify(agents)};
import { scriptedModel } from ${JSON.stringify(testing)};
const config = JSON.parse(process.env.AUTO_SESSION_CONFIG);
const provider = scriptedModel({ turns: config.turns });
let handle;
try {
  handle = await createOmegaAgent({ provider, workspaceRoot: config.root, approval: () => true, ...config.options });
  const events = [];
  for await (const event of handle.stream(config.input ?? "Record the amber-note and report.txt reference.")) events.push(event);
  console.log(JSON.stringify({ handle: { sessionId: handle.sessionId, persistence: handle.persistence }, events,
    result: events.findLast(e => e.type === "finish").result, requests: provider.requests }));
} catch (error) { console.log(JSON.stringify({ error: error.message, calls: provider.calls })); }
finally { await handle?.close(); }
`;
async function api(root: string | undefined, turns: unknown[], input?: unknown, options?: Record<string, unknown>) {
  const home = await directory();
  const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", CHILD], {
    env: { PATH: path.dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: home,
      AUTO_SESSION_CONFIG: JSON.stringify({ root, turns, input, options }) }, maxBuffer: 4_000_000, timeout: 20_000
  });
  return JSON.parse(stdout);
}

it("automatically persists a public-API session and exposes its id on the handle and events; a fresh process restores todos and artifact references", async () => {
  const root = await directory();
  const first = await api(root, [
    { toolCalls: [call("todo", "omega_todo", { action: "add", title: "Verify report.txt" })] },
    { toolCalls: [call("artifact", "file_write", { path: "report.txt", content: "amber-note: 42" })] }, "Saved report.txt."
  ]);
  expect(first.handle).toEqual({ sessionId: expect.any(String), persistence: "local" });
  const id = first.handle.sessionId;
  expect(first.result).toMatchObject({ status: "completed", sessionId: id, persistence: "local", session: { id, durable: true, restoredMessages: 0 } });
  expect(first.events[0]).toMatchObject({ type: "start", sessionId: id, persistence: "local" });
  expect(await readFile(path.join(root, "report.txt"), "utf8")).toBe("amber-note: 42");
  const second = await api(root, [{ toolCalls: [call("list", "omega_todo", { action: "list" })] }, "Continued."], { task: "Continue", sessionId: id });
  expect(second.result).toMatchObject({ status: "completed", sessionId: id, session: { durable: true, restoredMessages: first.result.session.messages } });
  expect(second.result.todos.items).toEqual(first.result.todos.items);
  expect(JSON.stringify(second.requests[0].messages)).toContain("amber-note");
  expect(JSON.stringify(second.requests[0].messages)).toContain("report.txt");
}, 40_000);

it("two automatic public-API sessions are isolated and private state cannot be read or changed through file tools, links or traversal", async () => {
  const root = await directory();
  const first = await api(root, ["amber-private-history"]);
  expect(first.handle.sessionId).toEqual(expect.any(String));
  const sessions = path.join(root, ".omega", "agents", "sessions");
  const [name] = await readdir(sessions);
  const state = path.join(sessions, name!, "state.json");
  const before = await readFile(state, "utf8");
  expect((await stat(path.dirname(state))).mode & 0o077).toBe(0);
  await symlink(".omega", path.join(root, "alias"));
  const targets = [`.omega/agents/sessions/${name}/state.json`, `alias/agents/sessions/${name}/state.json`, `visible/../.omega/agents/sessions/${name}/state.json`];
  const second = await api(root, [{ toolCalls: targets.flatMap((target, i) => [
    call(`r${i}`, "file_read", { path: target }), call(`w${i}`, "file_write", { path: target, content: "overwrite" })
  ]) }, { toolCalls: [call("list", "file_list", { path: "." }), call("search", "workspace_search", { query: "amber-private-history" })] }, "Refused."]);
  expect(second.handle.sessionId).not.toBe(first.handle.sessionId);
  expect(second.result).toMatchObject({ status: "completed", session: { restoredMessages: 0 } });
  expect(JSON.stringify(second.requests[0])).not.toContain("amber-private-history");
  const results = second.events.filter((e: { type: string }) => e.type === "tool-result");
  expect(results.slice(0, 6).every((e: { ok: boolean }) => !e.ok)).toBe(true);
  expect(JSON.stringify(results.slice(6))).not.toContain(name);
  expect(await readFile(state, "utf8")).toBe(before);
  expect(await readdir(sessions)).toHaveLength(2);
}, 40_000);

it("explicit ephemeral mode is labelled on the public handle, result and events, persists nothing, and rejects a named-session override", async () => {
  const root = await directory();
  const run = await api(root, [{ toolCalls: [call("todo", "omega_todo", { action: "add", title: "Memory only" })] }, "Done."], undefined, { persistence: "ephemeral", context: { offload: true } });
  expect(run.handle).toEqual({ persistence: "ephemeral" });
  expect(run.result).toMatchObject({ status: "completed", persistence: "ephemeral" });
  expect(run.result.session).toBeUndefined();
  expect(run.events[0]).toMatchObject({ type: "start", persistence: "ephemeral" });
  expect(await readdir(root)).toEqual([]);
  const conflict = await api(root, ["must not call"], { task: "x", sessionId: "forbidden" }, { persistence: "ephemeral" });
  expect(conflict).toMatchObject({ calls: 0, error: expect.stringMatching(/ephemeral.*sessionId/) });
  expect(await readdir(root)).toEqual([]);
}, 40_000);

it("validates the persistence choice and explicit workspace before any provider call or storage write", async () => {
  const root = await directory();
  for (const persistence of ["typo", null, false]) {
    const invalid = await api(root, ["must not call"], undefined, { persistence });
    expect(invalid).toMatchObject({ calls: 0, error: expect.stringMatching(/persistence/) });
  }
  for (const missing of [undefined, "relative", path.join(root, "missing")]) {
    expect(await api(missing, ["must not call"])).toMatchObject({ calls: 0, error: expect.any(String) });
  }
  expect(await readdir(root)).toEqual([]);
}, 40_000);

type Reply = { role: "assistant"; content: string; tool_calls?: Array<{ function: { name: string; arguments: Record<string, unknown> } }> };
async function cliFixture() {
  const replies: Reply[] = [], requests: unknown[] = [], contacts: string[] = [];
  server = createServer((request, response) => {
    contacts.push(request.url ?? "");
    let body = ""; request.setEncoding("utf8"); request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      if (request.url === "/api/show") { response.end(JSON.stringify({ capabilities: ["completion", "tools"] }) + "\n"); return; }
      if (request.url !== "/api/chat") { response.writeHead(404).end(); return; }
      requests.push(JSON.parse(body));
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.end(JSON.stringify({ message: replies.shift() ?? { role: "assistant", content: "fixture exhausted" }, done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 }) + "\n");
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("no fixture port");
  const home = await directory(), root = await directory();
  const env = { PATH: path.dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: home, OLLAMA_HOST: `http://127.0.0.1:${address.port}`, OMEGA_NO_UPDATE_CHECK: "1" };
  const run = (...args: string[]) => exec(process.execPath, [cliEntry, "run", "Remember the amber-note report.txt reference", "--model", "ollama:auto-session-fixture", "--workspace", root, ...args], { env, maxBuffer: 4_000_000, timeout: 20_000 });
  const withoutWorkspace = () => exec(process.execPath, [cliEntry, "run", "x", "--model", "ollama:auto-session-fixture"], { env, timeout: 20_000 });
  return { replies, requests, contacts, run, root, withoutWorkspace };
}
const toolReply = (name: string, args: Record<string, unknown>): Reply => ({ role: "assistant", content: "", tool_calls: [{ function: { name, arguments: args } }] });

it("the spawned CLI defaults to durable sessions and restores conversation, todos and offloaded artifact references in a fresh process", async () => {
  const { replies, requests, run, root } = await cliFixture();
  const artifact = "amber-artifact-line\n".repeat(500);
  await writeFile(path.join(root, "report.txt"), artifact);
  replies.push(toolReply("omega_todo", { action: "add", title: "Verify report.txt" }), toolReply("file_read", { path: "report.txt" }), { role: "assistant", content: "Saved reference." });
  const first = await run("--stream", "--offload");
  const events = first.stdout.trim().split("\n").map((s) => JSON.parse(s));
  const result = events.at(-1).result, id = result.sessionId;
  expect(result).toMatchObject({ status: "completed", persistence: "local", session: { id, durable: true, restoredMessages: 0 } });
  expect(events[0]).toMatchObject({ type: "start", sessionId: id, persistence: "local" });
  expect(first.stderr).toContain(`session ${id} persisted`);
  const offloaded = events.find((e) => e.type === "context" && e.action === "offloaded");
  expect(offloaded).toBeDefined();
  const before = requests.length;
  replies.push(toolReply("omega_expand", { id: offloaded.id }), toolReply("omega_todo", { action: "list" }), { role: "assistant", content: "Restored reference." });
  const second = JSON.parse((await run("--session", id, "--json", "--offload")).stdout);
  expect(second).toMatchObject({ status: "completed", session: { durable: true, restoredMessages: result.session.messages } });
  expect(second.todos).toEqual(result.todos);
  expect(JSON.stringify(requests[before])).toContain(offloaded.id);
  expect(JSON.stringify(requests.slice(before))).toContain("amber-artifact-line");
  const isolatedAt = requests.length;
  replies.push({ role: "assistant", content: "New context." });
  const other = JSON.parse((await run("--json", "--offload")).stdout);
  expect(other.sessionId).not.toBe(id);
  expect(other.session).toMatchObject({ restoredMessages: 0 });
  expect(JSON.stringify(requests[isolatedAt])).not.toContain(offloaded.id);
  expect(await readdir(path.join(root, ".omega", "agents", "sessions"))).toHaveLength(2);
}, 50_000);

it("the spawned CLI ephemeral opt-out writes no state and rejects conflicting flags or a missing workspace before the fixture is called", async () => {
  const { replies, requests, contacts, run, root, withoutWorkspace } = await cliFixture();
  replies.push({ role: "assistant", content: "Memory only." });
  const first = await run("--ephemeral", "--json");
  expect(JSON.parse(first.stdout)).toMatchObject({ status: "completed", persistence: "ephemeral" });
  expect(first.stderr).toContain("ephemeral");
  expect(await readdir(root)).toEqual([]);
  const before = requests.length, contacted = contacts.length;
  await expect(run("--ephemeral", "--session", "conflict")).rejects.toMatchObject({ code: 2, stderr: expect.stringMatching(/ephemeral.*session/) });
  await expect(withoutWorkspace()).rejects.toMatchObject({ code: 2, stderr: expect.stringMatching(/--workspace is required/) });
  expect(requests).toHaveLength(before);
  expect(contacts).toHaveLength(contacted);
  expect(await readdir(root)).toEqual([]);
}, 30_000);
