import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { sessionPaths } from "./session-store.js";

// Both real CLI entry points against a loopback Ollama-protocol fixture: scripted replies, no model.
const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../../../..", import.meta.url));
const entrypoints = {
  standalone: [path.join(repo, "packages/agent-harness/dist/omega-agents-cli.js")],
  forward: [path.join(repo, "packages/cli/dist/index.js"), "agents"]
};
const dirs: string[] = [];
let server: Server | undefined;
afterEach(async () => {
  if (server) { server.closeAllConnections(); await new Promise<void>((resolve) => server!.close(() => resolve())); server = undefined; }
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function dir(): Promise<string> { const d = await mkdtemp(path.join(tmpdir(), "omega-cli-session-")); dirs.push(d); return realpath(d); }
type Reply = { role: "assistant"; content: string; tool_calls?: Array<{ function: { name: string; arguments: Record<string, unknown> } }> };
async function fixture(): Promise<{ host: string; chats: Array<{ messages: Array<{ role: string; content: string }> }>; replies: Reply[] }> {
  const chats: Array<{ messages: Array<{ role: string; content: string }> }> = []; const replies: Reply[] = [];
  server = createServer((request, response) => {
    let body = ""; request.setEncoding("utf8"); request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      let data: unknown;
      if (request.url === "/api/show") data = { capabilities: ["completion", "tools"] };
      else if (request.url === "/api/chat") {
        chats.push(JSON.parse(body));
        data = { model: "session-fixture", message: replies.shift() ?? { role: "assistant", content: "FIXTURE EXHAUSTED" }, done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 };
      } else { response.writeHead(404).end(); return; }
      response.writeHead(200, { "content-type": "application/x-ndjson" }); response.end(JSON.stringify(data) + "\n");
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("no loopback address");
  return { host: `http://127.0.0.1:${address.port}`, chats, replies };
}
const todo = (args: Record<string, unknown>) => ({ function: { name: "omega_todo", arguments: args } });

it.each(Object.keys(entrypoints) as Array<keyof typeof entrypoints>)("%s CLI --session persists, restores into the next real request, isolates, and refuses bad ids", async (entry) => {
  const { host, chats, replies } = await fixture();
  const home = await dir(), workspace = await dir(); await mkdir(path.join(home, "tmp"));
  const env = { PATH: path.dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), TMPDIR: path.join(home, "tmp"), OLLAMA_HOST: host, OMEGA_NO_UPDATE_CHECK: "1" };
  const cli = (task: string, ...extra: string[]) => exec(process.execPath, [...entrypoints[entry], "run", task, "--model", "ollama:session-fixture", "--workspace", workspace, "--timeout-ms", "10000", ...extra], { env });

  replies.push({ role: "assistant", content: "", tool_calls: [todo({ action: "add", title: "Report the vault code" })] }, { role: "assistant", content: "Noted." });
  const first = await cli("Remember: the vault code is 7421.", "--session", "demo", "--json");
  const one = JSON.parse(first.stdout);
  expect(one).toMatchObject({ status: "completed", sessionId: "demo", session: { id: "demo", persistence: "local", durable: true, restoredMessages: 0, messages: 4, execution: "idle" } });
  expect(first.stderr).toContain("omega-agents: completed"); expect(first.stderr).toContain("session demo persisted (revision");

  replies.push({ role: "assistant", content: "The code is 7421 and todo g1 is open." });
  const before = chats.length;
  const second = await cli("What is the code and which todo is open?", "--session", "demo");
  expect(second.stdout).toBe("The code is 7421 and todo g1 is open.\n");
  expect(second.stderr).toMatch(/session demo persisted \(revision \d+, 6 messages, 4 restored, idle\)/);
  const restored = JSON.stringify(chats[before]!.messages);
  expect(restored).toContain("the vault code is 7421"); expect(restored).toMatch(/\\"id\\":\\"g1\\"/);

  replies.push({ role: "assistant", content: "I have no earlier context." });
  const isolatedAt = chats.length;
  const other = JSON.parse((await cli("What code?", "--session", "other", "--json")).stdout);
  expect(other.session).toMatchObject({ id: "other", restoredMessages: 0 });
  expect(JSON.stringify(chats[isolatedAt]!.messages)).not.toContain("7421");

  replies.push({ role: "assistant", content: "Stateless." });
  const statelessAt = chats.length;
  const stateless = JSON.parse((await cli("What code?", "--ephemeral", "--json")).stdout);
  expect(stateless.session).toBeUndefined(); expect(JSON.stringify(chats[statelessAt]!.messages)).not.toContain("7421");

  const requests = chats.length;
  for (const bad of ["../escape", ".hidden"]) {
    await expect(cli("x", "--session", bad)).rejects.toMatchObject({ code: 2, stdout: "", stderr: expect.stringMatching(/session ids are 1-64 characters/) });
  }
  expect(chats.length).toBe(requests);
  expect((await readdir(workspace)).sort()).toEqual([".omega"]);
}, 120_000);

async function seededCli(entry: keyof typeof entrypoints, sessionId: string) {
  const { host, chats, replies } = await fixture();
  const home = await dir(), workspace = await dir(); await mkdir(path.join(home, "tmp"));
  const env = { PATH: path.dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), TMPDIR: path.join(home, "tmp"), OLLAMA_HOST: host, OMEGA_NO_UPDATE_CHECK: "1" };
  const args = (task: string, ...extra: string[]) => [...entrypoints[entry], "run", task, "--model", "ollama:session-fixture", "--workspace", workspace, "--session", sessionId, ...extra];
  replies.push({ role: "assistant", content: "Seeded." });
  await exec(process.execPath, args("seed"), { env });
  return { env, args, chats, paths: sessionPaths(workspace, sessionId) };
}

it("refuses an unwritable session directory with exit 2 and an actionable storage message before any model call", async () => {
  const { env, args, chats, paths } = await seededCli("standalone", "locked");
  const before = readFileSync(paths.state, "utf8"); const requests = chats.length;
  await chmod(paths.dir, 0o500);
  try {
    await expect(exec(process.execPath, args("continue", "--json"), { env })).rejects.toMatchObject({ code: 2, stdout: "",
      stderr: expect.stringMatching(/claim file .*could not be created \(EACCES[\s\S]*Make .* writable/) });
  } finally { await chmod(paths.dir, 0o700); }
  expect(chats.length).toBe(requests); expect(readFileSync(paths.state, "utf8")).toBe(before); expect(existsSync(paths.claim)).toBe(false);
}, 30_000);

it.each([["standalone", "SIGINT"], ["forward", "deadline"]] as const)("%s CLI exits promptly after a %s during a contended open and writes nothing", async (entry, how) => {
  const { env, args, chats, paths } = await seededCli(entry, "contended");
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    const planted = JSON.stringify({ pid: holder.pid, token: "external-holder" });
    writeFileSync(paths.lock, planted);
    const before = readFileSync(paths.state, "utf8"); const requests = chats.length;
    const started = Date.now();
    const cli = spawn(process.execPath, args("wait", "--json", "--timeout-ms", how === "deadline" ? "600" : "60000"), { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", stdoutAt: number | undefined;
    cli.stdout.on("data", (chunk) => { stdout += String(chunk); stdoutAt ??= Date.now() - started; });
    cli.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const exited = new Promise<number | null>((resolve) => cli.on("exit", (code) => resolve(code)));
    if (how === "SIGINT") {
      // The claim exists only once the CLI holds it and is waiting on the planted storage lock.
      while (!existsSync(paths.claim)) { if (cli.exitCode !== null) throw new Error(stderr); await new Promise((resolve) => setTimeout(resolve, 10)); }
      await new Promise((resolve) => setTimeout(resolve, 100));
      cli.kill("SIGINT");
    }
    const code = await exited; const exitAt = Date.now() - started;
    const result = JSON.parse(stdout);
    expect({ code, status: result.status, session: result.session }).toEqual(how === "deadline" ? { code: 1, status: "timed_out", session: undefined } : { code: 130, status: "canceled", session: undefined });
    // The abandoned lock wait must not keep the process alive (it used to linger ~4-5 s).
    expect(exitAt - stdoutAt!).toBeLessThan(1500);
    expect(chats.length).toBe(requests);
    expect(readFileSync(paths.state, "utf8")).toBe(before); expect(readFileSync(paths.lock, "utf8")).toBe(planted); expect(existsSync(paths.claim)).toBe(false);
  } finally { holder.kill("SIGKILL"); }
}, 30_000);
