// `omega runs` on an agent server with project authentication: the bearer identifies the endpoint and no user, so a
// command sends the user credential from --project-auth-file (with --server and --token-file) or
// OMEGA_RUNS_PROJECT_AUTH_FILE (with OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE) in x-omega-project-authorization.
// The server is a real in-process agent server whose authenticate hook admits one synthetic user credential; the run
// it serves is the keyless fixture workflow. The credential and the bearer are synthetic marker words.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startAgentServer } from "@omega/agent-server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runsCommand } from "./runs-command.js";
import { shortRunId } from "./runs-list-table.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../../.omega/runs-project-auth/", import.meta.url));
const TOKEN = "synthetic-serve-bearer-for-project-auth-0000";
const CREDENTIAL = "synthetic-user-credential-alice-marker";
const OTHER = "synthetic-user-credential-mallory-marker";

let dir: string, url: string, tokenFile: string, credentialFile: string, otherFile: string;
let close: (() => Promise<void>) | undefined;
const seen: Array<string | undefined> = [];

beforeAll(async () => {
  await mkdir(SCRATCH, { recursive: true });
  dir = await mkdtemp(path.join(SCRATCH, "case-"));
  await cp(FIXTURE, path.join(dir, "project"), { recursive: true });
  tokenFile = path.join(dir, "token"); credentialFile = path.join(dir, "alice.credential"); otherFile = path.join(dir, "mallory.credential");
  await writeFile(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  await writeFile(credentialFile, `${CREDENTIAL}\n`, { mode: 0o600 });
  await writeFile(otherFile, OTHER, { mode: 0o600 });
  const server = await startAgentServer({
    projectPath: path.join(dir, "project"), port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" },
    // The project's authenticate hook: one user, known by the credential the CLI sends.
    authenticate: ({ headers }) => {
      const sent = headers["x-omega-project-authorization"];
      seen.push(typeof sent === "string" ? sent : undefined);
      return sent === CREDENTIAL ? { kind: "user", id: "alice" } : null;
    }
  });
  url = server.url;
  close = async () => { await server.close(); };
}, 120_000);

afterAll(async () => {
  await close?.();
  await rm(dir, { recursive: true, force: true });
});

afterEach(() => { vi.unstubAllEnvs(); });

async function omega(args: readonly string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "", err = "";
  vi.stubEnv("OMEGA_HOME", path.join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  const code = await runsCommand(args, { stdout: (text) => { out += text; }, stderr: (text) => { err += text; } });
  return { code, out, err };
}
const pair = () => ["--server", url, "--token-file", tokenFile];

describe("omega runs under project authentication", () => {
  it("creates, lists and reports runs with the user credential from --project-auth-file", async () => {
    const created = await omega(["create", "--entry", "greet", "--input", '{"name":"Ada"}', ...pair(), "--project-auth-file", credentialFile]);
    expect(created.err).toBe("");
    expect(created.code).toBe(0);
    const id = /^created (\S+)/.exec(created.out)?.[1];
    expect(id).toBeDefined();
    const joined = await omega(["join", id!, "--timeout", "60", ...pair(), "--project-auth-file", credentialFile]);
    expect(joined.code).toBe(0);
    expect(seen).toContain(CREDENTIAL);

    const listed = await omega(["list", ...pair(), "--project-auth-file", credentialFile]);
    expect(listed.err).toBe("");
    expect(listed.code).toBe(0);
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts).
    expect(listed.out).toContain(shortRunId(id!));

    const stats = await omega(["stats", "--since", "1h", ...pair(), "--project-auth-file", credentialFile]);
    expect(stats.err).toBe("");
    expect(stats.code).toBe(0);
    expect(stats.out).toMatch(/greet\s+1\s+1/);
    expect(`${created.out}${listed.out}${stats.out}`).not.toContain(CREDENTIAL);
  }, 120_000);

  it("reads the credential from OMEGA_RUNS_PROJECT_AUTH_FILE with the environment pair", async () => {
    vi.stubEnv("OMEGA_RUNS_SERVER", url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", tokenFile); vi.stubEnv("OMEGA_RUNS_PROJECT_AUTH_FILE", credentialFile);
    const listed = await omega(["list"]);
    expect(listed.err).toBe("");
    expect(listed.code).toBe(0);
    const cost = await omega(["cost", "--since", "1h"]);
    expect(cost.err).toBe("");
    expect(cost.code).toBe(0);
  }, 60_000);

  it("names the 401 of runs list without a credential, and what to send", async () => {
    const listed = await omega(["list", ...pair()]);
    expect(listed.code).toBe(1);
    expect(listed.out).toBe("");
    expect(listed.err).toContain("error: Run list refused: HTTP 401 ");
    expect(listed.err).toContain("x-omega-project-authorization");
    expect(listed.err).toContain("send a user credential for the project's authenticate hook with --project-auth-file <file>");
    expect(listed.err).not.toContain("Run request failed.");
  }, 60_000);

  it("names the 401 of runs stats without a credential, and keeps its exit code 3", async () => {
    const stats = await omega(["stats", "--since", "1h", ...pair()]);
    expect(stats.code).toBe(3);
    expect(stats.err).toContain("error: Run list refused: HTTP 401 ");
    expect(stats.err).toContain("--project-auth-file <file>");
  }, 60_000);

  it("says what to check when the hook refuses the credential that was sent", async () => {
    const listed = await omega(["list", ...pair(), "--project-auth-file", otherFile]);
    expect(listed.code).toBe(1);
    expect(listed.err).toContain("refused the user credential from --project-auth-file: check that the project's authenticate hook accepts it");
    expect(listed.err).not.toContain(OTHER);
  }, 60_000);

  it("refuses the option without --server and --token-file, and an unreadable file, before any request", async () => {
    const before = seen.length;
    const lone = await omega(["list", "--project-auth-file", credentialFile]);
    expect(lone.code).toBe(2);
    expect(lone.err).toBe("error: --project-auth-file goes with --server and --token-file on the same command; with OMEGA_RUNS_SERVER, set OMEGA_RUNS_PROJECT_AUTH_FILE instead.\n");
    const missing = await omega(["list", ...pair(), "--project-auth-file", path.join(dir, "absent")]);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("Could not read --project-auth-file");
    expect(missing.err).not.toContain("absent");
    expect(seen.length).toBe(before);
  }, 60_000);
});

describe("the project credential in output", () => {
  let fake: Server | undefined;
  afterEach(async () => { if (fake) await new Promise<void>((done) => { fake!.close(() => done()); fake!.closeAllConnections(); }); fake = undefined; });

  it("is sent as one header and masked when a server echoes it", async () => {
    const headers: IncomingHttpHeaders[] = [];
    fake = createServer((req, res) => {
      headers.push(req.headers);
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "forbidden", message: `Credential ${CREDENTIAL} is not allowed here.` } }));
    });
    await new Promise<void>((done) => fake!.listen(0, "127.0.0.1", done));
    const fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    const listed = await omega(["list", "--server", fakeUrl, "--token-file", tokenFile, "--project-auth-file", credentialFile]);
    expect(listed.code).toBe(1);
    expect(headers[0]?.["x-omega-project-authorization"]).toBe(CREDENTIAL);
    expect(listed.err).toContain("error: Run list refused: HTTP 403 Credential [redacted] is not allowed here.");
    expect(listed.err).not.toContain(CREDENTIAL);
  }, 60_000);

  async function serve(answer: (url: string) => { status: number; body: unknown }): Promise<{ url: string; headers: IncomingHttpHeaders[] }> {
    const headers: IncomingHttpHeaders[] = [];
    fake = createServer((req, res) => {
      headers.push(req.headers);
      const { status, body } = answer(req.url ?? "");
      res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body));
    });
    await new Promise<void>((done) => fake!.listen(0, "127.0.0.1", done));
    return { url: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`, headers };
  }

  it("is masked before a long refusal is cut for display, so no prefix of it prints", async () => {
    const { url: fakeUrl } = await serve(() => ({ status: 403, body: { error: { code: "forbidden", message: `${"x".repeat(1960)} ${CREDENTIAL}` } } }));
    const listed = await omega(["list", "--server", fakeUrl, "--token-file", tokenFile, "--project-auth-file", credentialFile]);
    expect(listed.code).toBe(1);
    expect(listed.err).not.toContain(CREDENTIAL.slice(0, 12));
  }, 60_000);

  it("keeps --json output valid JSON when a numeric value spells the credential", async () => {
    const numeric = path.join(dir, "numeric.credential");
    await writeFile(numeric, "12345678", { mode: 0o600 });
    const run = { id: "run-1", workflowId: "greet", status: "succeeded", createdAt: "2026-11-28T00:00:00Z", updatedAt: "2026-11-28T00:00:01Z",
      threadId: null, entryId: "greet", traceId: "trace-1", startedAt: "2026-11-28T00:00:00Z", endedAt: "2026-11-28T00:00:01Z", output: 12345678,
      supersteps: 1, steps: [], checkpoints: [] };
    const { url: fakeUrl } = await serve((u) => u.endsWith("/totals") ? { status: 404, body: {} } : { status: 200, body: run });
    const got = await omega(["get", "run-1", "--json", "--server", fakeUrl, "--token-file", tokenFile, "--project-auth-file", numeric]);
    expect(got.err).toBe("");
    expect(got.code).toBe(0);
    const parsed = JSON.parse(got.out) as { run: { output: unknown } };
    expect(parsed.run.output).toBe("[redacted]");
  }, 60_000);

  it("names a refused list --filter page as runs list does, with the credential hint", async () => {
    const { url: fakeUrl } = await serve(() => ({ status: 401, body: { error: { code: "unauthorized", message: "No valid project identity." } } }));
    const listed = await omega(["list", "--filter", 'eq(entry, "greet")', "--server", fakeUrl, "--token-file", tokenFile]);
    expect(listed.code).toBe(1);
    expect(listed.err).toContain("error: Run list refused: HTTP 401 No valid project identity.");
    expect(listed.err).toContain("--project-auth-file <file>");
  }, 60_000);

  it("gives no project-credential hint when the server refused the bearer itself (invalid_token)", async () => {
    const { url: fakeUrl } = await serve(() => ({ status: 401, body: { error: { code: "invalid_token", message: "This request's bearer token is not accepted by this agent server." } } }));
    const listed = await omega(["list", "--server", fakeUrl, "--token-file", tokenFile, "--project-auth-file", credentialFile]);
    expect(listed.code).toBe(1);
    expect(listed.err).toBe("error: Run list refused: HTTP 401 This request's bearer token is not accepted by this agent server.\n");
  }, 60_000);

  it("refuses a credential file with characters an HTTP header cannot carry, before any request", async () => {
    const wide = path.join(dir, "wide.credential");
    await writeFile(wide, "synthetic-credential-\u03c0-marker", { mode: 0o600 });
    const { url: fakeUrl, headers } = await serve(() => ({ status: 200, body: { runs: [], total: 0, nextOffset: null } }));
    const listed = await omega(["list", "--server", fakeUrl, "--token-file", tokenFile, "--project-auth-file", wide]);
    expect(listed.code).toBe(2);
    expect(listed.err).toContain("Could not read --project-auth-file");
    expect(headers).toHaveLength(0);
  }, 60_000);
});
