import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { registeredCommands } from "./cli-registered-commands.js";
import { publicHelpFamilies } from "./help-public.js";

// Loaded per test, so a missing command fails each test by its own name.
async function teamCommand(args: readonly string[], io: { stdout: (text: string) => void; stderr: (text: string) => void }): Promise<number> {
  const module = await import("./team-command.js");
  return module.teamCommand(args, io);
}

// The first test loads the whole CLI module graph.
vi.setConfig({ testTimeout: 60_000 });

const directories: string[] = [], servers: Server[] = [];
let suiteRoot: string;
beforeAll(async () => {
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  suiteRoot = await mkdtemp(join(root, "team-suite-"));
});
afterAll(async () => { await rm(suiteRoot, { recursive: true, force: true }); });
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

const token = "team-fixture-token-0123456789012";
const ENTRIES = { entries: [{ id: "desk", name: "Desk", agents: [{ id: "planner", name: "Planner", team: true }, { id: "reviewer", name: "Reviewer", team: false }] }, { id: "empty", name: "Empty" }] };
type Reply = { status?: number; body: unknown };

async function fixture(replies: Record<string, Reply>) {
  const dir = await mkdtemp(join(suiteRoot, "case-")); directories.push(dir);
  const tokenFile = join(dir, "token");
  await writeFile(tokenFile, token, { mode: 0o600 });
  vi.stubEnv("HOME", dir); vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_TEAM_SERVER", undefined); vi.stubEnv("OMEGA_TEAM_TOKEN_FILE", undefined);
  const seen: { method: string; url: string; authorization: string | undefined; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      const key = `${req.method} ${req.url}`;
      seen.push({ method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization, body });
      const reply = Object.hasOwn(replies, key) ? replies[key]! : { status: 404, body: { error: { code: "not_found", message: "nothing here" } } };
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  servers.push(server); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const run = async (...args: string[]) => {
    let stdout = "", stderr = "";
    const code = await teamCommand(args, { stdout: (c) => { stdout += c; }, stderr: (c) => { stderr += c; } });
    return { code, stdout, stderr };
  };
  return { url, tokenFile, seen, run, connect: ["--server", url, "--token-file", tokenFile] };
}

const ADD = "POST /studio/v1/entries/desk/team";
const ADDED = "Added Reviewer to the Desk team. Desk's agents can ask Reviewer.";
const ALREADY = "Reviewer is already on the Desk team.";

describe("omega team add", () => {
  it("prints the server's receipt verbatim, exits 0, and sends the add once", async () => {
    const f = await fixture({ [ADD]: { body: { entryId: "desk", agent: { id: "reviewer", name: "Reviewer" }, added: true, receipt: ADDED } } });
    const r = await f.run("add", "reviewer", "--entry", "desk", ...f.connect);
    expect(r).toEqual({ code: 0, stdout: `${ADDED}\n`, stderr: "" });
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toMatchObject({ method: "POST", url: "/studio/v1/entries/desk/team", authorization: `Bearer ${token}` });
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ agentId: "reviewer" });
  });

  it("prints the already-on-the-team receipt and exits 0", async () => {
    const f = await fixture({ [ADD]: { body: { entryId: "desk", agent: { id: "reviewer", name: "Reviewer" }, added: false, receipt: ALREADY } } });
    const r = await f.run("add", "reviewer", "--entry", "desk", ...f.connect);
    expect(r).toEqual({ code: 0, stdout: `${ALREADY}\n`, stderr: "" });
  });

  it("prints the whole server answer as one JSON line with --json", async () => {
    const answer = { entryId: "desk", agent: { id: "reviewer", name: "Reviewer" }, added: true, receipt: ADDED };
    const f = await fixture({ [ADD]: { body: answer } });
    const r = await f.run("add", "reviewer", "--entry", "desk", "--json", ...f.connect);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(answer);
  });

  it("prints the server's message for an unknown agent and exits 1, with nothing on stdout", async () => {
    const message = 'Desk carries no agent "ghost". Run omega team list --entry desk to see its agents.';
    const f = await fixture({ [ADD]: { status: 404, body: { error: { code: "agent_not_found", message } } } });
    const r = await f.run("add", "ghost", "--entry", "desk", ...f.connect);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain(message);
    expect(f.seen).toHaveLength(1);
  });

  it("refuses a missing agent id or entry as a usage error before any request", async () => {
    const f = await fixture({});
    const noEntry = await f.run("add", "reviewer", ...f.connect);
    expect(noEntry.code).toBe(2); expect(noEntry.stderr).toMatch(/--entry/);
    const noAgent = await f.run("add", "--entry", "desk", ...f.connect);
    expect(noAgent.code).toBe(2); expect(noAgent.stderr).toMatch(/one argument/);
    expect(f.seen).toEqual([]);
  });

  it("refuses a blank agent id or one longer than the server takes (200 characters) before any request", async () => {
    const f = await fixture({});
    for (const agentId of [" ", "a".repeat(201)]) {
      const r = await f.run("add", agentId, "--entry", "desk", ...f.connect);
      expect(r.code).toBe(2); expect(r.stderr).toContain("The agent id is 1 to 200 characters, not blank.");
    }
    expect(f.seen).toEqual([]);
    const longest = await fixture({ [ADD]: { body: { entryId: "desk", agent: { id: "a".repeat(200), name: "A" }, added: true, receipt: "Added A to the Desk team. Desk's agents can ask A." } } });
    expect((await longest.run("add", "a".repeat(200), "--entry", "desk", ...longest.connect)).code).toBe(0);
  });

  it("reads the connection from OMEGA_TEAM_SERVER and OMEGA_TEAM_TOKEN_FILE", async () => {
    const f = await fixture({ [ADD]: { body: { entryId: "desk", agent: { id: "reviewer", name: "Reviewer" }, added: true, receipt: ADDED } } });
    vi.stubEnv("OMEGA_TEAM_SERVER", f.url); vi.stubEnv("OMEGA_TEAM_TOKEN_FILE", f.tokenFile);
    const r = await f.run("add", "reviewer", "--entry", "desk");
    expect(r.stdout).toBe(`${ADDED}\n`);
    const half = await f.run("add", "reviewer", "--entry", "desk", "--server", f.url);
    expect(half.code).toBe(2); expect(half.stderr).toMatch(/matched pairs/);
  });
});

describe("omega team list", () => {
  it("prints one line per agent of the entry, with the add command for one that is off the team", async () => {
    const f = await fixture({ "GET /studio/v1/entries": { body: ENTRIES } });
    const r = await f.run("list", "--entry", "desk", ...f.connect);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe("planner  Planner  on the team\nreviewer  Reviewer  not on the team · add it: omega team add reviewer --entry desk\n");
    expect(f.seen.map((s) => s.method)).toEqual(["GET"]);
  });

  it("says so when the entry carries no other agent, and fails for an unknown entry", async () => {
    const f = await fixture({ "GET /studio/v1/entries": { body: ENTRIES } });
    expect((await f.run("list", "--entry", "empty", ...f.connect)).stdout).toBe("(no agents)\n");
    const unknown = await f.run("list", "--entry", "nope", ...f.connect);
    expect(unknown.code).toBe(1); expect(unknown.stderr).toMatch(/nope/);
  });

  it("prints the agents as JSON with --json", async () => {
    const f = await fixture({ "GET /studio/v1/entries": { body: ENTRIES } });
    const r = await f.run("list", "--entry", "desk", "--json", ...f.connect);
    expect(JSON.parse(r.stdout)).toEqual({ entryId: "desk", agents: ENTRIES.entries[0]!.agents });
  });

  it("requires --entry", async () => {
    const f = await fixture({});
    const r = await f.run("list", ...f.connect);
    expect(r.code).toBe(2); expect(r.stderr).toMatch(/--entry/);
  });
});

describe("omega team usage and registration", () => {
  it("prints usage for help, and refuses an unknown action with exit 2", async () => {
    const f = await fixture({});
    const help = await f.run("--help");
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("omega team add <agentId> --entry <id>");
    expect(help.stdout).toContain("omega team list --entry <id>");
    const bad = await f.run("remove");
    expect(bad.code).toBe(2); expect(bad.stderr).toMatch(/add, list/);
  });

  it("is a registered command and appears in the public help", () => {
    expect(registeredCommands()).toContain("team");
    expect(publicHelpFamilies()).toContain("team");
  });
});
