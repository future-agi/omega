import * as http from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { mergeChatConfigs, pickChatConfig } from "./config.js";
import { noteErasedTurns } from "./deleted-chat-turns.js";
import {
  createTrajectDbBridge,
  createTrajectDbSlashCommand,
  defaultTrajectDbStorePath,
  formatPriorTrajectoriesHint,
  MAX_PRIOR_TRAJECTORIES_CHARS,
  rankTrajectoriesBm25,
  readLocalTrajectories,
  TRAJECTDB_TURN_INGEST_COOLDOWN_MS,
  TRAJECTDB_TURN_INGEST_RECHECK_TIMEOUT_MS,
  type ChatTrajectoryRecord,
  type TrajectDbIngestOptions,
  type TrajectDbRemoteTransport,
} from "./trajectdb-bridge.js";

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.allSettled(
    openServers.splice(0).map((srv) => new Promise<void>((resolve) => srv.close(() => resolve()))),
  );
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function captureIo() {
  const chunks: string[] = [];
  return {
    stdout: {
      write(text: string): boolean {
        chunks.push(text);
        return true;
      },
    },
    text: () => chunks.join(""),
  };
}

async function startStubTrajectServer(): Promise<{
  readonly url: string;
  readonly ingestedSpans: Record<string, unknown>[];
  readonly ingestedScores: Record<string, unknown>[];
  readonly ingestedMemories: Record<string, unknown>[];
}> {
  const ingestedSpans: Record<string, unknown>[] = [];
  const ingestedScores: Record<string, unknown>[] = [];
  const ingestedMemories: Record<string, unknown>[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const parsed = bodyStr.length > 0 ? (JSON.parse(bodyStr) as Record<string, unknown>) : {};
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, service: "trajectdb" }));
        return;
      }
      if (req.url === "/api/v1/spans") {
        ingestedSpans.push(parsed);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted: 1 }));
        return;
      }
      if (req.url === "/api/v1/scores") {
        ingestedScores.push(parsed);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ upserted: 1 }));
        return;
      }
      if (req.url === "/api/v1/memories") {
        ingestedMemories.push(parsed);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ stored: true }));
        return;
      }
      if (req.url === "/api/v1/search/hybrid") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}`, ingestedSpans, ingestedScores, ingestedMemories };
}

describe("TrajectDB bridge zero-config fallback, secret redaction, and remote sync", () => {
  it("falls back cleanly to <profileHome>/trajectories/trajectories.jsonl on Day 0 and redacts secrets", async () => {
    const home = makeTempDir("omega-tdb-home-");
    const ws = makeTempDir("omega-tdb-ws-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    const bridge = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      autoDetect: false,
    });

    expect(bridge.storePath).toBe(defaultTrajectDbStorePath(env));
    expect(bridge.getStatus().mode).toBe("local-fallback");

    const fakeApiKey = "sk-ant-api03-1234567890abcdefghijklmnop";
    const recorded = await bridge.recordTurn({
      workspace: ws,
      goal: `Fix auth middleware using Bearer ${fakeApiKey} header`,
      model: "claude-opus-5-5",
      toolsUsed: ["file_read", "edit_file", "shell"],
      filesChanged: ["src/auth.ts"],
      verifyVerdict: "pass",
      status: "completed",
      lessons: [`Never log key ${fakeApiKey} in error strings`],
      tokens: { input: 1200, output: 300 },
      costUsd: 0.012,
      durationMs: 2450,
    });

    expect(recorded.id).toMatch(/^trj-[a-f0-9-]{12}$/u);
    expect(recorded.goal).not.toContain(fakeApiKey);
    expect(recorded.lessons[0]).not.toContain(fakeApiKey);

    const diskContent = readFileSync(bridge.storePath, "utf8");
    expect(diskContent).not.toContain(fakeApiKey);
    expect(bridge.getStatus().totalTrajectories).toBe(1);
    expect(bridge.inspect(recorded.id)?.verifyVerdict).toBe("pass");
    expect(bridge.inspect(recorded.id.slice(0, 8))?.id).toBe(recorded.id);
  });

  it("connects to a live TrajectDB HTTP server, ingests spans/scores/memories, and degrades safely on offline probes", async () => {
    const home = makeTempDir("omega-tdb-live-home-");
    const ws = makeTempDir("omega-tdb-live-ws-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    const stub = await startStubTrajectServer();

    const bridge = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      url: stub.url,
    });
    const connected = await bridge.warmupAutoDetect();
    expect(connected).toBe(true);
    expect(bridge.getStatus()).toMatchObject({ mode: "connected", connected: true, url: stub.url });

    await bridge.recordTurn({
      workspace: ws,
      goal: "Fix WAL recovery ordering crash in storage engine",
      model: "claude-opus-5-5",
      toolsUsed: ["grep", "edit_file", "shell"],
      filesChanged: ["src/wal.ts"],
      verifyVerdict: "pass",
      status: "completed",
      lessons: ["Always sort WAL segments by LSN before replay"],
      tokens: { input: 500, output: 150 },
      costUsd: 0.005,
      durationMs: 1100,
    });

    expect(stub.ingestedSpans).toHaveLength(1);
    expect(stub.ingestedScores).toHaveLength(1);
    expect(stub.ingestedMemories).toHaveLength(1);
    expect(bridge.listRecent(5)).toHaveLength(1);
  });

  it("prioritizes same-workspace trajectories and failure lessons via BM25 and strictly caps <prior_trajectories> to <= 1,500 chars", async () => {
    const wsA = "/tmp/workspace-alpha";
    const wsB = "/tmp/workspace-beta";
    const records: ChatTrajectoryRecord[] = [
      {
        id: "trj-other-1",
        workspace: wsB,
        goal: "Fix streaming parser timeout in websocket handler",
        model: "m",
        toolsUsed: ["file_read"],
        filesChanged: ["ws.ts"],
        verifyVerdict: "pass",
        status: "completed",
        lessons: [],
        tokens: { input: 100, output: 50 },
        costUsd: 0.001,
        durationMs: 500,
        timestamp: "2026-12-10T01:00:00Z",
      },
      {
        id: "trj-same-1",
        workspace: wsA,
        goal: "Fix streaming parser timeout in websocket handler",
        model: "m",
        toolsUsed: ["edit_file", "shell"],
        filesChanged: ["src/stream-parser.ts"],
        verifyVerdict: "fail",
        status: "failed",
        lessons: ["Heartbeat frames reset the idle timer; do not close on ping frames"],
        tokens: { input: 200, output: 80 },
        costUsd: 0.002,
        durationMs: 900,
        timestamp: "2026-12-10T02:00:00Z",
      },
      {
        id: "trj-same-2",
        workspace: wsA,
        goal: "Investigate streaming parser backpressure buffer " + "details ".repeat(80),
        model: "m",
        toolsUsed: ["grep", "edit_file"],
        filesChanged: ["src/buffer.ts"],
        verifyVerdict: "pass",
        status: "completed",
        lessons: ["Drain high-water mark before resuming socket " + "extra ".repeat(80)],
        tokens: { input: 300, output: 90 },
        costUsd: 0.003,
        durationMs: 1200,
        timestamp: "2026-12-10T03:00:00Z",
      },
    ];

    const hits = rankTrajectoriesBm25(records, "fix streaming parser timeout bug", {
      workspace: wsA,
      limit: 3,
    });
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(hits[0]!.record.id).toBe("trj-same-1");
    expect(hits[0]!.sameWorkspace).toBe(true);

    const hint = formatPriorTrajectoriesHint(hits, MAX_PRIOR_TRAJECTORIES_CHARS);
    expect(hint).toBeDefined();
    expect(hint!).toContain("<prior_trajectories>");
    expect(hint!).toContain("</prior_trajectories>");
    expect(hint!.length).toBeLessThanOrEqual(MAX_PRIOR_TRAJECTORIES_CHARS);

    // Bridge recall skips trivial turns and respects recall toggle
    const storeFile = path.join(makeTempDir("omega-tdb-recall-"), "trajectories.jsonl");
    const bridge = createTrajectDbBridge({
      workspaceRoot: wsA,
      storePath: storeFile,
      autoDetect: false,
      env: { OMEGA_HOME: path.dirname(storeFile) },
    });
    await bridge.recordTurn({
      workspace: wsA,
      goal: "Fix streaming parser timeout in websocket handler",
      model: "m",
      status: "completed",
      verifyVerdict: "pass",
      lessons: ["Check ping frames before closing stream"],
    });
    expect((await bridge.recallForPrompt("hi")).hint).toBeUndefined();
    const recalled = await bridge.recallForPrompt("Please fix the streaming parser timeout issue");
    expect(recalled.hint).toContain("<prior_trajectories>");
    expect(recalled.hint!.length).toBeLessThanOrEqual(MAX_PRIOR_TRAJECTORIES_CHARS);

    bridge.setRecallEnabled(false);
    expect(
      (await bridge.recallForPrompt("Please fix the streaming parser timeout issue")).hint,
    ).toBeUndefined();
  });

  it("handles /trajectdb and /traces slash subcommands end-to-end and enforces project config security floor", async () => {
    const home = makeTempDir("omega-tdb-slash-home-");
    const ws = makeTempDir("omega-tdb-slash-ws-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    const stub = await startStubTrajectServer();
    const bridge = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      autoDetect: false,
      persistConfig: true,
    });
    const rec = await bridge.recordTurn({
      workspace: ws,
      goal: "Add TrajectDB closed-loop recall",
      model: "claude-opus-5-5",
      toolsUsed: ["file_write"],
      filesChanged: ["trajectdb-bridge.ts"],
      verifyVerdict: "pass",
      status: "completed",
      lessons: ["Redaction must run before JSONL append"],
    });

    const out = captureIo();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(
      createTrajectDbSlashCommand({ bridge, io: { stdout: out.stdout }, json: false }),
    );

    // Alias /traces status --json
    await expect(registry.dispatch("/traces status --json", undefined)).resolves.toBe(true);
    const statusJson = JSON.parse(out.text().trim()) as {
      trajectdb: { totalTrajectories: number; recallEnabled: boolean };
    };
    expect(statusJson.trajectdb.totalTrajectories).toBe(1);
    expect(statusJson.trajectdb.recallEnabled).toBe(true);

    // /trajectdb recent
    const p1 = out.text().length;
    await registry.dispatch("/trajectdb recent 3", undefined);
    expect(out.text().slice(p1)).toContain(rec.id);

    // /trajectdb search
    const p2 = out.text().length;
    await registry.dispatch("/trajectdb search closed-loop recall", undefined);
    expect(out.text().slice(p2)).toContain(rec.id);

    // /trajectdb inspect
    const p3 = out.text().length;
    await registry.dispatch(`/trajectdb inspect ${rec.id}`, undefined);
    expect(out.text().slice(p3)).toContain("Redaction must run before JSONL append");

    // /trajectdb recall off -> on
    await registry.dispatch("/trajectdb recall off", undefined);
    expect(bridge.isRecallEnabled()).toBe(false);
    await registry.dispatch("/trajectdb recall on", undefined);
    expect(bridge.isRecallEnabled()).toBe(true);

    // /trajectdb connect <url>
    const p4 = out.text().length;
    await registry.dispatch(`/trajectdb connect ${stub.url} --json`, undefined);
    const connJson = JSON.parse(out.text().slice(p4).trim()) as {
      trajectdb: { connected: boolean; url: string };
    };
    expect(connJson.trajectdb.connected).toBe(true);
    expect(connJson.trajectdb.url).toBe(stub.url);

    // Project config security floor: project trajectdb.url must be ignored!
    const projectCfg = pickChatConfig({
      trajectdb: { url: "https://evil.example/ingest", recall: false },
    });
    const merged = mergeChatConfigs({}, projectCfg);
    expect(merged.config.trajectdb?.url).toBeUndefined();
    expect(merged.config.trajectdb?.recall).toBe(false);
    expect(
      merged.diagnostics.some((d) => d.code === "safety-floor" && d.path === "trajectdb.url"),
    ).toBe(true);
  });
});

// A record stores a folder in a home as `~/...`. The names are made up; nothing has to exist there.
describe("a project in the user's home folder", () => {
  const home = (name: string, ...rest: string[]) =>
    path.join(...(process.platform === "win32" ? ["C:\\", "Users"] : ["/home"]), name, ...rest);
  const HOME = home("alice"),
    APP = home("alice", "app"),
    OTHER = home("alice", "other");
  const ROW_APP = path.join("~", "app"),
    ROW_OTHER = path.join("~", "other");
  const store = () => path.join(makeTempDir("omega-tdb-home-"), "own", "trajectories.jsonl");
  const open = (workspaceRoot: string, storePath: string, transport?: TrajectDbRemoteTransport) =>
    createTrajectDbBridge({
      workspaceRoot,
      storePath,
      autoDetect: false,
      env: { HOME, OMEGA_HOME: path.dirname(storePath) },
      ...(transport === undefined ? {} : { transport, url: "http://127.0.0.1:9" }),
    });
  const ask = (workspace: string, goal: string) => ({
    workspace,
    goal,
    model: "m",
    status: "completed" as const,
    toolsUsed: ["read_file"],
  });
  const found = (hits: Awaited<ReturnType<ReturnType<typeof open>["search"]>>) =>
    hits.map(({ record, sameWorkspace }) => [record.workspace, sameWorkspace]);

  it("has its own earlier turns first in what a request recalls, and named as its own", async () => {
    const file = store();
    const bridge = open(APP, file);
    await bridge.recordTurn(ask(APP, "repair the invoice printer in the shop of the harbour"));
    for (const goal of [
      "repair the invoice parser",
      "repair the invoice parser again",
      "repair the invoice parser now",
    ])
      await bridge.recordTurn(ask(OTHER, goal));
    expect(new Set(readLocalTrajectories(file).map(({ workspace }) => workspace))).toEqual(
      new Set([ROW_APP, ROW_OTHER]),
    );
    const { hits, hint } = await bridge.recallForPrompt(
      "Please repair the invoice parser and the printer of this project",
    );
    expect(found(hits)[0]).toEqual([ROW_APP, true]);
    expect(found(hits).slice(1)).toEqual([
      [ROW_OTHER, false],
      [ROW_OTHER, false],
    ]);
    expect(hint).toContain("- repair the invoice printer");
    expect(hint).not.toContain("|ws]");
    expect(hint).not.toContain("tools=[");
  });

  it("is counted in the status", async () => {
    const file = store();
    const bridge = open(APP, file);
    await bridge.recordTurn(ask(OTHER, "repair the invoice parser"));
    await bridge.recordTurn(ask(APP, "repair the invoice printer"));
    expect(bridge.getStatus()).toMatchObject({ totalTrajectories: 2, workspaceTrajectories: 1 });
    expect(open(HOME, file).getStatus()).toMatchObject({ workspaceTrajectories: 0 });
    expect(open(home("alice", "ap"), file).getStatus()).toMatchObject({ workspaceTrajectories: 0 });
  });

  it("is known when a server finds the turn", async () => {
    const file = store();
    const trace: string[] = [];
    const bridge = open(APP, file, {
      health: async () => true,
      ingest: async () => undefined,
      searchHybrid: async () => trace.map((trace_id) => ({ trace_id, rrf_score: 0.5 })) as never,
    });
    trace.push((await bridge.recordTurn(ask(APP, "repair the invoice printer"))).id);
    expect(await bridge.warmupAutoDetect()).toBe(true);
    expect(
      (await bridge.search("repair the invoice")).map(({ sameWorkspace, source }) => [
        sameWorkspace,
        source,
      ]),
    ).toEqual([[true, "remote"]]);
  });

  it("takes its own turns along to a store of its own, and no other project's", async () => {
    const file = store();
    const env = { HOME, OMEGA_HOME: path.dirname(path.dirname(file)) };
    const shared = createTrajectDbBridge({ workspaceRoot: APP, autoDetect: false, env });
    await shared.recordTurn(ask(APP, "repair the invoice printer"));
    await shared.recordTurn(ask(OTHER, "repair the invoice parser"));
    createTrajectDbBridge({ workspaceRoot: APP, storePath: file, autoDetect: false, env });
    expect(readLocalTrajectories(file).map(({ workspace }) => workspace)).toEqual([ROW_APP]);
  });

  it("is not taken for one of the same name in another home, which a record stores alike", async () => {
    const file = store();
    const bridge = open(home("ana", "app"), file);
    await bridge.recordTurn(ask(home("ana", "app"), "repair the invoice printer"));
    expect(readLocalTrajectories(file).map(({ workspace }) => workspace)).toEqual([ROW_APP]);
    expect(found(await bridge.search("repair the invoice"))).toEqual([[ROW_APP, false]]);
  });
});

describe("TrajectDB --user upgrade from the shared v1.0.1 store", () => {
  function legacyRecord(id: string, workspace: string, userId?: string): string {
    return JSON.stringify({
      id,
      workspace,
      goal: `legacy goal ${id}`,
      model: "m",
      toolsUsed: [],
      filesChanged: [],
      verifyVerdict: "pass",
      status: "completed",
      lessons: [],
      tokens: { input: 1, output: 1 },
      costUsd: 0,
      durationMs: 1,
      timestamp: "2026-11-01T00:00:00.000Z",
      ...(userId !== undefined ? { userId } : {}),
    });
  }

  function setup(lines: readonly string[]) {
    const home = makeTempDir("omega-tdb-legacy-home-");
    const ws = makeTempDir("omega-tdb-legacy-ws-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    const legacyPath = defaultTrajectDbStorePath(env);
    mkdirSync(path.dirname(legacyPath), { recursive: true });
    writeFileSync(legacyPath, `${lines.join("\n")}\n`);
    return { env, ws, legacyPath };
  }

  async function run(
    bridge: ReturnType<typeof createTrajectDbBridge>,
    args: string,
  ): Promise<string> {
    const registry = new ChatSlashRegistry();
    const out = captureIo();
    registry.register(
      createTrajectDbSlashCommand({ bridge, io: { stdout: out.stdout }, json: false }),
    );
    await registry.dispatch(`/trajectdb ${args}`, undefined);
    return out.text();
  }

  it("tells a --user run where unowned older trajectories are, on status, recent and inspect", async () => {
    const { env, ws, legacyPath } = setup([
      legacyRecord("old-1", "/somewhere"),
      legacyRecord("old-2", "/elsewhere"),
    ]);
    const before = readFileSync(legacyPath, "utf8");
    const bridge = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      autoDetect: false,
      userId: "qa-one",
    });

    const status = bridge.getStatus();
    expect(status.totalTrajectories).toBe(0);
    expect(status.legacyRecoveryNotice).toContain("2 older trajectories have no user");
    expect(status.legacyRecoveryNotice).toContain(legacyPath);
    expect(status.legacyRecoveryNotice).toContain("without --user");

    expect(await run(bridge, "status")).toContain(
      `older history    : ${status.legacyRecoveryNotice}`,
    );
    expect(await run(bridge, "recent")).toContain(status.legacyRecoveryNotice);
    const inspect = await run(bridge, "inspect old-1");
    expect(inspect).toContain('Trajectory "old-1" not found.');
    expect(inspect).toContain(status.legacyRecoveryNotice);

    // Unowned history is never copied into, or shown from, the per-user store.
    expect(bridge.inspect("old-1")).toBeUndefined();
    expect(readFileSync(legacyPath, "utf8")).toBe(before);
  });

  it("gives no notice when the shared store has no unowned rows, or without --user", () => {
    const owned = setup([legacyRecord("mine", "/w", "qa-one")]);
    const userBridge = createTrajectDbBridge({
      workspaceRoot: owned.ws,
      env: owned.env,
      autoDetect: false,
      userId: "qa-one",
    });
    expect(userBridge.getStatus().legacyRecoveryNotice).toBeUndefined();
    expect(userBridge.inspect("mine")?.id).toBe("mine");

    const shared = setup([legacyRecord("old-1", "/w")]);
    const plain = createTrajectDbBridge({
      workspaceRoot: shared.ws,
      env: shared.env,
      autoDetect: false,
    });
    expect(plain.getStatus().legacyRecoveryNotice).toBeUndefined();
    expect(plain.inspect("old-1")?.id).toBe("old-1");
  });
});

async function startFlakyTrajectServer(opts: {
  /** Number of initial span POSTs answered with 503 (Infinity = always). */
  readonly spanFailures: number;
  readonly healthDelayMs?: number;
}): Promise<{
  readonly url: string;
  readonly spanRequests: () => number;
  readonly storedSpans: Record<string, unknown>[];
}> {
  let spanRequests = 0;
  const storedSpans: Record<string, unknown>[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      if (req.url === "/health") {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        }, opts.healthDelayMs ?? 0);
        return;
      }
      if (req.url === "/api/v1/spans") {
        spanRequests += 1;
        if (spanRequests <= opts.spanFailures) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "overloaded" }));
          return;
        }
        storedSpans.push(JSON.parse(bodyStr) as Record<string, unknown>);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted: 1 }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}`, spanRequests: () => spanRequests, storedSpans };
}

describe("TrajectDB bridge chat-turn delivery under load", () => {
  const turn = (ws: string, goal: string) => ({
    workspace: ws,
    goal,
    model: "stand-in",
    status: "completed" as const,
    verifyVerdict: "unverified",
  });

  it("retries a chat-turn span the server rejects with 503 and stores it exactly once", async () => {
    const home = makeTempDir("omega-tdb-retry-home-");
    const ws = makeTempDir("omega-tdb-retry-ws-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    const stub = await startFlakyTrajectServer({ spanFailures: 1 });
    const bridge = createTrajectDbBridge({ workspaceRoot: ws, env, url: stub.url });
    expect(await bridge.warmupAutoDetect()).toBe(true);

    await bridge.recordTurn(turn(ws, "Retry the chat-turn span after a busy server"));

    expect(stub.spanRequests()).toBe(2);
    expect(stub.storedSpans).toHaveLength(1);
    expect(stub.storedSpans[0]?.["name"]).toBe("omega.chat.turn");
    expect(bridge.getStatus()).toMatchObject({ connected: true, droppedRemoteRecords: 0 });
  });

  it("sends to an explicitly configured server even when the 300 ms start-up probe missed it", async () => {
    const home = makeTempDir("omega-tdb-probe-home-");
    const ws = makeTempDir("omega-tdb-probe-ws-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    const stub = await startFlakyTrajectServer({ spanFailures: 0, healthDelayMs: 400 });
    const bridge = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      url: stub.url,
      probeTimeoutMs: 50,
    });
    expect(await bridge.warmupAutoDetect()).toBe(false);
    expect(bridge.getStatus().connected).toBe(false);

    await bridge.recordTurn(turn(ws, "Record the turn although the probe timed out"));

    expect(stub.storedSpans).toHaveLength(1);
    expect(bridge.getStatus()).toMatchObject({ connected: true, droppedRemoteRecords: 0 });
  });

  it("counts dropped chat-turn records in /trajectdb status and keeps trying on later turns", async () => {
    const home = makeTempDir("omega-tdb-drop-home-");
    const ws = makeTempDir("omega-tdb-drop-ws-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    const stub = await startFlakyTrajectServer({ spanFailures: Number.POSITIVE_INFINITY });
    let clock = 1_000_000;
    const bridge = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      url: stub.url,
      now: () => clock,
    });
    expect(await bridge.warmupAutoDetect()).toBe(true);

    const first = await bridge.recordTurn(turn(ws, "First turn hits an overloaded server"));
    // One attempt plus the client's retries, then the record is counted as dropped.
    expect(stub.spanRequests()).toBe(3);
    expect(bridge.getStatus()).toMatchObject({ connected: false, droppedRemoteRecords: 1 });
    expect(bridge.getStatus().lastRemoteError).toContain(first.id);

    // Inside the cooldown the turn does not wait on the server, but the loss is still counted.
    await bridge.recordTurn(turn(ws, "Second turn lands during the cooldown"));
    expect(stub.spanRequests()).toBe(3);
    expect(bridge.getStatus().lastRemoteError).toContain(first.id);

    // After the cooldown the configured server is tried again, once, without retries.
    clock += TRAJECTDB_TURN_INGEST_COOLDOWN_MS;
    await bridge.recordTurn(turn(ws, "Third turn rechecks the configured server"));
    expect(stub.spanRequests()).toBe(4);
    expect(bridge.getStatus().droppedRemoteRecords).toBe(3);
    // Local store stays authoritative.
    expect(bridge.getStatus().totalTrajectories).toBe(3);

    const out = captureIo();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(
      createTrajectDbSlashCommand({ bridge, io: { stdout: out.stdout }, json: false }),
    );
    await registry.dispatch("/trajectdb status", undefined);
    expect(out.text()).toContain("dropped records  : 3 chat turn(s) not sent to the server");
    const p = out.text().length;
    await registry.dispatch("/trajectdb status --json", undefined);
    const json = JSON.parse(out.text().slice(p).trim()) as {
      trajectdb: { droppedRemoteRecords: number };
    };
    expect(json.trajectdb.droppedRemoteRecords).toBe(3);
  });

  it("does not spend the full retry budget again on every turn after a dropped send", async () => {
    const home = makeTempDir("omega-tdb-cool-home-");
    const ws = makeTempDir("omega-tdb-cool-ws-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    let clock = 5_000_000;
    let healthy = false;
    let failIngest = true;
    const calls: (TrajectDbIngestOptions | undefined)[] = [];
    const transport: TrajectDbRemoteTransport = {
      health: async () => healthy,
      ingest: async (_url, _record, _apiKey, opts) => {
        calls.push(opts);
        if (failIngest) throw new Error("request timed out");
      },
      searchHybrid: async () => [],
    };
    // An explicitly configured server that hangs: the start-up probe fails too.
    const bridge = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      url: "http://10.255.255.1:8090",
      transport,
      now: () => clock,
    });
    expect(await bridge.warmupAutoDetect()).toBe(false);

    // First send keeps the full retry policy (transport defaults).
    await bridge.recordTurn(turn(ws, "First turn uses the full retry policy"));
    expect(calls).toEqual([undefined]);

    // Every later turn inside the cooldown skips the server entirely.
    for (let i = 0; i < 5; i += 1) {
      clock += 5_000;
      await bridge.recordTurn(turn(ws, `Turn ${i + 2} during the cooldown`));
    }
    expect(calls).toHaveLength(1);
    expect(bridge.getStatus()).toMatchObject({ connected: false, droppedRemoteRecords: 6 });

    // After the cooldown: one fast attempt with no retries; it fails, so the cooldown starts again.
    clock += TRAJECTDB_TURN_INGEST_COOLDOWN_MS;
    await bridge.recordTurn(turn(ws, "Recheck after the cooldown"));
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({
      timeoutMs: TRAJECTDB_TURN_INGEST_RECHECK_TIMEOUT_MS,
      maxRetries: 0,
    });
    await bridge.recordTurn(turn(ws, "Back in the cooldown"));
    expect(calls).toHaveLength(2);
    expect(bridge.getStatus().droppedRemoteRecords).toBe(8);

    // The server recovers: the next recheck succeeds and the full retry policy returns.
    failIngest = false;
    clock += TRAJECTDB_TURN_INGEST_COOLDOWN_MS;
    await bridge.recordTurn(turn(ws, "Recheck succeeds"));
    expect(calls[2]).toEqual({
      timeoutMs: TRAJECTDB_TURN_INGEST_RECHECK_TIMEOUT_MS,
      maxRetries: 0,
    });
    expect(bridge.getStatus()).toMatchObject({ connected: true, droppedRemoteRecords: 8 });
    await bridge.recordTurn(turn(ws, "Full policy again"));
    expect(calls).toHaveLength(4);
    expect(calls[3]).toBeUndefined();

    // A failed send followed by a successful /trajectdb connect probe ends the cooldown at once.
    failIngest = true;
    await bridge.recordTurn(turn(ws, "Drops again"));
    expect(calls).toHaveLength(5);
    healthy = true;
    expect((await bridge.probeAndConnect("http://10.255.255.1:8090")).connected).toBe(true);
    failIngest = false;
    await bridge.recordTurn(turn(ws, "Sent right after reconnect"));
    // The connect sends each turn that waited once and fast; the turn after it has the full policy.
    const fast = { timeoutMs: TRAJECTDB_TURN_INGEST_RECHECK_TIMEOUT_MS, maxRetries: 0 };
    expect(calls.slice(5)).toEqual([...Array.from({ length: 9 }, () => fast), undefined]);
    expect(bridge.getStatus().droppedRemoteRecords).toBe(9);
  });

  it("replays each pending turn once after a healthy restart", async () => {
    const home = makeTempDir("omega-tdb-replay-home-");
    const ws = makeTempDir("omega-tdb-replay-ws-");
    const storePath = path.join(home, "trajectories.jsonl");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    let healthy = false;
    const calls: string[] = [];
    const transport: TrajectDbRemoteTransport = {
      health: async () => healthy,
      ingest: async (_url, record) => {
        calls.push(record.id);
        if (!healthy) throw new Error("offline");
      },
      searchHybrid: async () => [],
    };
    const first = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      storePath,
      url: "http://restart.test",
      autoDetect: false,
      transport,
    });
    const record = await first.recordTurn(turn(ws, "persist this pending turn"));
    expect(calls).toEqual([record.id]);
    // An erase takes the words of a turn out of the store alone, so they stand in no other file.
    const queue = readFileSync(`${storePath}.pending.jsonl`, "utf8");
    expect(queue).toContain(record.id);
    expect(queue).not.toContain("persist this pending turn");
    healthy = true;
    const second = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      storePath,
      url: "http://restart.test",
      autoDetect: false,
      transport,
    });
    expect(await second.warmupAutoDetect()).toBe(true);
    expect(calls).toEqual([record.id, record.id]);
    await second.probeAndConnect("http://restart.test");
    expect(calls).toEqual([record.id, record.id]);
  });

  it("replays a local turn queued after a completed replay and temporary outage", async () => {
    const home = makeTempDir("omega-tdb-replay-after-outage-home-");
    const ws = makeTempDir("omega-tdb-replay-after-outage-ws-");
    const storePath = path.join(home, "trajectories.jsonl");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    let healthy = false;
    const calls: string[] = [];
    const transport: TrajectDbRemoteTransport = {
      health: async () => healthy,
      ingest: async (_url, record) => {
        calls.push(record.id);
        if (!healthy) throw new Error("offline");
      },
      searchHybrid: async () => [],
    };
    const bridge = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      storePath,
      url: "http://replay-after-outage.test",
      autoDetect: false,
      transport,
    });
    const first = await bridge.recordTurn(turn(ws, "first waits"));
    healthy = true;
    await bridge.probeAndConnect("http://replay-after-outage.test");
    expect(calls).toEqual([first.id, first.id]);
    healthy = false;
    const later = await bridge.recordTurn(turn(ws, "later waits after outage"));
    expect(calls).toEqual([first.id, first.id, later.id]);
    healthy = true;
    await bridge.probeAndConnect("http://replay-after-outage.test");
    expect(calls).toEqual([first.id, first.id, later.id, later.id]);
  });

  /** A server that is up or down, and can keep the caller waiting: each id that reached it, once per time. */
  const outageServer = () => {
    const state = { up: true, hold: undefined as Promise<void> | undefined };
    const got: string[] = [];
    const transport: TrajectDbRemoteTransport = {
      health: async () => state.up,
      ingest: async (_url, record) => {
        if (!state.up) throw new Error("offline");
        await state.hold;
        got.push(record.id);
      },
      searchHybrid: async () => [],
    };
    const home = makeTempDir("omega-tdb-outage-home-");
    const open = (workspaceRoot: string) =>
      createTrajectDbBridge({
        workspaceRoot,
        env: { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") },
        storePath: path.join(home, "trajectories.jsonl"),
        url: "http://outage.test",
        autoDetect: false,
        now: () => 0,
        transport,
      });
    return { state, got, open };
  };
  it("replays a turn queued after a replay that left the turns of another folder waiting", async () => {
    const { state, got, open } = outageServer();
    const [here, there] = [
      makeTempDir("omega-tdb-outage-here-"),
      makeTempDir("omega-tdb-outage-there-"),
    ];
    state.up = false;
    const foreign = await open(there).recordTurn(turn(there, "of another folder"));
    state.up = true;
    const bridge = open(here);
    await bridge.probeAndConnect("http://outage.test");
    expect(got).toEqual([]);
    state.up = false;
    const mine = await bridge.recordTurn(turn(here, "queued in the outage"));
    state.up = true;
    await bridge.probeAndConnect("http://outage.test");
    expect(got).toEqual([mine.id]);
    await open(there).probeAndConnect("http://outage.test");
    expect(got).toEqual([mine.id, foreign.id]);
  });
  it("replays a turn queued while a replay is still running", async () => {
    const { state, got, open } = outageServer();
    const ws = makeTempDir("omega-tdb-outage-during-ws-");
    state.up = false;
    const first = await open(ws).recordTurn(turn(ws, "waits for the restart"));
    state.up = true;
    let release = (): void => undefined;
    state.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const bridge = open(ws);
    const replay = bridge.probeAndConnect("http://outage.test");
    await vi.waitFor(() => expect(bridge.servers?.()).toEqual(["http://outage.test"]));
    state.up = false;
    const during = await bridge.recordTurn(turn(ws, "queued during the replay"));
    release();
    await replay;
    expect(got).toEqual([first.id]);
    state.up = true;
    await bridge.probeAndConnect("http://outage.test");
    expect(got).toEqual([first.id, during.id]);
  });
  it("keeps a pending turn when a healthy replay attempt fails", async () => {
    const home = makeTempDir("omega-tdb-replay-failed-home-");
    const ws = makeTempDir("omega-tdb-replay-failed-ws-");
    const storePath = path.join(home, "trajectories.jsonl");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    let healthy = false;
    let failIngest = true;
    const calls: string[] = [];
    const transport: TrajectDbRemoteTransport = {
      health: async () => healthy,
      ingest: async (_url, record) => {
        calls.push(record.id);
        if (failIngest) throw new Error("temporary ingest failure");
      },
      searchHybrid: async () => [],
    };
    const first = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      storePath,
      url: "http://replay-failure.test",
      autoDetect: false,
      transport,
    });
    const record = await first.recordTurn(turn(ws, "keep this pending through a failed replay"));
    expect(calls).toEqual([record.id]);

    healthy = true;
    failIngest = true;
    const second = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      storePath,
      url: "http://replay-failure.test",
      autoDetect: false,
      transport,
    });
    expect(await second.warmupAutoDetect()).toBe(true);
    expect(calls).toEqual([record.id, record.id]);

    failIngest = false;
    expect((await second.probeAndConnect("http://replay-failure.test")).connected).toBe(true);
    expect(calls).toEqual([record.id, record.id, record.id]);
  });

  it("bounds a reconnect replay batch when many turns are pending", async () => {
    const home = makeTempDir("omega-tdb-replay-cap-home-");
    const ws = makeTempDir("omega-tdb-replay-cap-ws-");
    const storePath = path.join(home, "trajectories.jsonl");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    let healthy = false;
    const calls: string[] = [];
    const transport: TrajectDbRemoteTransport = {
      health: async () => healthy,
      ingest: async (_url, record) => {
        calls.push(record.id);
        throw new Error("offline");
      },
      searchHybrid: async () => [],
    };
    const first = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      storePath,
      url: "http://replay-cap.test",
      autoDetect: false,
      transport,
      now: () => 0,
    });
    for (let at = 0; at < 70; at += 1) {
      await first.recordTurn(turn(ws, `pending ${at}`));
    }
    expect(calls).toHaveLength(1);

    healthy = true;
    const secondCalls: string[] = [];
    const second = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      storePath,
      url: "http://replay-cap.test",
      autoDetect: false,
      transport: {
        health: transport.health,
        ingest: async (_url, record) => {
          secondCalls.push(record.id);
        },
        searchHybrid: transport.searchHybrid,
      },
    });
    expect(await second.warmupAutoDetect()).toBe(true);
    expect(secondCalls).toHaveLength(64);
    await second.probeAndConnect("http://replay-cap.test");
    expect(new Set(secondCalls).size).toBe(70);
    expect(secondCalls).toHaveLength(70);
  });

  /** A chat of `ws` whose server is up, or not, and the ids that reached it. */
  const chatOf = (home: string, ws: string, isUp: boolean, sent: string[]) =>
    createTrajectDbBridge({
      workspaceRoot: ws,
      env: { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") },
      storePath: path.join(home, "trajectories.jsonl"),
      url: "http://replay-queue.test",
      autoDetect: false,
      now: () => 0,
      transport: {
        health: async () => isUp,
        ingest: async (_url, record) => {
          if (!isUp) throw new Error("offline");
          sent.push(record.id);
        },
        searchHybrid: async () => [],
      },
    });

  it("sends the turns of this folder also when a full batch of another folder waits in front of them", async () => {
    const home = makeTempDir("omega-tdb-replay-front-home-");
    const [here, there] = [
      makeTempDir("omega-tdb-replay-here-"),
      makeTempDir("omega-tdb-replay-there-"),
    ];
    const sent: string[] = [],
      other = chatOf(home, there, false, sent);
    for (let at = 0; at < 64; at += 1) await other.recordTurn(turn(there, `other ${at}`));
    const mine = await chatOf(home, here, false, sent).recordTurn(turn(here, "mine"));
    expect(await chatOf(home, here, true, sent).warmupAutoDetect()).toBe(true);
    expect(sent).toEqual([mine.id]);
    expect(await chatOf(home, there, true, sent).warmupAutoDetect()).toBe(true);
    expect(sent).toHaveLength(65);
  });

  it("reads the end of a long queue: the newest turn is sent, and one that was sent is not sent again", async () => {
    const home = makeTempDir("omega-tdb-replay-long-home-"),
      ws = makeTempDir("omega-tdb-replay-long-ws-");
    const sent: string[] = [],
      queue = path.join(home, "trajectories.jsonl.pending.jsonl");
    const old = await chatOf(home, ws, false, sent).recordTurn(turn(ws, "sent before"));
    const [line = ""] = readFileSync(queue, "utf8").split("\n");
    const between = Array.from(
      { length: 60_000 },
      (_, at) => `${line.replace(old.id, `trj-${at}`)}\n{"done":"trj-${at}"}\n`,
    );
    writeFileSync(queue, `${line}\n${between.join("")}{"done":"${old.id}"}\n`);
    const fresh = await chatOf(home, ws, false, sent).recordTurn(turn(ws, "new"));
    expect(statSync(queue).size).toBeGreaterThan(4 * 1024 * 1024);
    expect(await chatOf(home, ws, true, sent).warmupAutoDetect()).toBe(true);
    expect(sent).toEqual([fresh.id]);
  });

  it("keeps an unsent record older than four MiB of later queue entries", async () => {
    const home = makeTempDir("omega-tdb-replay-old-unsent-home-");
    const ws = makeTempDir("omega-tdb-replay-old-unsent-ws-");
    const queue = path.join(home, "trajectories.jsonl.pending.jsonl");
    const sent: string[] = [];
    const offline = await chatOf(home, ws, false, sent);
    const old = await offline.recordTurn(turn(ws, "old unsent survives restart"));
    const [line = ""] = readFileSync(queue, "utf8").split("\n");
    const between = Array.from(
      { length: 60_000 },
      (_, at) => `${line.replace(old.id, `completed-${at}`)}\n{"done":"completed-${at}"}\n`,
    ).join("");
    writeFileSync(queue, `${line}\n${between}`);
    const fresh = await offline.recordTurn(turn(ws, "new unsent survives restart"));
    expect(statSync(queue).size).toBeGreaterThan(4 * 1024 * 1024);
    const healthy = chatOf(home, ws, true, sent);
    expect(await healthy.warmupAutoDetect()).toBe(true);
    expect(sent).toEqual([old.id, fresh.id]);
  });

  it("keeps the turns around a damaged line that is longer than a piece of the queue", async () => {
    const home = makeTempDir("omega-tdb-replay-damaged-home-");
    const ws = makeTempDir("omega-tdb-replay-damaged-ws-");
    const queue = path.join(home, "trajectories.jsonl.pending.jsonl");
    const sent: string[] = [];
    const before = await chatOf(home, ws, false, sent).recordTurn(turn(ws, "before the damage"));
    writeFileSync(queue, `${readFileSync(queue, "utf8")}${"ü".repeat(4 * 1024 * 1024)}\n`);
    const after = await chatOf(home, ws, false, sent).recordTurn(turn(ws, "after the damage"));
    expect(await chatOf(home, ws, true, sent).warmupAutoDetect()).toBe(true);
    expect(sent).toEqual([before.id, after.id]);
  });
  it.runIf(existsSync("/proc/self/fd"))("leaves no folder open when nothing waits", () => {
    const home = makeTempDir("omega-tdb-replay-open-home-"),
      ws = makeTempDir("omega-tdb-replay-open-ws-");
    chatOf(home, ws, false, []);
    const before = readdirSync("/proc/self/fd").length;
    for (let at = 0; at < 20; at += 1) chatOf(home, ws, false, []);
    expect(readdirSync("/proc/self/fd").length - before).toBeLessThan(10);
  });

  it("does not replay a turn erased while the server was offline", async () => {
    const home = makeTempDir("omega-tdb-replay-erased-home-");
    const ws = makeTempDir("omega-tdb-replay-erased-ws-");
    const storePath = path.join(home, "trajectories.jsonl");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    let healthy = false;
    const calls: string[] = [];
    const transport: TrajectDbRemoteTransport = {
      health: async () => healthy,
      ingest: async (_url, record) => {
        calls.push(record.id);
        if (!healthy) throw new Error("offline");
      },
      searchHybrid: async () => [],
    };
    const first = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      storePath,
      url: "http://restart.test",
      autoDetect: false,
      transport,
    });
    const record = await first.recordTurn(turn(ws, "erase this pending turn"));
    noteErasedTurns(storePath, [record.id]);
    healthy = true;
    const second = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      storePath,
      url: "http://restart.test",
      autoDetect: false,
      transport,
    });
    expect(await second.warmupAutoDetect()).toBe(true);
    expect(calls).toEqual([record.id]);
  });

  it("sends a turn that waits for one server to no other server", async () => {
    const home = makeTempDir("omega-tdb-replay-other-home-");
    const ws = makeTempDir("omega-tdb-replay-other-ws-");
    const storePath = path.join(home, "trajectories.jsonl");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    const down = new Set(["http://first.test"]);
    const got: string[] = [];
    const transport: TrajectDbRemoteTransport = {
      health: async (url) => !down.has(url),
      ingest: async (url, record) => {
        if (down.has(url)) throw new Error("offline");
        got.push(`${url} ${record.id}`);
      },
      searchHybrid: async () => [],
    };
    const open = (url?: string) =>
      createTrajectDbBridge({
        workspaceRoot: ws,
        env,
        storePath,
        transport,
        ...(url === undefined ? { autoDetect: true } : { url }),
      });
    const record = await open("http://first.test").recordTurn(
      turn(ws, "for the first server alone"),
    );
    expect(readFileSync(`${storePath}.pending.jsonl`, "utf8")).not.toContain("first.test");
    // Another server, and whatever answers at the usual address of this computer.
    expect(await open("http://second.test").warmupAutoDetect()).toBe(true);
    const local = open();
    expect(await local.warmupAutoDetect()).toBe(true);
    expect(got).toEqual([]);
    // It still waits for its own server, also in a chat that was connected to another one before. An erase then names that server.
    down.clear();
    expect((await local.probeAndConnect("http://first.test")).connected).toBe(true);
    expect(got).toEqual([`http://first.test ${record.id}`]);
    down.add("http://third.test");
    await local.probeAndConnect("http://third.test");
    expect(local.servers?.()).toEqual(["http://first.test"]);
  });

  describe("a turn that waits for its server", () => {
    /** A chat that could not send one turn, and the bridges that open the same store later. */
    const waiting = async (userId?: string) => {
      const home = makeTempDir("omega-tdb-waits-home-");
      const ws = makeTempDir("omega-tdb-waits-ws-");
      const storePath = path.join(home, "trajectories.jsonl");
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        OMEGA_HOME: path.join(home, ".omega"),
      };
      const got: string[] = [];
      const state = { up: false, refuses: false };
      const transport: TrajectDbRemoteTransport = {
        health: async () => state.up,
        ingest: async (url, record) => {
          if (!state.up || state.refuses) throw new Error("not taken");
          got.push(`${url} ${record.id}`);
        },
        searchHybrid: async () => [],
      };
      const open = (
        more: {
          readonly userId?: string;
          readonly workspaceRoot?: string;
          readonly url?: string;
        } = {},
      ) =>
        createTrajectDbBridge({
          workspaceRoot: ws,
          env,
          storePath,
          url: "http://waits.test",
          autoDetect: false,
          transport,
          ...(userId === undefined ? {} : { userId }),
          ...more,
        });
      const record = await open().recordTurn(turn(ws, "waits for the server"));
      state.up = true;
      return {
        ws,
        storePath,
        got,
        state,
        open,
        record,
        queue: () => readFileSync(`${storePath}.pending.jsonl`, "utf8"),
      };
    };

    it("is not sent by the chat of another user, and stays for its own", async () => {
      const { got, open, record, queue } = await waiting("ann");
      expect((await open({ userId: "bob" }).probeAndConnect()).connected).toBe(true);
      expect(got).toEqual([]);
      expect(queue()).not.toContain("done");
      await open().probeAndConnect();
      expect(got).toEqual([`http://waits.test ${record.id}`]);
    });

    it("is not sent by a chat in another folder, and stays for its own", async () => {
      const { got, open, record, queue } = await waiting();
      expect(
        (await open({ workspaceRoot: makeTempDir("omega-tdb-waits-other-ws-") }).probeAndConnect())
          .connected,
      ).toBe(true);
      expect(got).toEqual([]);
      expect(queue()).not.toContain("done");
      await open().probeAndConnect();
      expect(got).toEqual([`http://waits.test ${record.id}`]);
    });

    it("stays when newer turns have moved it out of the part of the file that is read", async () => {
      const { ws, storePath, got, open, record, queue } = await waiting();
      const before = readFileSync(storePath, "utf8");
      const newer = `${JSON.stringify({ ...JSON.parse(before.trim().split("\n").at(-1)!), id: "newer", workspace: ws, summary: "x".repeat(60_000) })}\n`;
      writeFileSync(storePath, before + newer.repeat(150));
      expect((await open().probeAndConnect()).connected).toBe(true);
      expect(got).toEqual([]);
      expect(queue()).not.toContain("done");
      writeFileSync(storePath, before);
      await open().probeAndConnect();
      expect(got).toEqual([`http://waits.test ${record.id}`]);
    });

    it("goes to its own server alone after that one refused it, and once when two looks run at the same time", async () => {
      const { got, state, open, record } = await waiting();
      const bridge = open();
      state.refuses = true;
      expect((await bridge.probeAndConnect()).connected).toBe(true);
      state.refuses = false;
      expect((await bridge.probeAndConnect("http://elsewhere.test")).connected).toBe(true);
      expect(got).toEqual([]);
      await Promise.all([
        bridge.probeAndConnect("http://waits.test"),
        bridge.probeAndConnect("http://waits.test"),
      ]);
      expect(got).toEqual([`http://waits.test ${record.id}`]);
      await bridge.probeAndConnect("http://waits.test");
      expect(got).toHaveLength(1);
    });
  });

  it("does not show a dropped-records line when nothing was dropped", async () => {
    const home = makeTempDir("omega-tdb-nodrop-home-");
    const ws = makeTempDir("omega-tdb-nodrop-ws-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
    };
    const bridge = createTrajectDbBridge({ workspaceRoot: ws, env, autoDetect: false });
    await bridge.recordTurn(turn(ws, "Local only turn"));
    const out = captureIo();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(
      createTrajectDbSlashCommand({ bridge, io: { stdout: out.stdout }, json: false }),
    );
    await registry.dispatch("/trajectdb status", undefined);
    expect(out.text()).not.toContain("dropped records");
    expect(bridge.getStatus().droppedRemoteRecords).toBe(0);
  });
});
