// `omega runs stats` and `omega runs cost` for a caller whose runs:read decision refuses the runs its runs:search
// decision lists. The server is a real in-process agent server with a project authentication policy: the user credential
// in x-omega-project-authorization names the user, runs:search lists each user's own runs, and runs:read refuses carol.
// A refused run is counted, named with the server's status, decision and reason. With every run of the window refused,
// both commands print a refusal in place of the table and exit 1. The credentials and the bearer are synthetic marker words.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startAgentServer } from "@omega/agent-server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runsCommand } from "./runs-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../../.omega/runs-unreadable-refusal/", import.meta.url));
const TOKEN = "synthetic-serve-bearer-for-unreadable-runs-0000";
const CAROL = "synthetic-user-credential-carol-marker";
const REASON = "carol may not read run details.";

const AUTH = `const users = { ${JSON.stringify(CAROL)}: 'carol' };
export const auth = {
  authenticate: ({ headers }) => {
    const id = users[headers['x-omega-project-authorization']];
    return id === undefined ? null : { kind: 'user', id };
  },
  auth: {
    'threads:create': ({ principal }) => ({ allow: true, metadata: { owner: principal.id } }),
    'runs:search': ({ principal }) => ({ allow: true, filter: { owner: principal.id } }),
    'runs:read': ({ principal }) => principal.id === 'carol' ? { allow: false, status: 403, reason: ${JSON.stringify(REASON)} } : { allow: true, filter: { owner: principal.id } },
    '*': () => ({ allow: true })
  }
};`;

let dir: string, url: string, tokenFile: string, carolFile: string, runId: string;
let close: (() => Promise<void>) | undefined;

beforeAll(async () => {
  await mkdir(SCRATCH, { recursive: true });
  dir = await mkdtemp(path.join(SCRATCH, "case-"));
  const project = path.join(dir, "project");
  await cp(FIXTURE, project, { recursive: true });
  await writeFile(path.join(project, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(project, "auth.mjs"), AUTH);
  tokenFile = path.join(dir, "token"); carolFile = path.join(dir, "carol.credential");
  await writeFile(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  await writeFile(carolFile, `${CAROL}\n`, { mode: 0o600 });
  const server = await startAgentServer({ projectPath: project, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  url = server.url;
  close = async () => { await server.close(); };
  // One run, created by carol on her own thread: her run list shows it, and her runs:read decision refuses its totals.
  const headers = { authorization: `Bearer ${TOKEN}`, "x-omega-project-authorization": CAROL, "content-type": "application/json" };
  const thread = await fetch(`${url}/studio/v1/threads`, { method: "POST", headers, body: JSON.stringify({ metadata: {} }) });
  expect(thread.status).toBe(201);
  const threadId = (await thread.json() as { id: string }).id;
  const run = await fetch(`${url}/studio/v1/threads/${encodeURIComponent(threadId)}/runs`, { method: "POST", headers, body: JSON.stringify({ entry: "greet", input: { name: "Ada" } }) });
  expect(run.status).toBe(200);
  runId = (await run.json() as { id: string }).id;
}, 120_000);

afterAll(async () => {
  await close?.();
  await rm(dir, { recursive: true, force: true });
});

afterEach(() => { vi.unstubAllEnvs(); });

async function omega(args: readonly string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "", err = "";
  vi.stubEnv("OMEGA_HOME", path.join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const code = await runsCommand([...args, "--server", url, "--token-file", tokenFile, "--project-auth-file", carolFile],
    { stdout: (text) => { out += text; }, stderr: (text) => { err += text; } });
  return { code, out, err };
}

const REFUSAL = `(HTTP 403, decision runs:read: "${REASON}")`;
const HINT = "Refused runs need runs:read for this caller; GET /studio/v1/runs/<runId>/totals as the same caller gives the same 403.";
const ENVELOPE = (action: string) => `This caller lacks runs:read, so the 1 run in the window could not be read.\nNext: Allow runs:read for this caller in the project's auth policy, then run omega runs ${action} again.\n`;

describe("omega runs stats and cost when runs:read refuses the listed runs", () => {
  it("stats counts the refused run, names the status, decision and reason, and exits 1 with a refusal in place of the table", async () => {
    const r = await omega(["stats", "--since", "1h"]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toBe(`1 run could not be read ${REFUSAL}; it counts only by its listed status (succeeded, failed or interrupted in the error rate and --min-runs, cancelled in neither) and has no latency, tokens or models: ${runId}.\n${HINT}\n${ENVELOPE("stats")}`);
    expect(`${r.out}${r.err}`).not.toContain(CAROL);
  }, 60_000);

  it("stats fails a latency gate it cannot confirm, with the same refusal line", async () => {
    const r = await omega(["stats", "--since", "1h", "--max-p95", "30"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`1 run could not be read ${REFUSAL}; it counts only by its listed status`);
    expect(r.err).toContain("Gate failed: 1 finished run could not be read, so the latency gates cannot be confirmed.\n");
  }, 60_000);

  it("cost counts the refused run as stats does, marked unreadable with an unknown cost, and names the refusal", async () => {
    const stats = await omega(["stats", "--since", "1h", "--json"]);
    const r = await omega(["cost", "--since", "1h"]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toBe(`1 run could not be read ${REFUSAL}: ${runId}.\n${HINT}\n${ENVELOPE("cost")}`);
    const cost = JSON.parse((await omega(["cost", "--since", "1h", "--json"])).out) as { total: { runs: number; unreadable: number; costUsd: number | null }; unreadable: number };
    expect(cost.total).toMatchObject({ runs: 1, unreadable: 1, costUsd: null });
    expect(cost.unreadable).toBe(1);
    expect((JSON.parse(stats.out) as { total: { runs: number } }).total.runs).toBe(cost.total.runs);
    expect(`${r.out}${r.err}`).not.toContain(CAROL);
  }, 60_000);

  it("cost with --budget fails closed on the refused run, with the same refusal line", async () => {
    const r = await omega(["cost", "--since", "1h", "--budget", "5"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`1 run could not be read ${REFUSAL}: ${runId}.\n`);
    expect(r.err).toContain("Cost of 1 runs could not be read; the budget cannot be confirmed.\n");
  }, 60_000);
});
