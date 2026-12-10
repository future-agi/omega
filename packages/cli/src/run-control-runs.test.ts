import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DurableRunController, FileDurableRunStore, type AgentSpec } from "@omega/core";
import { RUNS_COMMAND_USAGE, runsCommand } from "./runs-command.js";
import { ownField } from "./own-fields.js";

// omega runs cancel|pause|resume print one run-control summary line and add `control` (omega.run-control/v1) to --json,
// locally (the CLI's own principal: a user named you) and against a Studio server (the server's record when it sends one).
const agent: AgentSpec = { id: "desk", name: "Desk", instructions: "Answer.", model: "echo" };
const token = "fixture-run-control-token-0123456789";
const dirs: string[] = [], servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function folder(): Promise<string> {
  const root = fileURLToPath(new URL("../../../.omega/run-control-runs/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  return dir;
}
async function store(status: "queued" | "paused" | "succeeded" | "cancelled" = "queued") {
  const dir = await folder(), file = join(dir, "runs.json"), runs = new FileDurableRunStore(file);
  const run = await runs.create({ agent, input: { input: "first" }, status: status === "succeeded" || status === "cancelled" ? "queued" : status });
  if (status === "succeeded" || status === "cancelled") await runs.update(run.id, { status });
  return { dir, file, id: run.id, runs };
}
async function invoke(args: string[]) {
  let text = "", err = "";
  const code = await runsCommand(args, { stdout: (chunk) => { text += chunk; }, stderr: (chunk) => { err += chunk; } });
  return { code, text, err };
}

describe("omega runs cancel|pause|resume: local run control", () => {
  it("RCL-01 cancel prints the summary line and --json adds the control record", async () => {
    const s = await store();
    const text = await invoke(["cancel", s.id, "--reason", "wrong input", "--run-store", s.file]);
    expect(text.code).toBe(0);
    expect(text.text).toContain("cancelled: ");
    expect(text.text).toContain("Stopped by you: wrong input\n");
    const second = await store();
    const json = await invoke(["cancel", second.id, "--reason", "wrong input", "--run-store", second.file, "--json"]);
    const parsed = JSON.parse(json.text) as Record<string, unknown>;
    expect(parsed).toMatchObject({ store: second.file, run: { id: second.id, status: "cancelled" } });
    expect(parsed.control).toMatchObject({ schema: "omega.run-control/v1", scope: "run", target: second.id, action: "cancel",
      actor: { kind: "user", display: "you" }, reason: "wrong input", result: { status: "applied", affected: [{ runId: second.id, from: "queued", to: "cancelled" }] } });
    expect(Number.isFinite(Date.parse(String(ownField(parsed.control as object, "at"))))).toBe(true);
  });
  it("RCL-02 cancel of a cancelled run is a noop and of a succeeded run a refusal, with the exit codes kept", async () => {
    const cancelled = await store("cancelled");
    const noop = await invoke(["cancel", cancelled.id, "--run-store", cancelled.file, "--json"]);
    expect(noop.code).toBe(0); expect((JSON.parse(noop.text) as { control: { result: unknown } }).control.result).toEqual({ status: "noop" });
    const done = await store("succeeded");
    const refused = await invoke(["cancel", done.id, "--run-store", done.file]);
    expect(refused.code).toBe(0);
    expect(refused.text).toContain(`Run ${done.id} already ended (succeeded); start a new run to try again.`);
    const json = await invoke(["cancel", done.id, "--run-store", done.file, "--json"]);
    expect((JSON.parse(json.text) as { control: { result: unknown } }).control.result).toMatchObject({ status: "refused", refusal: { code: "RUNCTL_ALREADY_SETTLED", kind: "state" } });
  });
  it("RCL-03 pause and resume print their summary lines; resume keeps re-queuing the run", async () => {
    const s = await store();
    const paused = await invoke(["pause", s.id, "--reason", "lunch", "--run-store", s.file]);
    expect(paused.code).toBe(0); expect(paused.text).toContain("paused: "); expect(paused.text).toContain("Paused by you: lunch\n");
    const resumed = await invoke(["resume", s.id, "--run-store", s.file, "--json"]);
    expect(resumed.code).toBe(0);
    const parsed = JSON.parse(resumed.text) as { run: { status: string }; control: unknown };
    expect(parsed.run.status).toBe("queued");
    expect(parsed.control).toMatchObject({ action: "resume", actor: { kind: "user", display: "you" }, result: { status: "applied", affected: [{ runId: s.id, from: "paused", to: "queued" }] } });
    expect((await s.runs.get(s.id))?.status).toBe("queued");
    const again = await store("paused");
    const text = await invoke(["resume", again.id, "--reason", "back", "--run-store", again.file]);
    expect(text.code).toBe(0); expect(text.text).toContain("re-queued: "); expect(text.text).toContain("Resumed by you.\n");
  });
  it("RCL-04 the controller is given the CLI's actor on cancel and pause", async () => {
    const cancel = vi.spyOn(DurableRunController.prototype, "cancel"), pause = vi.spyOn(DurableRunController.prototype, "pause");
    const s = await store();
    expect((await invoke(["pause", s.id, "--reason", "lunch", "--run-store", s.file])).code).toBe(0);
    expect((await invoke(["cancel", s.id, "--reason", "wrong input", "--run-store", s.file])).code).toBe(0);
    expect(pause.mock.calls[0]).toEqual([s.id, "lunch", undefined, { actor: { kind: "user", display: "you" } }]);
    expect(cancel.mock.calls[0]).toEqual([s.id, "wrong input", undefined, { actor: { kind: "user", display: "you" } }]);
  });
});

interface Seen { method: string; path: string; body: string; prefer: string | undefined }
const view = (id: string, status: string) => ({
  id, workflowId: "workflow", status, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:01Z", traceId: "trace",
  startedAt: "2026-01-01T00:00:00Z", endedAt: status === "running" || status === "queued" || status === "paused" ? null : "2026-01-01T00:00:01Z",
  output: null, supersteps: 1, steps: [], checkpoints: [], threadId: null, entryId: "greet"
});
const serverControl = (action: string, reason?: string) => ({
  schema: "omega.run-control/v1", scope: "run", target: "run-1", action, actor: { kind: "operator", display: "operator key" },
  ...(reason === undefined ? {} : { reason }), at: "2026-11-29T10:00:00.000Z",
  result: { status: "applied", affected: [{ runId: "run-1", from: "running", to: action === "cancel" ? "cancelled" : action === "pause" ? "paused" : "running" }] }
});
async function server(answer: (seen: Seen, res: ServerResponse) => void) {
  const dir = await folder();
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const seen: Seen[] = [];
  const http = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const prefer = req.headers.prefer;
      const entry = { method: req.method ?? "", path: req.url ?? "", body: Buffer.concat(chunks).toString("utf8"), prefer: typeof prefer === "string" ? prefer : undefined };
      seen.push(entry); answer(entry, res);
    });
  });
  servers.push(http);
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  return { seen, url, tokenFile, remote: (...args: string[]) => invoke([...args, "--server", url, "--token-file", tokenFile]) };
}
function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body));
}

describe("omega runs cancel|pause|resume --server: remote run control", () => {
  it("RCR-01 a remote cancel sends its reason as JSON and prints the server's record", async () => {
    const f = await server((_seen, res) => reply(res, 200, { ...view("run-1", "cancelled"), control: serverControl("cancel", "wrong input") }));
    const text = await f.remote("cancel", "run-1", "--reason", "wrong input");
    expect(text).toMatchObject({ code: 0, err: "" });
    expect(f.seen.map((s) => [s.method, s.path])).toEqual([["POST", "/studio/v1/runs/run-1/cancel"]]);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ reason: "wrong input" });
    expect(text.text).toContain("cancelled run-1  cancelled\n");
    expect(text.text).toContain("Stopped by you: wrong input\n");
    const json = await f.remote("cancel", "run-1", "--reason", "wrong input", "--json");
    expect(JSON.parse(json.text)).toMatchObject({ store: f.url, run: { id: "run-1", status: "cancelled" }, control: serverControl("cancel", "wrong input") });
  });
  it("RCR-02 without a server record the CLI builds one; a cancel with no reason still sends {}", async () => {
    const f = await server((_seen, res) => reply(res, 200, view("run-1", "cancelled")));
    const json = await f.remote("cancel", "run-1", "--json");
    expect(JSON.parse(f.seen[0]!.body)).toEqual({});
    expect((JSON.parse(json.text) as { control: unknown }).control).toMatchObject({ schema: "omega.run-control/v1", scope: "run", target: "run-1",
      action: "cancel", actor: { kind: "user", display: "you" }, result: { status: "applied" } });
  });
  it("RCR-03 a remote reason the run-control model refuses is a usage error before any request", async () => {
    const f = await server((_seen, res) => reply(res, 200, view("run-1", "cancelled")));
    const result = await f.remote("cancel", "run-1", "--reason", "x".repeat(281));
    expect(result.code).toBe(2); expect(f.seen).toHaveLength(0); expect(result.err).toContain("reason must be at most 280 characters");
  });
  it("RCR-04 pause POSTs /pause with its reason and prints Paused by you", async () => {
    const f = await server((_seen, res) => reply(res, 200, { ...view("run-1", "paused"), control: serverControl("pause", "lunch") }));
    const text = await f.remote("pause", "run-1", "--reason", "lunch");
    expect(text).toMatchObject({ code: 0, err: "" });
    expect(f.seen.map((s) => [s.method, s.path])).toEqual([["POST", "/studio/v1/runs/run-1/pause"]]);
    expect(f.seen[0]!.prefer).toBeUndefined();
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ reason: "lunch" });
    expect(text.text).toContain("paused run-1  paused\n"); expect(text.text).toContain("Paused by you: lunch\n");
    const pending = await server((_seen, res) => reply(res, 202, { ...view("run-1", "running"), control: serverControl("pause", "lunch") }));
    const requested = await pending.remote("pause", "run-1", "--reason", "lunch");
    expect(requested).toMatchObject({ code: 0, err: "" });
    expect(requested.text).toContain("pause requested run-1  running\n");
    expect(requested.text).toContain("Paused by you: lunch\n");
  });
  it("RCR-05 resume POSTs /resume with {} or its reason, in the background, and prints Resumed by you", async () => {
    const f = await server((_seen, res) => reply(res, 202, { ...view("run-1", "running"), control: serverControl("resume") }));
    const plain = await f.remote("resume", "run-1");
    expect(plain).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(f.seen[0]!.body)).toEqual({}); expect(f.seen[0]!.prefer).toBe("respond-async");
    expect(plain.text).toContain("resumed run-1  running\n"); expect(plain.text).toContain("Resumed by you.\n");
    const json = await f.remote("resume", "run-1", "--reason", "back", "--json");
    expect(JSON.parse(f.seen[1]!.body)).toEqual({ reason: "back" });
    expect(JSON.parse(json.text)).toMatchObject({ run: { id: "run-1", status: "running" }, control: serverControl("resume") });
    expect(f.seen.map((s) => s.path)).toEqual(["/studio/v1/runs/run-1/resume", "/studio/v1/runs/run-1/resume"]);
  });
  it("RCR-06 a refused pause names the run, and pause and resume under the environment pair stay local", async () => {
    const f = await server((_seen, res) => reply(res, 409, { error: { code: "run_not_cancellable", message: "ended" } }));
    const refused = await f.remote("pause", "run-1");
    expect(refused.code).toBe(1); expect(refused.text).toBe(""); expect(refused.err).toContain("run-1"); expect(f.seen).toHaveLength(1);
    const s = await store();
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    expect((await invoke(["pause", s.id, "--run-store", s.file])).code).toBe(0);
    expect(f.seen).toHaveLength(1);
  });
  it("RCR-07 the usage lists the remote pause and resume and the remote cancel reason", () => {
    expect(RUNS_COMMAND_USAGE).toContain("omega runs cancel <runId> --server <url> --token-file <path> [--project-auth-file <path>] [--reason <text>] [--json]");
    expect(RUNS_COMMAND_USAGE).toContain("omega runs pause <runId> --server <url> --token-file <path> [--project-auth-file <path>] [--reason <text>] [--json]");
    expect(RUNS_COMMAND_USAGE).toContain("omega runs resume <runId> --server <url> --token-file <path> [--project-auth-file <path>] [--reason <text>] [--json]");
    expect(RUNS_COMMAND_USAGE).toContain("omega runs resume <runId> [--reason <text>] [--run-store <path>] [--json]");
  });
});
