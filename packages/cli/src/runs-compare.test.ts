import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProfile, profileHome, setActiveProfile, setProfileConnection, captureProfileRequester } from "./chat/profiles.js";
import { regExpExec, regExpMatch } from "./own-fields.js";
import { RUNS_COMMAND_USAGE, runsCommand } from "./runs-command.js";

const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-compare-token-0123456789";
const SECRET = "SYNTHETICcompare0000TEST";
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/**
 * The source run as the run view reports it (studio-protocol thread.ts StudioRunView): `threadId`, `lineage`, `preset`
 * with `presetIncarnation`, `stopReason`, and for a failed run its failed step's `error` (core workflow.ts
 * AgentWorkflowStepResult.error). `kind` is the entry's: only `agent` (one changeable agent) takes a `model`; a `bridge`
 * or `multi-agent` entry answers 400 invalid_run to one, as studio threads/run-model.ts does.
 */
interface Source {
  status?: string; output?: unknown; model?: string; input?: unknown; entry?: string;
  threadId?: string | null; lineage?: Record<string, unknown>; preset?: Record<string, unknown>; presetIncarnation?: string;
  metadata?: Record<string, unknown>; stopReason?: unknown; failure?: string; kind?: "agent" | "bridge" | "multi-agent";
}
interface Plan {
  /** Outputs by model, one per start of that model, in start order (the last one repeats). */
  outputs?: Record<string, unknown[]>;
  /** A candidate's status as the join answers it. */
  joinStatus?: string;
  /** Drop the connection, with no answer, on the first start that carries each of these model names. */
  dropStart?: string[];
  /** Drop the connection, with no answer, on every join. */
  dropJoin?: boolean;
  /** A failed candidate's failed-step error, by model. */
  failures?: Record<string, string>;
  /** A candidate's stopReason, by model. */
  stopReasons?: Record<string, unknown>;
  /**
   * The models a candidate's trace tree shows it called, by requested model (default: the requested one). The run view's
   * `model.effective` always echoes the request (threads/run-model.ts:22); an inline agent that keeps its own model shows
   * only here.
   */
  ranModels?: Record<string, string[]>;
  /** Models the entry's configured models do not hold: 400 model_unknown (threads/run-model.ts assertStudioModel). */
  unknownModels?: string[];
  /** Called when a candidate's join arrives; with `holdJoin` the join is never answered. */
  onJoin?: () => void;
  holdJoin?: boolean;
}
interface Made { id: string; model: string; output: unknown; body: Record<string, unknown> }
interface Seen { method: string | undefined; url: string; headers: Record<string, string | string[] | undefined>; body: string }

const created = (id: string) => ({ id, workflowId: "wf", status: "queued", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  traceId: "", startedAt: "2026-01-01T00:00:00Z", endedAt: null, output: null, supersteps: 0, steps: [], checkpoints: [], threadId: null, entryId: "support" });
interface ViewOf {
  status?: string; output?: unknown; model: string; input: unknown; entry: string; threadId?: string | null;
  lineage?: Record<string, unknown>; preset?: Record<string, unknown>; presetIncarnation?: string; metadata?: Record<string, unknown>;
  stopReason?: unknown; failure?: string;
}
function view(id: string, over: ViewOf) {
  const status = over.status ?? "succeeded";
  const steps = status === "failed" && over.failure !== undefined
    ? [{ nodeId: "agent", kind: "agent", status: "failed", superstep: 0, startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:10Z", input: over.input ?? null, error: over.failure }]
    : [];
  return { id, workflowId: "wf", status, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:10Z",
    threadId: over.threadId ?? null, entryId: over.entry, traceId: `trace-${id}`, startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:10Z",
    output: over.output ?? null, supersteps: 1, steps,
    model: { requested: over.model, effective: over.model, source: "run" },
    ...(over.metadata === undefined ? {} : { metadata: over.metadata }),
    ...(over.stopReason === undefined ? {} : { stopReason: over.stopReason }),
    ...(over.preset === undefined ? {} : { preset: over.preset }),
    ...(over.presetIncarnation === undefined ? {} : { presetIncarnation: over.presetIncarnation }),
    ...(over.lineage === undefined ? {} : { lineage: over.lineage }),
    checkpoints: [{ id: `${id}-cp0`, phase: "after_superstep", superstep: -1, createdAt: "2026-01-01T00:00:00Z", completedNodeIds: [], scheduledNodeIds: [],
      matchedEdgeIds: [], nextNodeIds: ["entry"], state: { input: over.input, nodes: {}, steps: [] } }] };
}
const usage = { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 };
/** A trace tree with one model call node per model, as studio calls/trace-tree.ts modelNode writes it (`call.model`). */
function tree(id: string, status: string, models: readonly string[]) {
  const nodes = models.map((model, i) => ({
    kind: "model", id: `${id}-call-${i}`, parentId: null, nodeId: "agent", occurrence: 1, status: "succeeded",
    startedAt: `2026-01-01T00:00:0${i + 1}Z`, endedAt: `2026-01-01T00:00:0${i + 2}Z`, offsetMs: 1000 * (i + 1), durationMs: 1000,
    call: { callId: `${id}-call-${i}`, model, turn: i, startedAt: `2026-01-01T00:00:0${i + 1}Z` }, tokens: { ...usage }, cost: { usd: null, pricedCalls: 0, unpriced: [] }
  }));
  return { runId: id, status, live: false, contentLane: "local", throughSeq: 1, startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:10Z",
    wallMs: 10000, agentMs: 1, humanWaitMs: 0, idleMs: 0, modelCalls: nodes.length, toolCalls: 0, tokens: { ...usage, total: 100 },
    cost: { usd: 0.01, pricedCalls: 1, unpriced: [] }, nodes };
}

async function fixture(source: Source = {}, plan: Plan = {}) {
  const root = fileURLToPath(new URL("../../../.omega/runs-compare/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const seen: Seen[] = [], starts: Seen[] = [], made = new Map<string, Made>(), byKey = new Map<string, string>(), startsPerModel = new Map<string, number>(), dropped = new Set<string>();
  const src = { status: "succeeded", output: { answer: "42" } as unknown, model: "model-src", input: { question: "why" } as unknown, entry: "support", kind: "agent", ...source };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const record: Seen = { method: req.method, url: req.url ?? "", headers: { ...req.headers }, body: Buffer.concat(chunks).toString("utf8") };
      seen.push(record);
      const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (req.method === "POST" && record.url === "/studio/v1/runs") {
        starts.push(record);
        const body = JSON.parse(record.body) as Record<string, unknown>;
        const model = String(body["model"]);
        // studio threads/run-model.ts withStudioRunModel: no single changeable agent, so a `model` is refused and nothing starts.
        if (Object.hasOwn(body, "model") && src.kind !== "agent") {
          send(400, { error: { code: "invalid_run", message: "model needs a single changeable agent; use a preset with nodes", details: { field: "model" } } });
          return;
        }
        if ((plan.unknownModels ?? []).includes(model)) {
          send(400, { error: { code: "model_unknown", message: `Model ${model} is not configured`, details: { field: "model", model } } });
          return;
        }
        const key = String(req.headers["idempotency-key"] ?? "");
        const known = byKey.get(key);
        if (known === undefined) {
          const n = startsPerModel.get(model) ?? 0; startsPerModel.set(model, n + 1);
          const list = plan.outputs?.[model] ?? [src.output];
          const id = `cand-${made.size + 1}`;
          made.set(id, { id, model, output: list[Math.min(n, list.length - 1)], body });
          byKey.set(key, id);
        }
        if ((plan.dropStart ?? []).includes(model) && !dropped.has(model)) { dropped.add(model); req.socket.destroy(); return; }
        send(202, created(byKey.get(key)!)); return;
      }
      const match = regExpExec(/^\/studio\/v1\/runs\/([^/]+)(\/trace-tree|\/state|\/join)?$/, record.url);
      const id = match === null ? undefined : decodeURIComponent(match[1]!);
      const candidate = id === undefined ? undefined : made.get(id);
      if (id === "src") {
        if (match![2] === "/trace-tree") { send(200, tree(id, src.status, [src.model])); return; }
        if (match![2] === "/state") { send(200, { runId: id, threadId: src.threadId ?? null, status: src.status, values: {}, next: [], completed: [], output: src.output }); return; }
        send(200, view(id, {
          status: src.status, output: src.output, model: src.model, input: src.input, entry: src.entry,
          ...(src.threadId === undefined ? {} : { threadId: src.threadId }), ...(src.lineage === undefined ? {} : { lineage: src.lineage }),
          ...(src.preset === undefined ? {} : { preset: src.preset }), ...(src.presetIncarnation === undefined ? {} : { presetIncarnation: src.presetIncarnation }),
          ...(src.metadata === undefined ? {} : { metadata: src.metadata }), ...(src.stopReason === undefined ? {} : { stopReason: src.stopReason }),
          ...(src.failure === undefined ? {} : { failure: src.failure })
        })); return;
      }
      if (candidate !== undefined && match![2] === "/join") {
        plan.onJoin?.();
        if (plan.holdJoin === true) return;
      }
      if (candidate !== undefined && match![2] === "/join" && plan.dropJoin === true) { req.socket.destroy(); return; }
      if (candidate !== undefined) {
        const status = match![2] === "/join" || match![2] === undefined ? plan.joinStatus ?? "succeeded" : "succeeded";
        if (match![2] === "/trace-tree") { send(200, tree(id!, status, plan.ranModels?.[candidate.model] ?? [candidate.model])); return; }
        if (match![2] === "/state") { send(200, { runId: id, threadId: null, status, values: {}, next: [], completed: [], output: candidate.output }); return; }
        const failure = plan.failures?.[candidate.model], stopReason = plan.stopReasons?.[candidate.model];
        send(200, view(id!, {
          status, output: candidate.output, model: candidate.model, input: candidate.body["input"], entry: String(candidate.body["entry"]),
          ...(failure === undefined ? {} : { failure }), ...(stopReason === undefined ? {} : { stopReason })
        })); return;
      }
      send(404, { error: { code: "not_found", message: "no" } });
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const invoke = async (...args: string[]) => {
    let text = "", err = "";
    const code = await runsCommand(["compare", ...args], { stdout: (chunk) => { text += chunk; }, stderr: (chunk) => { err += chunk; } });
    return { code, text, err };
  };
  return { dir, url, tokenFile, seen, starts, made, invoke,
    connected: (...args: string[]) => invoke(...args, "--server", url, "--token-file", tokenFile) };
}

describe("runs compare", () => {
  it("one model with an equal output gives exit 0", async () => {
    const f = await fixture();
    const result = await f.connected("src", "--model", "model-b");
    expect(result.code).toBe(0);
    expect(result.text).toContain("src");
    expect(result.text).toContain("model-src");
    expect(result.text).toContain("Final output: equal");
    expect(result.text).toContain("model-b");
  });

  it("one model with a different output gives exit 1 and shows the first divergence", async () => {
    const f = await fixture({}, { outputs: { "model-b": [{ answer: "43" }] } });
    const result = await f.connected("src", "--model", "model-b");
    expect(result.code).toBe(1);
    expect(result.text).toContain("First divergence");
    expect(result.text).toContain("Final output: differ");
    expect(result.text).toContain("43");
  });

  it("two models with --repeat 2 give the table and the stability rates", async () => {
    const f = await fixture({}, { outputs: { "model-b": [{ answer: "42" }, { answer: "7" }], "model-c": [{ answer: "42" }] } });
    const result = await f.connected("src", "--model", "model-b", "--model", "model-c", "--repeat", "2");
    expect(result.code).toBe(1);
    expect(f.starts.length).toBe(4);
    expect(result.text).toContain("model-b  runs 2  equal 1/2  stable 50%");
    expect(result.text).toContain("model-c  runs 2  equal 2/2  stable 100%");
  });

  it("starts each candidate with exactly entry, input, model, preset null for a run of the entry as written, and metadata.compareOf, and no thread", async () => {
    const f = await fixture();
    await f.connected("src", "--model", "model-b");
    expect(f.starts.length).toBe(1);
    const start = f.starts[0]!;
    expect(start.method).toBe("POST"); expect(start.url).toBe("/studio/v1/runs");
    expect(start.headers.prefer).toBe("respond-async");
    expect(start.headers.authorization === `Bearer ${token}`).toBe(true);
    expect(JSON.parse(start.body)).toEqual({ entry: "support", input: { question: "why" }, model: "model-b", preset: null, metadata: { compareOf: "src" } });
    expect(f.seen.some((request) => request.url.includes("/threads/"))).toBe(false);
  });

  it("carries none of the source run's server-written metadata", async () => {
    const f = await fixture({ metadata: { a2aTask: { id: "task-1" } } });
    const result = await f.connected("src", "--model", "model-b");
    expect(result.code).toBe(0);
    expect(JSON.parse(f.starts[0]!.body)).toEqual({ entry: "support", input: { question: "why" }, model: "model-b", preset: null, metadata: { compareOf: "src" } });
  });

  const unreplayable: [string, Source, string][] = [
    ["ran with a preset", { preset: { id: "preset-1", name: "Tuned", version: 3 }, presetIncarnation: "inc-1" },
      "Run src ran with a preset, which can fix its own model; compare replays only preset-free runs."],
    ["ran on a thread", { threadId: "thread-1" }, "Run src ran on a thread; compare replays only stateless runs."],
    ["was forked from a checkpoint", { lineage: { relation: "fork", parentRunId: "parent-1", parentCheckpointId: "parent-1-cp2", parentStep: 2, rootRunId: "parent-1",
      editedNodeIds: [], inheritedNodeIds: ["entry"], reason: null, createdAt: "2026-01-01T00:00:00Z" } }, "Run src started from a checkpoint of run parent-1"],
    ["was edited at a checkpoint", { lineage: { relation: "fork", parentRunId: "parent-2", parentCheckpointId: "parent-2-cp1", parentStep: 1, rootRunId: "parent-2",
      editedNodeIds: ["agent"], inheritedNodeIds: [], reason: "fix", createdAt: "2026-01-01T00:00:00Z" } }, "Run src started from a checkpoint of run parent-2"],
    ["was replayed from a checkpoint", { lineage: { relation: "replay", parentRunId: "parent-3", parentCheckpointId: "parent-3-cp1", parentStep: 1, rootRunId: "parent-3",
      editedNodeIds: [], inheritedNodeIds: [], reason: null, createdAt: "2026-01-01T00:00:00Z" } }, "Run src started from a checkpoint of run parent-3"]
  ];
  it.each(unreplayable)("refuses, with exit 2 after one read and before any start, a source run that %s", async (_name, source, reason) => {
    const f = await fixture(source);
    const result = await f.connected("src", "--model", "model-b");
    expect(result.code).toBe(2);
    expect(result.err).toContain(reason);
    expect(f.starts.length).toBe(0);
    expect(f.seen.length).toBe(1);
  });

  it("a failed source counts a failed candidate as equal only when its failure and stop reason are the same", async () => {
    const stop = { kind: "failed", message: "failed at node agent", loops: [] };
    const f = await fixture({ status: "failed", output: null, failure: "provider refused the request: quota", stopReason: stop }, {
      joinStatus: "failed",
      failures: { "model-b": "provider refused the request: quota", "model-c": "provider refused the request: unknown parameter", "model-d": "provider refused the request: quota" },
      stopReasons: { "model-b": stop, "model-c": stop, "model-d": { kind: "step_limit", message: "hit the step limit of 10", stepLimit: 10, loops: [] } }
    });
    expect((await f.connected("src", "--model", "model-b")).code).toBe(0);
    const otherError = await f.connected("src", "--model", "model-c");
    expect(otherError.code).toBe(1);
    expect(otherError.text).toContain("Failure equals the source's: no");
    expect((await f.connected("src", "--model", "model-d")).code).toBe(1);
  });

  it("exits 3 naming the requested model and the ones that ran when the candidate's trace shows no call to the requested model", async () => {
    // An inline agent keeps its own model: the run view still echoes the request, the trace tree shows what was called.
    const f = await fixture({}, { ranModels: { "model-b": ["inline-model"] } });
    const result = await f.connected("src", "--model", "model-b");
    expect(result.code).toBe(3);
    expect(result.err).toContain("Run cand-1 did not call the requested model model-b; its trace shows calls to inline-model.");
  });

  it.each(["bridge", "multi-agent"] as const)("exits 2 when the %s entry takes no model override, and starts nothing", async (kind) => {
    const f = await fixture({ kind });
    const result = await f.connected("src", "--model", "model-b");
    expect(result.code).toBe(2);
    expect(result.err).toContain("This entry does not take a model override; compare cannot replay it on another model.");
    expect(result.err).not.toContain("next:");
    expect(f.made.size).toBe(0);
  });

  it("derives stable idempotency keys from the prefix, so a rerun reuses the same candidate runs", async () => {
    const f = await fixture();
    const args = ["src", "--model", "model-b", "--model", "model-c", "--repeat", "2", "--idempotency-key-prefix", "ci-1", "--json"];
    const first = await f.connected(...args);
    const keys = f.starts.map((start) => String(start.headers["idempotency-key"]));
    expect(new Set(keys).size).toBe(4);
    expect(keys.every((key) => key.startsWith("ci-1"))).toBe(true);
    const second = await f.connected(...args);
    expect(f.starts.slice(4).map((start) => String(start.headers["idempotency-key"]))).toEqual(keys);
    expect(f.made.size).toBe(4);
    const ids = (text: string) => (JSON.parse(text) as { candidates: { runId: string }[] }).candidates.map((c) => c.runId);
    expect(ids(second.text)).toEqual(ids(first.text));
  });

  it("without a prefix it sends fresh keys and prints the prefix once", async () => {
    const f = await fixture();
    const result = await f.connected("src", "--model", "model-b", "--model", "model-c");
    expect(regExpMatch(result.err, /idempotency-key-prefix: \S+/g)?.length).toBe(1);
    const keys = f.starts.map((start) => String(start.headers["idempotency-key"]));
    expect(new Set(keys).size).toBe(2);
    const prefix = regExpExec(/idempotency-key-prefix: (\S+)/, result.err)![1]!;
    expect(keys.every((key) => key.startsWith(prefix))).toBe(true);
  });

  it("a lost answer to a start prints a next: line that repeats the command with the same prefix", async () => {
    const f = await fixture({}, { dropStart: ["model-b"] });
    const lost = await f.connected("src", "--model", "model-b", "--idempotency-key-prefix", "ci-2");
    expect(lost.code).toBe(3);
    expect(lost.err).toMatch(/^next: omega runs compare src .*--idempotency-key-prefix ci-2/m);
    const again = await f.connected("src", "--model", "model-b", "--idempotency-key-prefix", "ci-2");
    expect(again.code).toBe(0);
    expect(f.made.size).toBe(1);
  });

  it("refuses a source run that is still running before any start", async () => {
    const f = await fixture({ status: "running" });
    const result = await f.connected("src", "--model", "model-b");
    expect(result.code).toBe(2);
    expect(result.err).toContain("omega runs compare");
    expect(result.err).toContain("still running");
    expect(f.starts.length).toBe(0);
  });

  it("gives exit 3 for a candidate that does not finish", async () => {
    const f = await fixture({}, { joinStatus: "running" });
    const result = await f.connected("src", "--model", "model-b", "--timeout", "5");
    expect(result.code).toBe(3);
    expect(result.err).toContain("did not finish");
  });

  it("reports a join that failed on the connection as a read failure, not as a timeout", async () => {
    const f = await fixture({}, { dropJoin: true });
    const result = await f.connected("src", "--model", "model-b", "--timeout", "5");
    expect(result.code).toBe(3);
    expect(result.err).toContain("cand-1");
    expect(result.err).toContain("could not be read");
    expect(result.err).not.toContain("did not finish within");
  });

  it("exits 130 when interrupted", async () => {
    const f = await fixture();
    const controller = new AbortController(); controller.abort();
    let err = "";
    const code = await runsCommand(["compare", "src", "--model", "model-b", "--server", f.url, "--token-file", f.tokenFile],
      { stdout: () => undefined, stderr: (chunk) => { err += chunk; }, signal: controller.signal });
    expect(code).toBe(130);
    expect(err).not.toContain("error:");
  });

  it("exits 130 when interrupted while it waits on a candidate's join", async () => {
    const controller = new AbortController();
    const f = await fixture({}, { holdJoin: true, onJoin: () => controller.abort() });
    let err = "";
    const code = await runsCommand(["compare", "src", "--model", "model-b", "--server", f.url, "--token-file", f.tokenFile],
      { stdout: () => undefined, stderr: (chunk) => { err += chunk; }, signal: controller.signal });
    expect(code).toBe(130);
    expect(err).not.toContain("error:");
    expect(f.starts.length).toBe(1);
    expect(f.seen.some((request) => request.url === "/studio/v1/runs/cand-1/join")).toBe(true);
  });

  it("joins again after a join slice times out, and exits 3 once --timeout has passed", async () => {
    const f = await fixture({}, { holdJoin: true });
    const result = await f.connected("src", "--model", "model-b", "--timeout", "1");
    expect(result.code).toBe(3);
    expect(result.err).toContain("did not finish within 1 s");
    expect(result.err).not.toContain("could not be read");
  });

  it("compares a source run that was run again (a replay from no checkpoint)", async () => {
    const f = await fixture({ lineage: { relation: "replay", parentRunId: "parent-4", parentCheckpointId: null, parentStep: null, rootRunId: "parent-4",
      editedNodeIds: [], inheritedNodeIds: [], reason: null, createdAt: "2026-01-01T00:00:00Z" } });
    const result = await f.connected("src", "--model", "model-b");
    expect(result.code).toBe(0);
    expect(f.starts.length).toBe(1);
  });

  it("keeps exit 3 for a model the server does not know", async () => {
    const f = await fixture({}, { unknownModels: ["model-x"] });
    const result = await f.connected("src", "--model", "model-x");
    expect(result.code).toBe(3);
    expect(result.err).toContain("HTTP 400, model_unknown");
    expect(result.err).not.toContain("does not take a model override");
  });

  it("gives exit 3 when the source run cannot be read", async () => {
    const f = await fixture();
    const result = await f.connected("missing", "--model", "model-b");
    expect(result.code).toBe(3);
    expect(result.err).toContain("No run missing");
    expect(f.starts.length).toBe(0);
  });

  it("gives exit 3, before any start, when the source run's input is not on its first checkpoint", async () => {
    const f = await fixture({ input: undefined });
    const result = await f.connected("src", "--model", "model-b");
    expect(result.code).toBe(3);
    expect(result.err).toContain("input");
    expect(f.starts.length).toBe(0);
  });

  it("refuses a profile connection for the writes, before any request", async () => {
    const f = await fixture();
    createProfile({ name: "active" }); setActiveProfile(process.env, "active");
    const file = join(profileHome(), "token"); await writeFile(file, token, { mode: 0o600 });
    setProfileConnection(process.env, "active", { studioServer: f.url, tokenFile: file }, captureProfileRequester());
    const result = await f.invoke("src", "--model", "model-b");
    expect(result.code).toBe(2);
    expect(result.err).toContain("a profile is never used");
    expect(f.seen.length).toBe(0);
  });

  it("uses the environment pair for the connection", async () => {
    const f = await fixture();
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    const result = await f.invoke("src", "--model", "model-b");
    expect(result.code).toBe(0);
  });

  it("never prints the bearer or a secret-shaped value from the source input or the outputs", async () => {
    vi.stubEnv("OPENAI_API_KEY", SECRET);
    const f = await fixture({ input: { note: SECRET }, output: { answer: `key ${SECRET} ${token}` } }, { outputs: { "model-b": [{ answer: `key ${SECRET} ${token} changed` }] } });
    for (const extra of [[], ["--json"], ["--show-io"]]) {
      const result = await f.connected("src", "--model", "model-b", ...extra);
      expect(result.text + result.err).not.toContain(token);
      expect(result.text + result.err).not.toContain(SECRET);
    }
    // The source input goes back to the same server only: it is in the start body, never in the output.
    expect(JSON.parse(f.starts[0]!.body)).toMatchObject({ input: { note: SECRET } });
  });

  it("--json prints source, candidates and table", async () => {
    const f = await fixture({}, { outputs: { "model-b": [{ answer: "43" }] } });
    const result = await f.connected("src", "--model", "model-b", "--json");
    expect(result.code).toBe(1);
    const report = JSON.parse(result.text) as Record<string, unknown>;
    expect(Object.keys(report).sort()).toEqual(["candidates", "source", "table"]);
    expect(report["source"]).toEqual({ runId: "src", model: "model-src" });
    const candidates = report["candidates"] as Record<string, unknown>[];
    expect(candidates.length).toBe(1);
    expect(Object.keys(candidates[0]!).sort()).toEqual(["delta", "firstDivergence", "model", "outputEqual", "repeat", "runId", "summary"]);
    expect(candidates[0]).toMatchObject({ model: "model-b", runId: "cand-1", repeat: 1, outputEqual: false });
    const table = report["table"] as Record<string, unknown>[];
    expect(table[0]).toMatchObject({ model: "model-b", runs: 1, equalOutputs: 0, equalRate: 0 });
  });

  it.each([
    ["no model", ["src"]],
    ["six models", ["src", ...["a", "b", "c", "d", "e", "f"].flatMap((m) => ["--model", m])]],
    ["repeat 0", ["src", "--model", "a", "--repeat", "0"]],
    ["repeat 6", ["src", "--model", "a", "--repeat", "6"]],
    ["a non-numeric repeat", ["src", "--model", "a", "--repeat", "x"]],
    ["no run id", ["--model", "a"]],
    ["an unknown option", ["src", "--model", "a", "--bogus"]],
    ["a model with whitespace", ["src", "--model", "a b"]],
  ])("a usage error (%s) exits 2 before any request", async (_name, args) => {
    const f = await fixture();
    const result = await f.connected(...args);
    expect(result.code).toBe(2);
    expect(result.err).toMatch(/^error: .*/);
    expect(result.err).toContain("omega runs compare");
    expect(f.seen.length).toBe(0);
  });

  it("is listed in the runs usage lines", () => {
    expect(RUNS_COMMAND_USAGE.some((line) => line.startsWith("omega runs compare <runId> --model <id>"))).toBe(true);
  });
});
