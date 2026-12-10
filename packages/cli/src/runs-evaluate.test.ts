import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUNS_COMMAND_USAGE, runsCommand } from "./runs-command.js";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { sourcesOf } from "./help-option-sources.js";
import { ownField } from "./own-fields.js";

// Loopback fixtures for `omega runs evaluate | evaluations | to-dataset`. The wire shapes follow the Studio handlers:
// packages/studio/src/runs/evaluations.ts (POST answers 201 with one StudioRunEvaluation, GET answers 200 with
// { protocol, evaluations }), packages/studio/src/datasets/routes.ts (GET test-row answers { protocol, input, output,
// source }; POST rows takes the step form { step: { runId, nodeId, superstep } } and answers 201 with { protocol, dataset,
// row, rows }, the row's source naming that step, datasets/from-step.ts). Every value is a plain, synthetic word.
const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-evaluate-token-0123456789";
const EVALUATIONS = "studio-run-evaluations/1", DATASETS = "studio-datasets/1";
const judge = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: "output.contains", score: 1, passed: true, required: true, weight: 1, reason: "The output holds the expected word.", ...extra });
const evaluation = (id: string, judges: unknown[], extra: Record<string, unknown> = {}) => ({
  protocol: EVALUATIONS, id, runId: "run-1", evaluators: [], score: 1, passed: true, judges, createdAt: "2026-01-02T03:04:05.000Z", ...extra
});
const refusal = (code: string, message: string) => ({ error: { code, message, details: {} } });
const source = { runId: "run-1", nodeId: "answer", superstep: 2, entryId: "entry-1" };
const preview = { protocol: DATASETS, input: { question: "Ping?" }, output: { text: "Pong." }, source };
const added = { protocol: DATASETS, dataset: "triage", row: { id: "row-1", input: { question: "Ping?" }, output: { text: "Pong." }, source, createdAt: "2026-01-02T03:04:05.000Z" }, rows: 3 };
const wordyKey = "evaluate-change-key-chosen-by-the-reader";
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
async function fixture(handler: Handler) {
  const root = fileURLToPath(new URL("../../../.omega/runs-evaluate/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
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
  const invoke = async (args: string[]) => {
    let text = "", err = "";
    const code = await runsCommand(args, { stdout: (chunk) => { text += chunk; }, stderr: (chunk) => { err += chunk; } });
    return { code, text, err };
  };
  const remote = (...args: string[]) => invoke([...args, "--server", url, "--token-file", tokenFile]);
  const profile = async () => {
    createProfile({ name: "active" }); setActiveProfile(process.env, "active");
    const file = join(profileHome(), "token"); await writeFile(file, token, { mode: 0o600 });
    setProfileConnection(process.env, "active", { studioServer: url, tokenFile: file }, captureProfileRequester());
  };
  return { dir, url, tokenFile, seen, invoke, remote, profile };
}
const refused = (r: { code: number; text: string; err: string }, what?: RegExp): void => {
  expect(r.code).toBe(2); expect(r.text).not.toContain("unknown runs action"); expect(r.err).not.toContain("Remote runs support list"); expect(r.err).toMatch(/^error: \S/);
  if (what !== undefined) expect(r.err).toMatch(what);
};

describe("omega runs evaluate", () => {
  it("POSTs one registry evaluator by name to the run's evaluations and prints its verdict and score", async () => {
    const f = await fixture((_req, res) => json(res, 201, evaluation("eval-1", [judge("answer-quality", { score: 0.75, passed: false })], { score: 0.75, passed: false })));
    const r = await f.remote("evaluate", "run-1", "--evaluator", "answer-quality");
    expect(r.err).toBe(""); expect(r.code).toBe(0);
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]!.method).toBe("POST");
    expect(f.seen[0]!.path).toBe("/studio/v1/runs/run-1/evaluations");
    expect(f.seen[0]!.headers.authorization).toBe(`Bearer ${token}`);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ evaluators: [{ ref: "answer-quality" }] });
    expect(typeof f.seen[0]!.headers["idempotency-key"]).toBe("string");
    expect(r.text).toContain("eval-1");
    expect(r.text).toMatch(/answer-quality\s+output\.contains\s+0\.75\s+fail/);
  });
  it("sends two evaluators in order, a version kept, and prints both verdicts", async () => {
    const f = await fixture((_req, res) => json(res, 201, evaluation("eval-2", [judge("answer-quality"), judge("tone-check", { kind: "output.exact", score: 0, passed: false })], { score: 0.5, passed: false })));
    const r = await f.remote("evaluate", "run-1", "--evaluator", "answer-quality@2", "--evaluator", "tone-check");
    expect(r.code).toBe(0);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ evaluators: [{ ref: "answer-quality@2" }, { ref: "tone-check" }] });
    expect(r.text).toMatch(/answer-quality\s+output\.contains\s+1\s+pass/);
    expect(r.text).toMatch(/tone-check\s+output\.exact\s+0\s+fail/);
  });
  it("--json prints the server's whole evaluation as one line", async () => {
    const answer = evaluation("eval-3", [judge("answer-quality")]);
    const f = await fixture((_req, res) => json(res, 201, answer));
    const r = await f.remote("evaluate", "run-1", "--evaluator", "answer-quality", "--json");
    expect(r.code).toBe(0);
    expect(r.text.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(r.text)).toEqual(answer);
  });
  it("sends a given --idempotency-key as the Idempotency-Key header", async () => {
    const f = await fixture((_req, res) => json(res, 201, evaluation("eval-4", [judge("answer-quality")])));
    expect((await f.remote("evaluate", "run-1", "--evaluator", "answer-quality", "--idempotency-key", wordyKey)).code).toBe(0);
    expect(f.seen[0]!.headers["idempotency-key"]).toBe(wordyKey);
  });
  it("sends once and, when the answer is lost, prints the key and the exact repeat command", async () => {
    const f = await fixture((req) => { req.socket.destroy(); });
    const r = await f.remote("evaluate", "run-1", "--evaluator", "answer-quality");
    expect(r.code).toBe(1);
    expect(f.seen).toHaveLength(1);
    const sent = f.seen[0]!.headers["idempotency-key"] as string;
    expect(r.err).toContain("may have been applied");
    expect(r.err).toContain("omega runs evaluations run-1");
    expect(r.err).toContain("omega runs evaluate run-1 --evaluator answer-quality");
    expect(r.err).toContain(`--idempotency-key ${sent}`);
  });
  it("repeats a given --idempotency-key once in the repeat command", async () => {
    const f = await fixture((req) => { req.socket.destroy(); });
    const r = await f.remote("evaluate", "run-1", "--evaluator", "answer-quality", "--idempotency-key", wordyKey);
    expect(r.code).toBe(1);
    expect(r.err.split(`--idempotency-key ${wordyKey}`)).toHaveLength(2);
  });
  it("never uses a profile for a change", async () => {
    const f = await fixture((_req, res) => json(res, 201, evaluation("eval-5", [judge("answer-quality")])));
    await f.profile();
    refused(await f.invoke(["evaluate", "run-1", "--evaluator", "answer-quality"]), /profile is never used/);
    expect(f.seen).toHaveLength(0);
  });
  it("never prints the bearer token, in text or --json", async () => {
    const answer = evaluation("eval-6", [judge("answer-quality", { reason: `Echoed ${token} by mistake.` })]);
    const f = await fixture((_req, res) => json(res, 201, answer));
    for (const extra of [[], ["--json"]]) {
      const r = await f.remote("evaluate", "run-1", "--evaluator", "answer-quality", ...extra);
      expect(r.text + r.err).not.toContain(token);
    }
  });
  it("names a missing run on 404", async () => {
    const f = await fixture((_req, res) => json(res, 404, refusal("not_found", "run run-1 was not found")));
    const r = await f.remote("evaluate", "run-1", "--evaluator", "answer-quality");
    expect(r.code).toBe(1); expect(r.err).toContain("No run run-1 on the server.");
  });
  it("says a run that is not finished cannot be evaluated yet (409 run_not_terminal)", async () => {
    const f = await fixture((_req, res) => json(res, 409, refusal("run_not_terminal", "The run must be terminal before evaluation.")));
    const r = await f.remote("evaluate", "run-1", "--evaluator", "answer-quality");
    expect(r.code).toBe(1); expect(r.err).toContain("run_not_terminal"); expect(r.err).toContain("nothing was changed");
    expect(r.err).not.toContain("may have been applied");
  });
  it("prints the server's own reason for a 422 refusal, without the bearer token, and says nothing was changed", async () => {
    const reason = "$.evaluators[0].usesReference: a run evaluation has no dataset row, so no reference output to compare with";
    const f = await fixture((_req, res) => json(res, 422, refusal("invalid_experiment", `${reason} (${token})`)));
    const r = await f.remote("evaluate", "run-1", "--evaluator", "answer-quality");
    expect(r.code).toBe(1); expect(r.err).toContain("HTTP 422"); expect(r.err).toContain("nothing was changed");
    expect(r.err).toContain("no reference output to compare with");
    expect(r.err).not.toContain("registry");
    expect(r.err).not.toContain(token);
    expect(r.err).not.toContain("may have been applied");
  });
  it("says a 5xx may have changed the run's evaluations and never retries", async () => {
    const f = await fixture((_req, res) => json(res, 503, refusal("storage_unavailable", "down")));
    const r = await f.remote("evaluate", "run-1", "--evaluator", "answer-quality");
    expect(r.code).toBe(1); expect(f.seen).toHaveLength(1); expect(r.err).toContain("may have been applied");
  });
  it("treats an answer that is not an evaluation of this run as unknown: the change may have been applied", async () => {
    const f = await fixture((_req, res) => json(res, 201, { ok: true }));
    const r = await f.remote("evaluate", "run-1", "--evaluator", "answer-quality");
    expect(r.code).toBe(1); expect(r.err).toContain("may have been applied");
  });
  it("exits 2 with no request when --evaluator is missing or malformed", async () => {
    const f = await fixture((_req, res) => json(res, 201, evaluation("eval-7", [judge("answer-quality")])));
    refused(await f.remote("evaluate", "run-1"), /--evaluator/);
    refused(await f.remote("evaluate", "run-1", "--evaluator", "Bad Name"), /--evaluator/);
    refused(await f.remote("evaluate", "run-1", "--evaluator", "answer-quality@0"), /--evaluator/);
    refused(await f.remote("evaluate", "run-1", "--evaluator", "answer-quality", "--evaluator", "answer-quality"), /--evaluator/);
    refused(await f.remote("evaluate", "run-1", "--evaluator", "a", "--bogus", "1"));
    refused(await f.remote("evaluate"), /runId/);
    refused(await f.remote("evaluate", ".", "--evaluator", "answer-quality"), /id/i);
    expect(f.seen).toHaveLength(0);
  });
  it("refuses more than 20 evaluators before any request", async () => {
    const f = await fixture((_req, res) => json(res, 201, evaluation("eval-8", [])));
    const many = Array.from({ length: 21 }, (_, i) => ["--evaluator", `judge-${i}`]).flat();
    refused(await f.remote("evaluate", "run-1", ...many), /20/);
    expect(f.seen).toHaveLength(0);
  });
});

describe("omega runs evaluations", () => {
  const list = { protocol: EVALUATIONS, evaluations: [
    evaluation("eval-1", [judge("answer-quality"), judge("tone-check", { passed: false, score: 0, reason: "Tone differs." })], { score: 0.5, passed: false }),
    evaluation("eval-2", [judge("answer-quality", { reason: "word ".repeat(200) })], { createdAt: "2026-01-03T00:00:00.000Z" })
  ] };
  it("GETs the run's evaluations and prints evaluator, score, verdict, createdAt and comment", async () => {
    const f = await fixture((_req, res) => json(res, 200, list));
    const r = await f.remote("evaluations", "run-1");
    expect(r.err).toBe(""); expect(r.code).toBe(0);
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]!.method).toBe("GET");
    expect(f.seen[0]!.path).toBe("/studio/v1/runs/run-1/evaluations");
    expect(f.seen[0]!.headers["idempotency-key"]).toBeUndefined();
    expect(r.text).toMatch(/2026-01-02T03:04:05\.000Z\s+eval-1\s+answer-quality\s+1\s+pass\s+The output holds the expected word\./);
    expect(r.text).toMatch(/tone-check\s+0\s+fail\s+Tone differs\./);
  });
  it("cuts a long comment for display", async () => {
    const f = await fixture((_req, res) => json(res, 200, list));
    const r = await f.remote("evaluations", "run-1");
    const row = r.text.split("\n").find((line) => line.includes("eval-2"))!;
    expect(row.length).toBeLessThan(500);
  });
  it("--json prints the server's list as one line", async () => {
    const f = await fixture((_req, res) => json(res, 200, list));
    const r = await f.remote("evaluations", "run-1", "--json");
    expect(r.text.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(r.text)).toEqual(list);
  });
  it("says so when the run has no evaluations", async () => {
    const f = await fixture((_req, res) => json(res, 200, { protocol: EVALUATIONS, evaluations: [] }));
    const r = await f.remote("evaluations", "run-1");
    expect(r.code).toBe(0); expect(r.text).toContain("no evaluations for run run-1");
  });
  it("may use the active profile's connection", async () => {
    const f = await fixture((_req, res) => json(res, 200, list));
    await f.profile();
    const r = await f.invoke(["evaluations", "run-1"]);
    expect(r.code).toBe(0); expect(f.seen).toHaveLength(1);
  });
  it("names a missing run on 404 and rejects an answer of the wrong shape", async () => {
    const missing = await fixture((_req, res) => json(res, 404, refusal("not_found", "run run-1 was not found")));
    const r = await missing.remote("evaluations", "run-1");
    expect(r.code).toBe(1); expect(r.err).toContain("No run run-1 on the server.");
    const wrong = await fixture((_req, res) => json(res, 200, { evaluations: "nope" }));
    const w = await wrong.remote("evaluations", "run-1");
    expect(w.code).toBe(1); expect(w.err).toContain("Invalid evaluations response");
  });
  it("never prints the bearer token and refuses --idempotency-key and --evaluator", async () => {
    const f = await fixture((_req, res) => json(res, 200, { protocol: EVALUATIONS, evaluations: [evaluation("eval-1", [judge("answer-quality", { reason: `Echoed ${token}.` })])] }));
    const r = await f.remote("evaluations", "run-1");
    expect(r.text + r.err).not.toContain(token);
    refused(await f.remote("evaluations", "run-1", "--idempotency-key", wordyKey), /--idempotency-key/);
    refused(await f.remote("evaluations", "run-1", "--evaluator", "a"), /--evaluator/);
    refused(await f.remote("evaluations"), /runId/);
  });
});

describe("omega runs to-dataset", () => {
  const route: Handler = (_req, res, seen) => {
    if (seen.method === "GET" && seen.path.startsWith("/studio/v1/runs/run-1/test-row")) return json(res, 200, preview);
    if (seen.method === "POST" && seen.path === "/studio/v1/datasets/triage/rows") return json(res, 201, added);
    json(res, 404, refusal("not_found", "nothing here"));
  };
  it("--dry-run reads the preview and sends no write", async () => {
    const f = await fixture(route);
    const r = await f.remote("to-dataset", "run-1", "--dataset", "triage", "--node", "answer", "--dry-run");
    expect(r.err).toBe(""); expect(r.code).toBe(0);
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]!.method).toBe("GET");
    expect(f.seen[0]!.path).toBe("/studio/v1/runs/run-1/test-row?nodeId=answer");
    expect(r.text).toContain("nothing written");
    expect(r.text).toContain('{"question":"Ping?"}');
    expect(r.text).toContain('{"text":"Pong."}');
  });
  it("a real add sends the step form, keyed, through the dataset rows route so the row keeps its source run", async () => {
    const f = await fixture(route);
    const r = await f.remote("to-dataset", "run-1", "--dataset", "triage", "--node", "answer", "--superstep", "2");
    expect(r.err).toBe(""); expect(r.code).toBe(0);
    expect(f.seen.map((s) => `${s.method} ${s.path}`)).toEqual(["GET /studio/v1/runs/run-1/test-row?nodeId=answer&superstep=2", "POST /studio/v1/datasets/triage/rows"]);
    expect(JSON.parse(f.seen[1]!.body)).toEqual({ step: { runId: "run-1", nodeId: "answer", superstep: 2 } });
    expect(typeof f.seen[1]!.headers["idempotency-key"]).toBe("string");
    expect(f.seen[0]!.headers["idempotency-key"]).toBeUndefined();
    expect(r.text).toContain("row-1"); expect(r.text).toContain("triage"); expect(r.text).toContain("3 rows");
  });
  it("without --superstep sends the step pinned to the superstep the preview resolved", async () => {
    const f = await fixture((req, res, seen) => seen.method === "GET" ? json(res, 200, { ...preview, output: null }) : json(res, 201, added));
    const r = await f.remote("to-dataset", "run-1", "--dataset", "triage", "--node", "answer");
    expect(r.code).toBe(0);
    expect(JSON.parse(f.seen[1]!.body)).toEqual({ step: { runId: "run-1", nodeId: "answer", superstep: 2 } });
  });
  it("treats an added row whose source is not the step sent as unknown: the change may have been applied", async () => {
    for (const rowSource of [null, { ...source, superstep: 3 }, { ...source, nodeId: "other" }]) {
      const f = await fixture((_req, res, seen) => seen.method === "GET" ? json(res, 200, preview) : json(res, 201, { ...added, row: { ...added.row, source: rowSource } }));
      const r = await f.remote("to-dataset", "run-1", "--dataset", "triage", "--node", "answer");
      expect(r.code).toBe(1); expect(r.text).toBe("");
      expect(r.err).toContain("may have been applied");
      expect(r.err).toMatch(/--superstep 2 .*--idempotency-key /);
    }
  });
  it("--json prints the dry-run row and the server's added answer as one line each", async () => {
    const f = await fixture(route);
    const dry = await f.remote("to-dataset", "run-1", "--dataset", "triage", "--node", "answer", "--dry-run", "--json");
    expect(JSON.parse(dry.text)).toEqual({ dryRun: true, dataset: "triage", row: { input: preview.input, output: preview.output, source } });
    const real = await f.remote("to-dataset", "run-1", "--dataset", "triage", "--node", "answer", "--json");
    expect(real.text.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(real.text)).toEqual(added);
  });
  it("reports a 404 to the step-form write as a missing run (the server makes a missing dataset), and a 404 preview the same", async () => {
    const f = await fixture((_req, res, seen) => seen.method === "GET" ? json(res, 200, preview) : json(res, 404, refusal("not_found", "Run run-1 was not found")));
    const r = await f.remote("to-dataset", "run-1", "--dataset", "triage", "--node", "answer");
    expect(r.code).toBe(1); expect(r.err).toContain("No run run-1 on the server"); expect(r.err).toContain("404");
    expect(r.err).toContain("nothing was added"); expect(r.err).not.toContain("No dataset");
    const g = await fixture((_req, res) => json(res, 404, refusal("not_found", "run run-1 was not found")));
    const m = await g.remote("to-dataset", "run-1", "--dataset", "triage", "--node", "answer");
    expect(m.code).toBe(1); expect(m.err).toContain("No run run-1 on the server."); expect(g.seen).toHaveLength(1);
  });
  it("sends the write once and, when its answer is lost, prints the key and the exact repeat command with the superstep pinned", async () => {
    const f = await fixture((req, res, seen) => seen.method === "GET" ? json(res, 200, preview) : req.socket.destroy());
    const r = await f.remote("to-dataset", "run-1", "--dataset", "triage", "--node", "answer");
    expect(r.code).toBe(1);
    expect(f.seen.filter((s) => s.method === "POST")).toHaveLength(1);
    const sent = f.seen[1]!.headers["idempotency-key"] as string;
    expect(r.err).toContain("may have been applied");
    expect(r.err).toContain("omega datasets get triage");
    expect(r.err).toContain("omega runs to-dataset run-1 --dataset triage --node answer");
    expect(r.err).toMatch(/--superstep 2 .*--idempotency-key /);
    expect(r.err).toContain(`--idempotency-key ${sent}`);
  });
  it("repeats a given --idempotency-key once", async () => {
    const f = await fixture((req, res, seen) => seen.method === "GET" ? json(res, 200, preview) : req.socket.destroy());
    const r = await f.remote("to-dataset", "run-1", "--dataset", "triage", "--node", "answer", "--idempotency-key", wordyKey);
    expect(f.seen[1]!.headers["idempotency-key"]).toBe(wordyKey);
    expect(r.err.split(`--idempotency-key ${wordyKey}`)).toHaveLength(2);
  });
  it("refuses a profile for a write but lets --dry-run read through one", async () => {
    const f = await fixture(route);
    await f.profile();
    refused(await f.invoke(["to-dataset", "run-1", "--dataset", "triage", "--node", "answer"]), /profile is never used/);
    expect(f.seen).toHaveLength(0);
    const dry = await f.invoke(["to-dataset", "run-1", "--dataset", "triage", "--node", "answer", "--dry-run"]);
    expect(dry.code).toBe(0); expect(f.seen).toHaveLength(1);
  });
  it("never prints the bearer token", async () => {
    const f = await fixture((_req, res, seen) => seen.method === "GET" ? json(res, 200, { ...preview, input: { question: `Echoed ${token}` } }) : json(res, 201, added));
    for (const extra of [[], ["--json"], ["--dry-run"], ["--dry-run", "--json"]]) {
      const r = await f.remote("to-dataset", "run-1", "--dataset", "triage", "--node", "answer", ...extra);
      expect(r.text + r.err).not.toContain(token);
    }
  });
  it("exits 2 with no request without --dataset or --node, and on a bad dataset name, superstep or option", async () => {
    const f = await fixture(route);
    refused(await f.remote("to-dataset", "run-1", "--node", "answer"), /--dataset/);
    refused(await f.remote("to-dataset", "run-1", "--dataset", "triage"), /--node/);
    refused(await f.remote("to-dataset", "run-1", "--dataset", "bad name", "--node", "answer"), /dataset/i);
    refused(await f.remote("to-dataset", "run-1", "--dataset", "triage", "--node", "answer", "--superstep", "-1"), /--superstep/);
    refused(await f.remote("to-dataset", "run-1", "--dataset", "triage", "--node", "answer", "--evaluator", "a"));
    refused(await f.remote("to-dataset", "--dataset", "triage", "--node", "answer"), /runId/);
    expect(f.seen).toHaveLength(0);
  });
});

describe("omega runs evaluate help and usage", () => {
  it("lists the three verbs in the runs usage", () => {
    const usage = RUNS_COMMAND_USAGE.join("\n");
    expect(usage).toContain("omega runs evaluate <runId> --evaluator <name[@version]>");
    expect(usage).toContain("omega runs evaluations <runId>");
    expect(usage).toContain("omega runs to-dataset <runId> --dataset <name> --node <nodeId>");
  });
  it("documents every new option in the runs option rows", () => {
    for (const option of ["--evaluator", "--dataset", "--node", "--superstep", "--dry-run"]) {
      expect(sourcesOf("runs", option), option).toHaveLength(1);
    }
    expect(sourcesOf("runs", "--idempotency-key")[0]?.authored).toContain("evaluate");
    expect(sourcesOf("runs", "--idempotency-key")[0]?.authored).toContain("to-dataset");
  });
  it("shows the three verbs in runs --help", async () => {
    let text = "";
    expect(await runsCommand(["--help"], { stdout: (chunk) => { text += chunk; } })).toBe(0);
    expect(text).toContain("omega runs evaluate");
    expect(text).toContain("to-dataset");
  });
});
