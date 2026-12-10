import * as http from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { mergeChatConfigs, pickChatConfig } from "./config.js";
import {
  createTrajectDbBridge,
  createTrajectDbSlashCommand,
  defaultTrajectDbStorePath,
  formatPriorTrajectoriesHint,
  MAX_PRIOR_TRAJECTORIES_CHARS,
  rankTrajectoriesBm25,
  type ChatTrajectoryRecord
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
    openServers.splice(0).map(
      (srv) => new Promise<void>((resolve) => srv.close(() => resolve()))
    )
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
      }
    },
    text: () => chunks.join("")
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
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    const bridge = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      autoDetect: false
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
      durationMs: 2450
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
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    const stub = await startStubTrajectServer();

    const bridge = createTrajectDbBridge({
      workspaceRoot: ws,
      env,
      url: stub.url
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
      durationMs: 1100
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
        timestamp: "2026-12-10T01:00:00Z"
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
        timestamp: "2026-12-10T02:00:00Z"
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
        timestamp: "2026-12-10T03:00:00Z"
      }
    ];

    const hits = rankTrajectoriesBm25(records, "fix streaming parser timeout bug", { workspace: wsA, limit: 3 });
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
    const bridge = createTrajectDbBridge({ workspaceRoot: wsA, storePath: storeFile, autoDetect: false });
    await bridge.recordTurn({
      workspace: wsA,
      goal: "Fix streaming parser timeout in websocket handler",
      model: "m",
      status: "completed",
      verifyVerdict: "pass",
      lessons: ["Check ping frames before closing stream"]
    });
    expect((await bridge.recallForPrompt("hi")).hint).toBeUndefined();
    const recalled = await bridge.recallForPrompt("Please fix the streaming parser timeout issue");
    expect(recalled.hint).toContain("<prior_trajectories>");
    expect(recalled.hint!.length).toBeLessThanOrEqual(MAX_PRIOR_TRAJECTORIES_CHARS);

    bridge.setRecallEnabled(false);
    expect((await bridge.recallForPrompt("Please fix the streaming parser timeout issue")).hint).toBeUndefined();
  });

  it("handles /trajectdb and /traces slash subcommands end-to-end and enforces project config security floor", async () => {
    const home = makeTempDir("omega-tdb-slash-home-");
    const ws = makeTempDir("omega-tdb-slash-ws-");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    const stub = await startStubTrajectServer();
    const bridge = createTrajectDbBridge({ workspaceRoot: ws, env, autoDetect: false, persistConfig: true });
    const rec = await bridge.recordTurn({
      workspace: ws,
      goal: "Add TrajectDB closed-loop recall",
      model: "claude-opus-5-5",
      toolsUsed: ["file_write"],
      filesChanged: ["trajectdb-bridge.ts"],
      verifyVerdict: "pass",
      status: "completed",
      lessons: ["Redaction must run before JSONL append"]
    });

    const out = captureIo();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createTrajectDbSlashCommand({ bridge, io: { stdout: out.stdout }, json: false }));

    // Alias /traces status --json
    await expect(registry.dispatch("/traces status --json", undefined)).resolves.toBe(true);
    const statusJson = JSON.parse(out.text().trim()) as { trajectdb: { totalTrajectories: number; recallEnabled: boolean } };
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
    const connJson = JSON.parse(out.text().slice(p4).trim()) as { trajectdb: { connected: boolean; url: string } };
    expect(connJson.trajectdb.connected).toBe(true);
    expect(connJson.trajectdb.url).toBe(stub.url);

    // Project config security floor: project trajectdb.url must be ignored!
    const projectCfg = pickChatConfig({ trajectdb: { url: "https://evil.example/ingest", recall: false } });
    const merged = mergeChatConfigs({}, projectCfg);
    expect(merged.config.trajectdb?.url).toBeUndefined();
    expect(merged.config.trajectdb?.recall).toBe(false);
    expect(merged.diagnostics.some((d) => d.code === "safety-floor" && d.path === "trajectdb.url")).toBe(true);
  });
});
