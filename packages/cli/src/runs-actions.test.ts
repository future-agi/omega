import * as runStores from "./run-stores.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileDurableRunStore } from "@omega/core";
import { RUNS_COMMAND_USAGE, runsCommand } from "./runs-command.js";
import { runFailureOf } from "./runs-remote.js";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { ownField, regExpTest } from "./own-fields.js";
import { FrameParser } from "./runs-stream.js";

// Loopback fixtures for the remote run actions: cancel, rerun, join and stream, and totals beside get. The wire shapes
// follow packages/studio-protocol (openapi-runs.ts, run-totals.ts); the CLI talks raw HTTP with no protocol import.
const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-actions-token-0123456789";
const view = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  id, workflowId: "workflow", status, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:01Z", traceId: "trace",
  startedAt: "2026-01-01T00:00:00Z", endedAt: status === "running" || status === "queued" ? null : "2026-01-01T00:00:01Z",
  output: status === "succeeded" ? { answer: "forty-two" } : null, supersteps: 1, steps: [], checkpoints: [], threadId: null, entryId: "greet",
  ...extra
});
const tokens = { input: 1000, output: 150, reasoning: 50, total: 1200, reportedCalls: 3 };
const totals = {
  runId: "run-1", status: "succeeded", live: false, startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:01Z",
  wallMs: 1000, agentMs: 900, humanWaitMs: 100, idleMs: 0, waits: 1, modelCalls: 3, toolCalls: 2, models: ["model-a"],
  tokens, cost: { usd: 0.0123, pricedCalls: 3, unpriced: [] }, steps: []
};

interface Seen { method: string; path: string; headers: Record<string, string | string[] | undefined>; body: string }
type Handler = (req: IncomingMessage, res: ServerResponse, seen: Seen) => void;

afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body));
}
function sse(frames: readonly { id?: string; event: string; data: unknown }[]): string {
  return frames.map((frame) => `${frame.id === undefined ? "" : `id: ${frame.id}\n`}event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`).join("");
}

async function fixture(handler: Handler) {
  const root = fileURLToPath(new URL("../../../.omega/runs-actions/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const entry: Seen = { method: Object.hasOwn(req, "method") ? ownField(req, "method") ?? "" : "",
        path: Object.hasOwn(req, "url") ? ownField(req, "url") ?? "" : "", headers: { ...req.headers }, body: Buffer.concat(chunks).toString("utf8") };
      seen.push(entry); handler(req, res, entry);
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const invoke = async (args: string[], signal?: AbortSignal) => {
    let text = "", err = "";
    const code = await runsCommand(args, { stdout: (chunk) => { text += chunk; }, stderr: (chunk) => { err += chunk; }, ...(signal ? { signal } : {}) } as Parameters<typeof runsCommand>[1]);
    return { code, text, err };
  };
  const remote = (...args: string[]) => invoke([...args, "--server", url, "--token-file", tokenFile]);
  const profile = async () => {
    createProfile({ name: "active" }); setActiveProfile(process.env, "active");
    const file = join(profileHome(), "token"); await writeFile(file, token, { mode: 0o600 });
    setProfileConnection(process.env, "active", { studioServer: url, tokenFile: file }, captureProfileRequester());
  };
  const envPair = () => { vi.stubEnv("OMEGA_RUNS_SERVER", url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", tokenFile); };
  return { dir, url, tokenFile, seen, invoke, remote, profile, envPair };
}

async function localStore(dir: string, status: "queued" | "paused" = "queued") {
  const file = join(dir, "local.json"), store = new FileDurableRunStore(file);
  const record = await store.create({ agent: { id: "agent", name: "Agent", instructions: "test", model: "echo" }, input: { input: "word" }, status });
  vi.spyOn(runStores, "withDurableRunStore").mockImplementation(async (_path, body) => body(store));
  return { store, record };
}

describe("omega runs cancel/rerun: mutating remote verbs", () => {
  it("RA-01 cancel with a --server/--token-file pair sends exactly one POST and prints the resulting status", async () => {
    const f = await fixture((_req, res) => json(res, 200, view("run-1", "cancelled")));
    const result = await f.remote("cancel", "run-1");
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(result.text).toContain("run-1"); expect(result.text).toContain("cancelled");
    expect(f.seen.map((s) => [s.method, s.path])).toEqual([["POST", "/studio/v1/runs/run-1/cancel"]]);
    expect(f.seen[0]!.headers.authorization === `Bearer ${token}`).toBe(true);
    expect(f.seen[0]!.headers.prefer).toBeUndefined();
  });
  it("RA-02 a refused cancel is never retried", async () => {
    for (const status of [409, 500, 503]) {
      const f = await fixture((_req, res) => json(res, status, { error: { code: "conflict", message: "ended" } }));
      const result = await f.remote("cancel", "run-1");
      expect(result.code).toBe(1); expect(result.text).toBe(""); expect(result.err.startsWith("error: ")).toBe(true);
      expect(f.seen).toHaveLength(1);
    }
  });
  it("RA-03 cancel --json prints the run summary as one JSON line", async () => {
    const f = await fixture((_req, res) => json(res, 200, view("run-1", "cancelled")));
    const result = await f.remote("cancel", "run-1", "--json");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.text)).toMatchObject({ store: f.url, run: { id: "run-1", status: "cancelled" } });
  });
  it("RA-04 a profile connection never makes cancel remote: it stays local, byte for byte, while the flag pair goes remote", async () => {
    const f = await fixture((_req, res) => json(res, 200, view("run-1", "cancelled")));
    await f.profile();
    const { store, record } = await localStore(f.dir);
    const result = await f.invoke(["cancel", record.id, "--json"]);
    expect(result.code).toBe(0); expect(f.seen).toHaveLength(0);
    expect((await store.get(record.id))?.status).toBe("cancelled");
    expect(JSON.parse(result.text)).toMatchObject({ store: ".omega/runs.json", run: { id: record.id, status: "cancelled" } });
    expect((await f.remote("cancel", "run-1")).code).toBe(0); expect(f.seen).toHaveLength(1);
  });
  it("RA-05 local pause and resume stay local under a profile and under an environment pair", async () => {
    for (const source of ["profile", "env"] as const) {
      const f = await fixture((_req, res) => json(res, 500, {}));
      if (source === "profile") await f.profile(); else f.envPair();
      const { store, record } = await localStore(f.dir);
      expect((await f.invoke(["pause", record.id])).code).toBe(0); expect((await store.get(record.id))?.status).toBe("paused");
      expect((await f.invoke(["resume", record.id])).code).toBe(0); expect((await store.get(record.id))?.status).toBe("queued");
      expect(f.seen).toHaveLength(0);
      // The same connection serves the read-only join.
      expect((await f.invoke(["join", "run-1"])).code).toBe(1); expect(f.seen).toHaveLength(1);
    }
  });
  it("RA-06 rerun refuses a profile-only connection before any request", async () => {
    const f = await fixture((_req, res) => json(res, 202, view("run-2", "queued")));
    await f.profile();
    const result = await f.invoke(["rerun", "run-1"]);
    expect(result.code).toBe(2); expect(result.text).toBe(""); expect(f.seen).toHaveLength(0);
    expect(regExpTest(/--server/, result.err) && regExpTest(/OMEGA_RUNS_SERVER/, result.err)).toBe(true);
  });
  it("RA-07 cancel and rerun run remotely with the OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE pair", async () => {
    const f = await fixture((req, res) => json(res, req.url!.endsWith("/rerun") ? 202 : 200, view(req.url!.endsWith("/rerun") ? "run-2" : "run-1", req.url!.endsWith("/rerun") ? "queued" : "cancelled")));
    f.envPair();
    expect((await f.invoke(["cancel", "run-1"])).code).toBe(0);
    expect((await f.invoke(["rerun", "run-1"])).code).toBe(0);
    expect(f.seen.map((s) => [s.method, s.path])).toEqual([["POST", "/studio/v1/runs/run-1/cancel"], ["POST", "/studio/v1/runs/run-1/rerun"]]);
  });
  it("RA-42 a 404 cancel under the environment pair says how to cancel a local run; under the flag pair it does not", async () => {
    const f = await fixture((_req, res) => json(res, 404, { error: { code: "run_not_found", message: "no such run" } }));
    f.envPair();
    const viaEnv = await f.invoke(["cancel", "run-404"]);
    expect(viaEnv.code).toBe(1);
    expect(viaEnv.err).toContain("No run run-404 on the server. For a run in a local store, pass --run-store <path>.");
    vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
    const viaFlags = await f.invoke(["cancel", "run-404", "--server", f.url, "--token-file", f.tokenFile]);
    expect(viaFlags.code).toBe(1);
    expect(viaFlags.err).toContain("No run run-404 on the server.");
    expect(viaFlags.err).not.toContain("--run-store");
  });
  it("RA-08 an explicit --run-store keeps cancel local under an environment pair", async () => {
    const f = await fixture((_req, res) => json(res, 200, view("run-1", "cancelled")));
    f.envPair();
    const { store, record } = await localStore(f.dir);
    const result = await f.invoke(["cancel", record.id, "--run-store", join(f.dir, "local.json")]);
    expect(result.code).toBe(0); expect(f.seen).toHaveLength(0); expect((await store.get(record.id))?.status).toBe("cancelled");
    expect((await f.invoke(["cancel", "run-1"])).code).toBe(0); expect(f.seen).toHaveLength(1);
  });
  it("RA-09 cancel and rerun refuse an incomplete or mixed pair before any request", async () => {
    const f = await fixture((_req, res) => json(res, 200, view("run-1", "cancelled")));
    const open = vi.spyOn(runStores, "withDurableRunStore").mockRejectedValue(new Error("unexpected store access"));
    for (const action of ["cancel", "rerun"]) {
      for (const args of [["--server", f.url], ["--token-file", f.tokenFile]]) {
        const result = await f.invoke([action, "run-1", ...args]);
        expect(result.code).toBe(2); expect(result.text).toBe(""); expect(regExpTest(/complete pair|pair/i, result.err)).toBe(true);
      }
      vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
      const mixed = await f.invoke([action, "run-1", "--server", f.url]);
      expect(mixed.code).toBe(2);
      vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
    }
    expect(f.seen).toHaveLength(0); expect(open.mock.calls.length).toBe(0);
  });
  it("RA-10 cancel refuses --run-store beside a server connection", async () => {
    const f = await fixture((_req, res) => json(res, 200, view("run-1", "cancelled")));
    for (const action of ["cancel", "rerun"]) {
      const result = await f.remote(action, "run-1", "--run-store", join(f.dir, "x.json"));
      expect(result.code).toBe(2); expect(result.err).toContain("--run-store cannot be combined");
    }
    expect(f.seen).toHaveLength(0);
  });
  it("RA-11 remote cancel sends --reason as its JSON body (run control)", async () => {
    const f = await fixture((_req, res) => json(res, 200, view("run-1", "cancelled")));
    const result = await f.remote("cancel", "run-1", "--reason", "operator");
    expect(result).toMatchObject({ code: 0, err: "" }); expect(f.seen).toHaveLength(1); expect(JSON.parse(f.seen[0]!.body)).toEqual({ reason: "operator" });
    expect(result.text).toContain("Stopped by you: operator\n");
  });
  it("RA-12 rerun sends one respond-async POST with the Idempotency-Key and prints the new run id", async () => {
    const f = await fixture((_req, res) => json(res, 202, view("run-2", "queued")));
    const result = await f.remote("rerun", "run-1", "--idempotency-key", "retry-key-1");
    expect(result).toMatchObject({ code: 0, err: "" }); expect(result.text).toContain("run-2");
    expect(f.seen).toHaveLength(1);
    const seen = f.seen[0]!;
    expect([seen.method, seen.path]).toEqual(["POST", "/studio/v1/runs/run-1/rerun"]);
    expect(seen.headers.prefer).toBe("respond-async"); expect(seen.headers["idempotency-key"]).toBe("retry-key-1");
    expect(JSON.parse(seen.body)).toEqual({});
    const asJson = await f.remote("rerun", "run-1", "--json");
    expect(JSON.parse(asJson.text)).toMatchObject({ store: f.url, run: { id: "run-2", status: "queued" } });
  });
  it("RA-13 rerun validates --idempotency-key like create, before any request", async () => {
    const f = await fixture((_req, res) => json(res, 202, view("run-2", "queued")));
    for (const key of ["p.v1.reserved", "has space", "x".repeat(256)]) {
      const result = await f.remote("rerun", "run-1", "--idempotency-key", key);
      expect(result.code).toBe(2); expect(result.err).toContain("--idempotency-key must be");
    }
    expect(f.seen).toHaveLength(0);
  });
  it("RA-14 rerun with no connection at all is refused as remote-only", async () => {
    const f = await fixture((_req, res) => json(res, 202, view("run-2", "queued")));
    const result = await f.invoke(["rerun", "run-1"]);
    expect(result.code).toBe(2); expect(result.err).toContain("remote-only"); expect(f.seen).toHaveLength(0);
  });
});

describe("omega runs join", () => {
  it("RA-15 a succeeded run exits 0 with its status and masked output summary", async () => {
    const f = await fixture((_req, res) => json(res, 200, view("run-1", "succeeded", { output: { answer: "forty-two", leaked: token } })));
    const result = await f.remote("join", "run-1");
    expect(result.code).toBe(0); expect(result.text).toContain("succeeded"); expect(result.text).toContain("forty-two");
    expect(result.text.includes(token)).toBe(false);
    expect(f.seen.map((s) => [s.method, s.path])).toEqual([["GET", "/studio/v1/runs/run-1/join"]]);
  });
  it.each(["failed", "cancelled"])("RA-16 a %s run exits 1 and still prints its status", async (status) => {
    const f = await fixture((_req, res) => json(res, 200, view("run-1", status, { error: status === "failed" ? "boom" : null })));
    const result = await f.remote("join", "run-1");
    expect(result.code).toBe(1); expect(result.text).toContain(status);
  });
  it("RA-17 join --timeout stops waiting with a clear line and exit 1", async () => {
    const f = await fixture(() => { /* never answers */ });
    const started = performance.now();
    const result = await f.remote("join", "run-1", "--timeout", "1");
    expect(result.code).toBe(1); expect(result.text).toBe("");
    expect(regExpTest(/did not (end|stop) within 1 s/i, result.err)).toBe(true);
    expect(performance.now() - started).toBeLessThan(10_000);
  });
  it("RA-18 join --json prints the run summary", async () => {
    const f = await fixture((_req, res) => json(res, 200, view("run-1", "succeeded")));
    const result = await f.remote("join", "run-1", "--json");
    expect(result.code).toBe(0); expect(JSON.parse(result.text)).toMatchObject({ store: f.url, run: { id: "run-1", status: "succeeded", output: { answer: "forty-two" } } });
  });
  it("RA-19 join is read-only, so it may use the profile pair", async () => {
    const f = await fixture((_req, res) => json(res, 200, view("run-1", "succeeded")));
    await f.profile();
    expect((await f.invoke(["join", "run-1"])).code).toBe(0); expect(f.seen).toHaveLength(1);
  });
  it("RA-20 join refuses a bad --timeout before any request", async () => {
    const f = await fixture((_req, res) => json(res, 200, view("run-1", "succeeded")));
    for (const value of ["0", "-1", "1.5", "abc", "86401"]) {
      const result = await f.remote("join", "run-1", "--timeout", value);
      expect(result.code).toBe(2); expect(result.err).toContain("--timeout");
    }
    expect(f.seen).toHaveLength(0);
  });
  it("RA-21 join and stream with no connection are refused as remote-only", async () => {
    const f = await fixture((_req, res) => json(res, 200, view("run-1", "succeeded")));
    for (const action of ["join", "stream"]) {
      const result = await f.invoke([action, "run-1"]);
      expect(result.code).toBe(2); expect(result.err).toContain("remote-only");
    }
    expect(f.seen).toHaveLength(0);
  });

  // A failed run's reason as Studio sends it: an ordinary failure on the run's last failed step (core workflow.ts step
  // `error`); a thread-state failure as the run's own `error` { code, message } (studio threads/run-views.ts withLink).
  const step = (nodeId: string, status: string, error?: string) => ({ nodeId, kind: "agent", status, superstep: 0,
    startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:01Z", input: null, ...(error === undefined ? {} : { error }) });
  const stepFailure = "synthetic step failure text: the drafting node could not reach its pretend upstream after several polite attempts";
  const earlierFailure = "an earlier synthetic step failure that a later failed step supersedes in the run's own record";
  const stateFailure = "synthetic thread state could not be read back from its pretend store, so the run never started";
  const ordinary = (error: string) => view("run-1", "failed", { steps: [step("plan", "succeeded"), step("outline", "failed", earlierFailure),
    step("draft", "failed", error), step("review", "skipped")] });
  const threadState = () => view("run-1", "failed", { error: { code: "thread_state_unavailable", message: stateFailure } });
  it("RA-43 join prints an ordinary failed run's reason from its last failed step", async () => {
    const f = await fixture((_req, res) => json(res, 200, ordinary(stepFailure)));
    const result = await f.remote("join", "run-1");
    const lines = result.text.split("\n");
    expect(result.code).toBe(1); expect(lines[0]).toBe("run-1  failed");
    expect(lines).toContain(`error: ${stepFailure}`);
    expect(result.text.includes(earlierFailure)).toBe(false);
  });
  it("RA-44 join cuts and redacts a failed step's reason the way it shows every line", async () => {
    const f = await fixture((_req, res) => json(res, 200, ordinary(`synthetic step failure text quoting ${token} ${"w".repeat(600)}`)));
    const result = await f.remote("join", "run-1");
    const line = result.text.split("\n").find((l) => l.startsWith("error: "));
    expect(result.code).toBe(1); expect(line).toBeDefined();
    expect(line!.startsWith("error: synthetic step failure text quoting [redacted] w")).toBe(true);
    expect(line!.length).toBeLessThan(400); expect(result.text.includes(token)).toBe(false);
  });
  it("RA-45 join prints a thread-state failure's message from the run's own error object", async () => {
    const f = await fixture((_req, res) => json(res, 200, threadState()));
    const result = await f.remote("join", "run-1");
    expect(result.code).toBe(1); expect(result.text.split("\n")).toContain(`error: ${stateFailure}`);
    expect(result.text.includes("thread_state_unavailable")).toBe(false);
  });
  it("RA-46 join names no reason for a failed run with neither a failed step's error nor its own", async () => {
    const f = await fixture((_req, res) => json(res, 200, view("run-1", "failed", { steps: [step("plan", "succeeded"), step("draft", "failed")] })));
    const result = await f.remote("join", "run-1");
    expect(result.code).toBe(1); expect(result.text).toBe("run-1  failed\n");
    const parsed = JSON.parse((await f.remote("join", "run-1", "--json")).text) as Record<string, unknown>;
    expect(Object.hasOwn(parsed, "error")).toBe(false);
  });
  it("RA-47 join --json carries a failed run's reason beside the run summary", async () => {
    const f = await fixture((_req, res) => json(res, 200, ordinary(stepFailure)));
    const result = await f.remote("join", "run-1", "--json");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.text)).toMatchObject({ store: f.url, run: { id: "run-1", status: "failed" }, error: stepFailure });
    const state = await fixture((_req, res) => json(res, 200, threadState()));
    expect(JSON.parse((await state.remote("join", "run-1", "--json")).text)).toMatchObject({
      run: { error: { code: "thread_state_unavailable", message: stateFailure } }, error: stateFailure });
    const secret = await fixture((_req, res) => json(res, 200, ordinary(`synthetic step failure text quoting ${token}`)));
    const redacted = await secret.remote("join", "run-1", "--json");
    expect(JSON.parse(redacted.text)).toMatchObject({ error: "synthetic step failure text quoting [redacted]" });
    expect(redacted.text.includes(token)).toBe(false);
  });
  it.each(["cancelled", "succeeded"])("RA-48 join names no reason for a %s run that still records a failed step", async (status) => {
    const f = await fixture((_req, res) => json(res, 200, view("run-1", status, { steps: [step("plan", "succeeded"), step("draft", "failed", stepFailure)] })));
    const result = await f.remote("join", "run-1");
    expect(result.text.split("\n").some((l) => l.startsWith("error: "))).toBe(false);
    expect(result.text.includes(stepFailure)).toBe(false);
    const parsed = JSON.parse((await f.remote("join", "run-1", "--json")).text) as Record<string, unknown>;
    expect(Object.hasOwn(parsed, "error")).toBe(false);
  });

  // A workflow-level failure, thrown outside any step, has neither: core workflow.ts writes its reason as the run's
  // `output: { error: <string> }`, and Studio's run view passes `output` through (studio-protocol run.ts runFromRecord).
  const workflowFailure = "synthetic workflow failure text: the pretend graph gave up between its steps, before any node could record a reason";
  const workflowLevel = (error: unknown, status = "failed") => view("run-1", status, { steps: [step("plan", "succeeded")], output: { error } });
  const errorLine = (text: string) => text.split("\n").find((l) => l.startsWith("error: "));
  it("RA-49 join prints a workflow-level failure's reason from the run's output.error, cut and redacted like every line", async () => {
    const f = await fixture((_req, res) => json(res, 200, workflowLevel(workflowFailure)));
    const result = await f.remote("join", "run-1");
    const lines = result.text.split("\n");
    expect(result.code).toBe(1); expect(lines[0]).toBe("run-1  failed");
    expect(lines).toContain(`error: ${workflowFailure}`);
    const long = await fixture((_req, res) => json(res, 200, workflowLevel(`synthetic workflow failure text quoting ${token} ${"w".repeat(600)}`)));
    const cut = await long.remote("join", "run-1");
    const line = errorLine(cut.text);
    expect(cut.code).toBe(1); expect(line).toBeDefined();
    expect(line!.startsWith("error: synthetic workflow failure text quoting [redacted] w")).toBe(true);
    expect(line!.length).toBeLessThan(400); expect(cut.text.includes(token)).toBe(false);
  });
  it("RA-50 join --json carries a workflow-level failure's reason from output.error as its error, redacted", async () => {
    const f = await fixture((_req, res) => json(res, 200, workflowLevel(workflowFailure)));
    const result = await f.remote("join", "run-1", "--json");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.text)).toMatchObject({ store: f.url, run: { id: "run-1", status: "failed", output: { error: workflowFailure } }, error: workflowFailure });
    const secret = await fixture((_req, res) => json(res, 200, workflowLevel(`synthetic workflow failure text quoting ${token}`)));
    const redacted = await secret.remote("join", "run-1", "--json");
    expect(JSON.parse(redacted.text)).toMatchObject({ error: "synthetic workflow failure text quoting [redacted]" });
    expect(redacted.text.includes(token)).toBe(false);
  });
  it("RA-51 join keeps its precedence: a failed step's error, then the run's own error object, then output.error", async () => {
    const stateError = { code: "thread_state_unavailable", message: stateFailure };
    const cases: [unknown, string][] = [
      [view("run-1", "failed", { steps: [step("plan", "succeeded"), step("draft", "failed", stepFailure)], error: stateError, output: { error: workflowFailure } }), stepFailure],
      [view("run-1", "failed", { steps: [step("plan", "succeeded")], error: stateError, output: { error: workflowFailure } }), stateFailure],
      [workflowLevel(workflowFailure), workflowFailure]
    ];
    for (const [answer, reason] of cases) {
      const f = await fixture((_req, res) => json(res, 200, answer));
      const result = await f.remote("join", "run-1");
      expect(result.code).toBe(1); expect(errorLine(result.text)).toBe(`error: ${reason}`);
      expect(JSON.parse((await f.remote("join", "run-1", "--json")).text)).toMatchObject({ error: reason });
    }
  });
  it.each(["cancelled", "succeeded"])("RA-52 join names no reason for a %s run whose output records an error, as it does for a failed one", async (status) => {
    const failed = await fixture((_req, res) => json(res, 200, workflowLevel(workflowFailure)));
    expect(errorLine((await failed.remote("join", "run-1")).text)).toBe(`error: ${workflowFailure}`);
    const f = await fixture((_req, res) => json(res, 200, workflowLevel(workflowFailure, status)));
    const result = await f.remote("join", "run-1");
    expect(result.code).toBe(status === "succeeded" ? 0 : 1); expect(result.text.split("\n")[0]).toBe(`run-1  ${status}`);
    expect(errorLine(result.text)).toBeUndefined();
    const parsed = JSON.parse((await f.remote("join", "run-1", "--json")).text) as Record<string, unknown>;
    expect(Object.hasOwn(parsed, "error")).toBe(false);
  });
  it("RA-53 join ignores an output.error that is not a string without throwing, and reads one that is", async () => {
    const odd: unknown[] = [{ message: "a synthetic nested workflow failure object that is not a plain reason string" }, 42, ["listed", "pretend", "reasons"], null, ""];
    for (const error of odd) {
      const f = await fixture((_req, res) => json(res, 200, workflowLevel(error)));
      const result = await f.remote("join", "run-1");
      expect(result.code).toBe(1); expect(result.text.split("\n")[0]).toBe("run-1  failed");
      expect(errorLine(result.text)).toBeUndefined();
      const parsed = JSON.parse((await f.remote("join", "run-1", "--json")).text) as Record<string, unknown>;
      expect(Object.hasOwn(parsed, "error")).toBe(false);
    }
    const plain = await fixture((_req, res) => json(res, 200, workflowLevel(workflowFailure)));
    expect(errorLine((await plain.remote("join", "run-1")).text)).toBe(`error: ${workflowFailure}`);
    for (const output of [{ error: { message: "synthetic nested object" } }, { error: 42 }, "a plain synthetic string output", [{ error: "inside a pretend array" }], null, 7]) {
      expect(runFailureOf(view("run-1", "failed", { output }))).toBeUndefined();
    }
    expect(runFailureOf(view("run-1", "failed", { output: { error: workflowFailure } }))).toBe(workflowFailure);
  });
});

describe("omega runs stream", () => {
  const events = [
    { id: "1", event: "run.started", data: { type: "run.started" } },
    { id: "2", event: "model.delta", data: { text: "hello" } },
    { id: "3", event: "studio.end", data: { status: "succeeded" } }
  ];
  it("RA-22 prints each SSE event as one line and stops cleanly at studio.end", async () => {
    const f = await fixture((_req, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": heartbeat\n\n"); res.end(sse(events)); });
    const result = await f.remote("stream", "run-1");
    expect(result).toMatchObject({ code: 0, err: "" });
    const lines = result.text.trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("run.started"); expect(lines[1]).toContain("hello"); expect(lines[2]).toContain("studio.end");
    const seen = f.seen[0]!;
    expect([seen.method, seen.path]).toEqual(["GET", "/studio/v1/runs/run-1/stream"]);
    expect(seen.headers.accept).toContain("text/event-stream"); expect(seen.headers["last-event-id"]).toBeUndefined();
  });
  it("RA-23 --json prints one JSON line per event", async () => {
    const f = await fixture((_req, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(sse(events)); });
    const result = await f.remote("stream", "run-1", "--json");
    expect(result.code).toBe(0);
    expect(result.text.trimEnd().split("\n").map((line) => JSON.parse(line) as unknown)).toEqual(events.map((e) => ({ id: e.id, event: e.event, data: e.data })));
  });
  it("RA-24 multi-line data and an event without an id are framed as one event", async () => {
    const f = await fixture((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("event: note\ndata: first\ndata: second\n\nid: 9\nevent: studio.end\ndata: {\"status\":\"succeeded\"}\n\n");
    });
    const result = await f.remote("stream", "run-1", "--json");
    const lines = result.text.trimEnd().split("\n").map((line) => JSON.parse(line) as unknown);
    expect(lines).toEqual([{ id: null, event: "note", data: "first\nsecond" }, { id: "9", event: "studio.end", data: { status: "succeeded" } }]);
  });
  it("RA-25 --max-events caps the events printed", async () => {
    const f = await fixture((_req, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(sse(events)); });
    const result = await f.remote("stream", "run-1", "--max-events", "2", "--json");
    expect(result.code).toBe(0); expect(result.text.trimEnd().split("\n")).toHaveLength(2);
    for (const value of ["0", "x", "-3"]) expect((await f.remote("stream", "run-1", "--max-events", value)).code).toBe(2);
  });
  it("RA-26 an event over 1 MiB stops the stream with exit 1", async () => {
    const f = await fixture((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`id: 1\nevent: big\ndata: ${"x".repeat(1048577)}\n\n${sse([events[2]!])}`);
    });
    const result = await f.remote("stream", "run-1");
    expect(result.code).toBe(1); expect(result.text).toBe(""); expect(regExpTest(/1 MiB/, result.err)).toBe(true);
  });
  it("RA-27 a dropped stream reconnects with Last-Event-ID and reads only what it had not seen", async () => {
    let calls = 0;
    const f = await fixture((_req, res) => {
      calls += 1; res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(calls === 1 ? sse(events.slice(0, 1)) : sse(events.slice(1)));
    });
    const result = await f.remote("stream", "run-1", "--json");
    expect(result.code).toBe(0);
    expect(result.text.trimEnd().split("\n").map((line) => (JSON.parse(line) as { id: string }).id)).toEqual(["1", "2", "3"]);
    expect(f.seen).toHaveLength(2); expect(f.seen[1]!.headers["last-event-id"]).toBe("1");
  });
  it("RA-28 reconnects only a few times when nothing is delivered", async () => {
    const f = await fixture((_req, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(); });
    const result = await f.remote("stream", "run-1");
    expect(result.code).toBe(1); expect(regExpTest(/dropped/i, result.err)).toBe(true);
    expect(f.seen.length).toBeGreaterThan(1); expect(f.seen.length).toBeLessThanOrEqual(6);
  });
  it("RA-29 a refused stream is reported without a retry", async () => {
    const f = await fixture((_req, res) => json(res, 404, { error: { code: "run_not_found" } }));
    const result = await f.remote("stream", "run-1");
    expect(result.code).toBe(1); expect(result.text).toBe(""); expect(f.seen).toHaveLength(1);
  });
  it("RA-30 masks the bearer token in streamed event lines", async () => {
    const leaky = [{ id: "1", event: "tool.result", data: { text: `token ${token} here` } }, events[2]!];
    for (const mode of [[], ["--json"]]) {
      const f = await fixture((_req, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(sse(leaky)); });
      const result = await f.remote("stream", "run-1", ...mode);
      expect(result.code).toBe(0); expect(result.text.includes(token)).toBe(false); expect(result.text).toContain("[redacted]");
    }
  });
  it("RA-31 Ctrl-C exits 130 without a stack trace", async () => {
    const controller = new AbortController();
    const f = await fixture((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" }); res.write(sse(events.slice(0, 1)));
      setTimeout(() => controller.abort(), 50);
    });
    const result = await f.invoke(["stream", "run-1", "--server", f.url, "--token-file", f.tokenFile], controller.signal);
    expect(result.code).toBe(130); expect(result.err.includes("    at ")).toBe(false);
  });
  it("RA-32 a studio.error frame ends the stream with exit 1", async () => {
    const f = await fixture((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" }); res.end(sse([events[0]!, { id: "2", event: "studio.error", data: { error: "worker lost" } }]));
    });
    const result = await f.remote("stream", "run-1");
    expect(result.code).toBe(1); expect(result.text).toContain("run.started"); expect(result.err.startsWith("error: ")).toBe(true);
    expect(f.seen).toHaveLength(1);
  });
});

describe("omega runs get: totals", () => {
  const handler = (totalsStatus: number, totalsBody: unknown): Handler => (req, res) => {
    if (req.url!.endsWith("/totals")) json(res, totalsStatus, totalsBody); else json(res, 200, view("run-1", "succeeded"));
  };
  it("RA-33 shows tokens, cost and calls from GET /totals when it answers 200", async () => {
    const f = await fixture(handler(200, totals));
    const result = await f.remote("get", "run-1");
    expect(result.code).toBe(0); expect(result.text).toContain("1200"); expect(result.text).toContain("0.0123");
    expect(regExpTest(/3 model/, result.text) && regExpTest(/2 tool/, result.text)).toBe(true);
    expect(f.seen.map((s) => s.path)).toEqual(["/studio/v1/runs/run-1", "/studio/v1/runs/run-1/totals"]);
  });
  it.each([
    ["a persisted sender link", "run-2"],
    ["a link supplied by the collector", null]
  ])("runs get preserves ask links and names the collector with %s", async (_label, senderRunId) => {
    const parent = "run-1", child = "run-2";
    const askedBy = { runId: parent, callId: "ask-1", agentId: "trip-planner", agentName: "Trip Planner" };
    const askCalls = [
      { callId: "ask-1", toolName: "ask_agent", ask: { status: "timed_out", agentId: "travel-desk", agentName: "Travel Desk", runId: senderRunId,
        open: false, collectedBy: { callId: "collect-1", afterMs: 3000 } } },
      { callId: "collect-1", toolName: "ask_agent_result", ask: { status: "done", agentId: "travel-desk", agentName: "Travel Desk", runId: child, open: false } }
    ];
    const f = await fixture((req, res) => {
      const path = req.url!;
      if (path.endsWith("/totals")) json(res, 200, { ...totals, runId: path.split("/").at(-2) });
      else if (path.endsWith(child)) json(res, 200, { ...view(child, "succeeded"), askedBy });
      else json(res, 200, { ...view(parent, "succeeded"), askCalls });
    });
    const a = await f.remote("get", parent), b = await f.remote("get", child);
    expect([a.code, b.code]).toEqual([0, 0]);
    expect(a.text.split("\n").filter((line) => line.startsWith("asked run ")))
      .toEqual([`asked run ${child}  Travel Desk  timed out, collected by collect-1  ask call ask-1`]);
    expect(b.text).toContain(`asked by Trip Planner (run ${parent}, ask call ask-1)\n`);
    expect(f.seen.map(({ path }) => path)).toEqual(["/studio/v1/runs/run-1", "/studio/v1/runs/run-1/totals", "/studio/v1/runs/run-2", "/studio/v1/runs/run-2/totals"]);
    expect(JSON.parse((await f.remote("get", parent, "--json")).text).run.askCalls).toEqual(askCalls);
    expect(JSON.parse((await f.remote("get", child, "--json")).text).run.askedBy).toEqual(askedBy);
  });
  it("runs get shows pending and settled asks with their child link or reason it is missing", async () => {
    const pending = { status: "timed_out", code: "ask_timeout", agentId: "travel-desk", agentName: "Travel Desk", open: true };
    const askCalls = [
      { callId: "ask-1", toolName: "ask_agent", ask: { ...pending, runId: "run_travel" } },
      { callId: "ask-2", toolName: "ask_agent", ask: { status: "refused", code: "ask_refused_by_target", agentName: "Payroll", runId: null } },
      { callId: "ask-seat", toolName: "ask_agent", ask: { ...pending, status: "done", open: false, runId: "run_travel_2" } },
      { callId: "ask-4", toolName: "ask_agent", ask: { ...pending, status: "not_sent", code: "ask_run_limit", open: false, runId: null } },
      { callId: "ask-5", toolName: "ask_agent", ask: { ...pending, runId: null }, result: { runId: "run_unlinked" } }
    ];
    const pendingAsks = [{ callId: "ask-archive", agentId: "archivist", runId: "run_archive" }, { callId: "ask-7", agentId: null, runId: null }];
    const f = await fixture((req, res) => {
      if (req.url!.endsWith("/totals")) json(res, 404, { error: { code: "not_found" } });
      else json(res, 200, view("run-1", "running", { askCalls, pendingAsks }));
    });
    const result = await f.remote("get", "run-1");
    expect(result.code).toBe(0);
    expect(result.text.split("\n").filter((line) => line.startsWith("asked run ") || line.startsWith("ask call "))).toEqual([
      "asked run run_travel  Travel Desk  stopped waiting; answer can be collected later  ask call ask-1",
      "ask call ask-2  Payroll  refused (ask_refused_by_target)  no asked run",
      "asked run run_travel_2  Travel Desk  answered  ask call ask-seat",
      "ask call ask-4  Travel Desk  not sent (ask_run_limit)  no asked run",
      "ask call ask-5  Travel Desk  stopped waiting; answer can be collected later  no asked run recorded",
      "asked run run_archive  archivist  waiting for outcome  ask call ask-archive",
      "ask call ask-7  an agent  waiting for outcome  no asked run recorded"
    ]);
    expect(f.seen.map(({ path }) => path)).toEqual(["/studio/v1/runs/run-1", "/studio/v1/runs/run-1/totals"]);
    expect(JSON.parse((await f.remote("get", "run-1", "--json")).text).run.pendingAsks).toEqual(pendingAsks);
  });
  it.each([
    [2, 0, "totals: no token counts reported  cost unknown (no call reported tokens)"],
    [2, 2, "totals: tokens 0 (input 0, output 0, reasoning 0)  cost $0 over 2 priced calls"],
    [0, 0, "totals: cost"]
  ])("runs get words for %i model calls, %i counts reported", async (modelCalls, reportedCalls, expected) => {
    const f = await fixture(handler(200, { ...totals, modelCalls, cost: { usd: 0, pricedCalls: modelCalls, unpriced: [] }, tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls } }));
    const result = await f.remote("get", "run-1");
    expect(result.code).toBe(0);
    expect(result.text).toContain(expected);
  });
  it("a missing run explains which ID to use without listing runs", async () => {
    const id = "run_missing";
    const f = await fixture((_req, res) => json(res, 404, { error: { code: "not_found" } }));
    expect(await f.remote("get", id)).toEqual({ code: 1, text: "", err:
      `error: Run ${id} was not found on this server (HTTP 404). `
      + "If you copied an internal agent run ID from a trace file, use the enclosing workflow run ID instead. "
      + "On the same server and token, omega runs list --json lists workflow run IDs in runs[].id. To list a workflow's recorded agent run IDs, run omega runs get <workflow-run-id> --json and check run.agentRuns.\n" });
    expect(f.seen.map(({ path }) => path)).toEqual([`/studio/v1/runs/${id}`]);
  });
  it("RA-34 --json includes the validated totals", async () => {
    const f = await fixture(handler(200, totals));
    const parsed = JSON.parse((await f.remote("get", "run-1", "--json")).text) as Record<string, unknown>;
    expect(parsed).toMatchObject({ run: { id: "run-1" }, totals: { tokens, modelCalls: 3, toolCalls: 2, cost: { usd: 0.0123, pricedCalls: 3 } } });
  });
  it("Remote runs get JSON retains the live refusal record beside numeric totals", async () => {
    const askCalls = [{ callId: "ask-2", toolName: "ask_agent", ask: {
      status: "refused", code: "ask_refused_by_target", open: false, runId: null, agentId: "payroll", agentName: "Payroll", sent: 1, limit: 4
    }, result: {
      message: "Payroll's settings refused this ask. Dana Okafor (Finance) manages access.",
      refusalSummary: "Not sent · Payroll's settings don't allow Trip Planner to ask. Contact Dana Okafor (Finance) to request access."
    } }];
    const live = view("run-1", "running", { askCalls });
    const f = await fixture((req, res) => {
      if (req.url!.endsWith("/totals")) json(res, 200, { ...totals, status: "running", live: true, endedAt: null, toolCalls: 4 });
      else if (req.url!.startsWith("/studio/v1/runs?")) json(res, 200, { runs: [live], total: 1, nextOffset: null });
      else json(res, 200, live);
    });
    expect(JSON.parse((await f.remote("get", "run-1", "--json")).text)).toMatchObject({ run: { askCalls }, totals: { toolCalls: 4 } });
    const list = JSON.parse((await f.remote("list", "--json")).text) as { runs: unknown[] };
    expect(list.runs[0]).not.toHaveProperty("askCalls");
  });
  it("Remote runs get JSON retains the asking run link but list omits it", async () => {
    const askedBy = { runId: "workflow_run_planner", callId: "ask-1", agentId: "trip-planner", agentName: "Trip Planner" };
    const run = view("run-1", "succeeded", { askedBy });
    const f = await fixture((req, res) => {
      if (req.url!.endsWith("/totals")) json(res, 200, totals);
      else if (req.url!.startsWith("/studio/v1/runs?")) json(res, 200, { runs: [run], total: 1, nextOffset: null });
      else json(res, 200, run);
    });
    expect(JSON.parse((await f.remote("get", "run-1", "--json")).text)).toMatchObject({ run: { askedBy } });
    const list = JSON.parse((await f.remote("list", "--json")).text) as { runs: unknown[] };
    expect(list.runs[0]).not.toHaveProperty("askedBy");
  });
  it.each([
    ["404", 404, { error: { code: "not_found" } }],
    ["500", 500, { error: { code: "internal" } }],
    ["an invalid body", 200, { ...totals, tokens: { input: -1 } }],
    ["another run's totals", 200, { ...totals, runId: "run-9" }]
  ])("RA-35 omits totals without failing on %s", async (_name, status, body) => {
    const f = await fixture(handler(status, body));
    const human = await f.remote("get", "run-1"), asJson = await f.remote("get", "run-1", "--json");
    expect(human.code).toBe(0); expect(human.text).not.toContain("totals");
    expect(asJson.code).toBe(0); expect(Object.hasOwn(JSON.parse(asJson.text) as object, "totals")).toBe(false);
    // Each get asked for the totals once and showed the run anyway.
    expect(f.seen.filter((s) => s.path === "/studio/v1/runs/run-1/totals")).toHaveLength(2);
  });
});

describe("omega runs actions: help", () => {
  it("RA-36 usage lines name join, stream, rerun and remote cancel with their options", () => {
    const usage = RUNS_COMMAND_USAGE.join("\n");
    expect(usage).toContain("omega runs join <runId>"); expect(usage).toContain("--timeout");
    expect(usage).toContain("omega runs stream <runId>"); expect(usage).toContain("--max-events");
    expect(usage).toContain("omega runs rerun <runId>");
    expect(regExpTest(/omega runs cancel <runId> --server <url> --token-file <path>/, usage)).toBe(true);
  });
});

describe("omega runs actions: review follow-ups", () => {
  it("RA-37 a cancel stays local unless the environment pair is complete, and --reason keeps it local", async () => {
    for (const setup of ["server-only", "empty-server", "pair-with-reason"] as const) {
      const f = await fixture((_req, res) => json(res, 200, view("run-1", "cancelled")));
      if (setup === "server-only") vi.stubEnv("OMEGA_RUNS_SERVER", f.url);
      else if (setup === "empty-server") { vi.stubEnv("OMEGA_RUNS_SERVER", ""); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile); }
      else f.envPair();
      const { store, record } = await localStore(f.dir);
      const result = await f.invoke(["cancel", record.id, ...(setup === "pair-with-reason" ? ["--reason", "operator"] : [])]);
      expect(result.code, setup).toBe(0); expect(f.seen).toHaveLength(0);
      expect((await store.get(record.id))?.status).toBe("cancelled");
      vi.restoreAllMocks(); vi.unstubAllEnvs();
    }
  });
  it("RA-38 an incomplete pair on rerun never suggests a profile", async () => {
    const f = await fixture((_req, res) => json(res, 202, view("run-2", "queued")));
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url);
    const result = await f.invoke(["rerun", "run-1"]);
    expect(result.code).toBe(2); expect(result.err).not.toContain("profile studioServer"); expect(f.seen).toHaveLength(0);
  });
  it("RA-39 a 409 rerun without a key does not blame an idempotency key", async () => {
    const f = await fixture((_req, res) => json(res, 409, { error: { code: "invalid_run" } }));
    const result = await f.remote("rerun", "run-1");
    expect(result.code).toBe(1); expect(result.err).not.toContain("--idempotency-key"); expect(result.err).toContain("cannot be run again");
  });
  it("RA-40 a near-cap event is accepted however the network splits it", async () => {
    const data = "x".repeat(1048574);
    for (const split of [false, true]) {
      const f = await fixture((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const body = `id: 1\nevent: big\ndata: ${data}\n\n${sse([{ id: "2", event: "studio.end", data: { status: "succeeded" } }])}`;
        if (!split) { res.end(body); return; }
        const cut = body.indexOf(`${data}\n`) + data.length - 1;
        res.write(body.substring(0, cut)); setTimeout(() => res.end(body.substring(cut)), 20);
      });
      // Human lines are cut for display, so the 1 MiB output cap does not hide the parser's answer.
      const result = await f.remote("stream", "run-1");
      expect(result.code, `split=${split}`).toBe(0); expect(result.text.trimEnd().split("\n")).toHaveLength(2);
    }
  });
  it("RA-41 an event trickled in many small chunks is parsed in linear time", () => {
    const frames: unknown[] = [];
    const parser = new FrameParser((frame) => { frames.push(frame); }, () => undefined, () => new Error("oversize"));
    const started = performance.now();
    parser.push("id: 1\nevent: slow\ndata: ");
    for (let i = 0; i < 100_000; i++) parser.push("yyyyyyyyyy");
    parser.push("\r");
    parser.push("\n\n");
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(frames).toEqual([{ id: "1", event: "slow", data: "y".repeat(1_000_000) }]);
    expect(() => { for (let i = 0; i < 2_000; i++) parser.push(`data: ${"z".repeat(1000)}\n`); }).toThrow("oversize");
  });
});
