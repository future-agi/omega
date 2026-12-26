import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { runSwarmCli } from "./cli.js";
import { OmegaNodeDaemon } from "./compute/node-daemon.js";
import { createSwarmMcpServer } from "./mcp/runtime-adapter.js";
import { startLiveSwarmServer } from "./serve.js";

const execFileAsync = promisify(execFile);

interface ReceivedSseFrame {
  readonly event: string;
  readonly data: unknown;
}

function createSseCollector(
  url: string,
  headers: Record<string, string> = {},
): {
  readonly frames: ReceivedSseFrame[];
  readonly waitForEvent: (name: string, timeoutMs?: number) => Promise<ReceivedSseFrame>;
  readonly close: () => void;
} {
  const controller = new AbortController();
  const frames: ReceivedSseFrame[] = [];
  const waiters: {
    readonly event: string;
    readonly resolve: (frame: ReceivedSseFrame) => void;
  }[] = [];

  const dispatch = (frame: ReceivedSseFrame): void => {
    frames.push(frame);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i];
      if (waiter !== undefined && waiter.event === frame.event) {
        waiters.splice(i, 1);
        waiter.resolve(frame);
      }
    }
  };

  void (async () => {
    try {
      const res = await fetch(url, {
        headers: { accept: "text/event-stream", ...headers },
        signal: controller.signal,
      });
      const reader = res.body?.getReader();
      if (reader === undefined) return;
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        for (;;) {
          const splitIdx = buffer.indexOf("\n\n");
          if (splitIdx === -1) break;
          const rawBlock = buffer.slice(0, splitIdx);
          buffer = buffer.slice(splitIdx + 2);
          let eventName = "message";
          const dataLines: string[] = [];
          for (const line of rawBlock.split("\n")) {
            if (line.startsWith("event:")) {
              eventName = line.slice("event:".length).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice("data:".length).trim());
            }
          }
          const rawData = dataLines.join("\n");
          try {
            dispatch({ event: eventName, data: JSON.parse(rawData) });
          } catch {
            dispatch({ event: eventName, data: rawData });
          }
        }
      }
    } catch {
      // Expected on AbortController shutdown.
    }
  })();

  return {
    frames,
    waitForEvent(event: string, timeoutMs = 2_000): Promise<ReceivedSseFrame> {
      const existing = frames.find((f) => f.event === event);
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise<ReceivedSseFrame>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for SSE event "${event}"`));
        }, timeoutMs);
        waiters.push({
          event,
          resolve: (frame) => {
            clearTimeout(timer);
            resolve(frame);
          },
        });
      });
    },
    close(): void {
      controller.abort();
    },
  };
}

async function mcpPost(
  mcpUrl: string,
  body: Record<string, unknown>,
  sessionId?: string,
): Promise<{
  readonly status: number;
  readonly sessionId: string;
  readonly json: Record<string, unknown>;
}> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (sessionId !== undefined) {
    headers["mcp-session-id"] = sessionId;
  }
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return {
    status: res.status,
    sessionId: res.headers.get("mcp-session-id") ?? sessionId ?? "",
    json,
  };
}

function parseMcpToolJson(rpcJson: Record<string, unknown>): Record<string, unknown> {
  const result = rpcJson["result"] as { readonly content?: readonly { readonly text?: string }[] };
  const text = result?.content?.[0]?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

describe("LiveSwarmServeDaemon + FileSwarmStateStore Zero-Mock E2E", () => {
  it("streams SSE on MCP mutations, serves Console cockpit, and restores full state after restart", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "omega-live-serve-e2e-"));
    let firstRun: Awaited<ReturnType<typeof startLiveSwarmServer>> | undefined;
    let secondRun: Awaited<ReturnType<typeof startLiveSwarmServer>> | undefined;
    let sse: ReturnType<typeof createSseCollector> | undefined;

    try {
      // 1. Boot LiveSwarmServeDaemon on port 0 with persistent stateDir.
      firstRun = await startLiveSwarmServer({
        host: "127.0.0.1",
        port: 0,
        stateDir,
        clusterId: "e2e-live-cluster",
      });
      expect(firstRun.restoredSwarms).toBe(0);

      // 2. Verify GET / serves the self-contained Omega Console cockpit (zero external CDN).
      const cockpitRes = await fetch(`${firstRun.url}/`);
      expect(cockpitRes.status).toBe(200);
      const cockpitHtml = await cockpitRes.text();
      expect(cockpitHtml).toContain("Omega Swarm Fabric");
      expect(cockpitHtml).toContain("EventSource");
      expect(cockpitHtml).not.toMatch(/<script[^>]+src=["']https?:/iu);
      expect(cockpitHtml).not.toContain("onclick=");

      // 3. Connect real streaming SSE reader on /workspace/swarms/fabric/stream.
      sse = createSseCollector(`${firstRun.fabricUrl}/stream`);
      await sse.waitForEvent("ready", 2_000);

      // 4. Drive live MCP HTTP client: initialize -> create -> spawn -> post message.
      const initRes = await mcpPost(firstRun.mcpUrl, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          clientInfo: { name: "e2e-client", version: "1.0.0" },
          capabilities: {},
        },
      });
      expect(initRes.status).toBe(200);
      expect(initRes.sessionId.length).toBeGreaterThan(0);

      const tStart = performance.now();
      const createRes = await mcpPost(
        firstRun.mcpUrl,
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "swarm_create",
            arguments: {
              name: "persistent-alpha",
              objective: "Verify live SSE and disk persistence",
              budgetCapMicroUsd: "12000000",
              initialWorkers: 3,
            },
          },
        },
        initRes.sessionId,
      );
      expect(createRes.status).toBe(200);
      const created = parseMcpToolJson(createRes.json);
      const swarmId = String(created["swarmId"]);
      const rootNodeId = String(created["rootNodeId"]);
      expect(swarmId.length).toBeGreaterThan(0);

      const spawnRes = await mcpPost(
        firstRun.mcpUrl,
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "swarm_spawn",
            arguments: { swarmId, count: 2, role: "builder" },
          },
        },
        initRes.sessionId,
      );
      expect(spawnRes.status).toBe(200);

      const postRes = await mcpPost(
        firstRun.mcpUrl,
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "swarm_post_message",
            arguments: {
              swarmId,
              scopeNodeId: rootNodeId,
              authorNodeId: "mcp-lead",
              text: "@builder [handover] ship live persistence proof",
            },
          },
        },
        initRes.sessionId,
      );
      expect(postRes.status).toBe(200);

      // Verify live SSE pushed projection + board + mcp.activity well under 500ms.
      await Promise.all([
        sse.waitForEvent("projection", 500),
        sse.waitForEvent("board", 500),
        sse.waitForEvent("mcp.activity", 500),
      ]);
      const ssePushElapsedMs = performance.now() - tStart;
      expect(ssePushElapsedMs).toBeLessThan(1_500);

      // Seal a blind verifier proof pack via MCP so Merkle root persistence is verified too.
      const verifyRes = await mcpPost(
        firstRun.mcpUrl,
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "swarm_verify",
            arguments: {
              swarmId,
              taskId: rootNodeId,
              writerNodeId: "worker-alpha",
              verifierNodeId: "verifier-beta",
              checks: [{ name: "unit-suite", passed: true, strong: true, detail: "green" }],
            },
          },
        },
        initRes.sessionId,
      );
      expect(verifyRes.status).toBe(200);

      // Register a compute node over REST.
      const nodeRegRes = await fetch(`${firstRun.fabricUrl}/nodes/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          nodeId: "node-arm64-local",
          label: "Apple Silicon M4",
          provider: "shared-host",
          arch: "arm64",
          os: "darwin",
          sharing: "shared-pool",
          maxSlots: 8,
          cpuCores: 14,
          memoryMb: 32768,
        }),
      });
      expect(nodeRegRes.status).toBe(201);

      // Capture pre-restart proof root, budget, board count, and federation rollup.
      const preProof = (await (
        await fetch(`${firstRun.fabricUrl}/swarms/${encodeURIComponent(swarmId)}/merkle-proof`)
      ).json()) as { readonly merkleRoot: string; readonly leafCount: number };
      expect(preProof.merkleRoot.length).toBe(64);
      expect(preProof.leafCount).toBeGreaterThanOrEqual(1);

      const preFed = (await (await fetch(`${firstRun.fabricUrl}/federation/rollup`)).json()) as {
        readonly rollup: { readonly totalNodes: number };
      };
      expect(preFed.rollup.totalNodes).toBeGreaterThanOrEqual(5);

      const preNodeCount = firstRun.daemon.engine.getNodeCount(swarmId);

      // 5. Stop daemon cleanly and restart a BRAND NEW daemon on the SAME stateDir.
      sse.close();
      sse = undefined;
      await firstRun.daemon.stop();
      firstRun = undefined;

      secondRun = await startLiveSwarmServer({
        host: "127.0.0.1",
        port: 0,
        stateDir,
        clusterId: "e2e-live-cluster",
      });
      expect(secondRun.restoredSwarms).toBe(1);

      // 6. Verify swarms, nodes, budgets, boards, compute nodes, and Merkle proofs survived.
      const swarmsAfter = (await (await fetch(`${secondRun.fabricUrl}/swarms`)).json()) as {
        readonly swarms: readonly { readonly id: string; readonly nodeCount: number }[];
      };
      expect(swarmsAfter.swarms.length).toBe(1);
      expect(swarmsAfter.swarms[0]?.id).toBe(swarmId);
      expect(swarmsAfter.swarms[0]?.nodeCount).toBe(preNodeCount);

      const boardAfter = (await (
        await fetch(`${secondRun.fabricUrl}/swarms/${encodeURIComponent(swarmId)}/board`)
      ).json()) as { readonly messages: readonly { readonly text: string }[] };
      expect(boardAfter.messages.some((m) => m.text.includes("live persistence proof"))).toBe(true);

      const zoom0After = (await (
        await fetch(`${secondRun.fabricUrl}/swarms/${encodeURIComponent(swarmId)}/tree?zoom=0`)
      ).json()) as { readonly budgetAllocatedMicroUsd: string; readonly totalNodes: number };
      expect(zoom0After.budgetAllocatedMicroUsd).toBe("12000000");
      expect(zoom0After.totalNodes).toBe(preNodeCount);

      const nodesAfter = (await (await fetch(`${secondRun.fabricUrl}/nodes`)).json()) as {
        readonly nodes: readonly { readonly nodeId: string }[];
      };
      expect(nodesAfter.nodes.some((n) => n.nodeId === "node-arm64-local")).toBe(true);

      const postProof = (await (
        await fetch(`${secondRun.fabricUrl}/swarms/${encodeURIComponent(swarmId)}/merkle-proof`)
      ).json()) as { readonly merkleRoot: string; readonly leafCount: number };
      expect(postProof.leafCount).toBe(preProof.leafCount);
      expect(postProof.merkleRoot).toBe(preProof.merkleRoot);

      // Verify live MCP swarm_federation_status returns real federation cluster metrics.
      const fedStatusRes = await mcpPost(secondRun.mcpUrl, {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "swarm_federation_status",
          arguments: {},
        },
      });
      expect(fedStatusRes.status).toBe(200);
      const fedStatus = parseMcpToolJson(fedStatusRes.json);
      expect(fedStatus["clusterId"]).toBe("e2e-live-cluster");
      expect(Number(fedStatus["totalNodes"])).toBeGreaterThanOrEqual(preNodeCount);

      // Verify POST /nodes/:id/exec AND POST /swarms/:id/race fail closed (403) without allowExec.
      const deniedExec = await fetch(`${secondRun.fabricUrl}/nodes/node-arm64-local/exec`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ command: process.execPath, args: ["-e", "console.log('hi')"] }),
      });
      expect(deniedExec.status).toBe(403);

      const deniedRace = await fetch(
        `${secondRun.fabricUrl}/swarms/${encodeURIComponent(swarmId)}/race`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            repoPath: stateDir,
            verifyCommand: { command: process.execPath, args: ["-e", "process.exit(0)"] },
            candidates: [
              { command: { command: process.execPath, args: ["-e", "process.exit(0)"] } },
            ],
          }),
        },
      );
      expect(deniedRace.status).toBe(403);

      // Verify P0-1/P0-3 security guards: GET // -> 400 (no crash), foreign Origin -> 403, non-JSON -> 415.
      const badUrlRes = await fetch(`${secondRun.url}//`);
      expect(badUrlRes.status).toBe(400);

      const badOriginRes = await fetch(`${secondRun.fabricUrl}/swarms`, {
        headers: { origin: "https://evil.example" },
      });
      expect(badOriginRes.status).toBe(403);

      const badCtRes = await fetch(`${secondRun.fabricUrl}/swarms`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ name: "csrf-swarm" }),
      });
      expect(badCtRes.status).toBe(415);

      // Verify TUI wire endpoints (/orgs, /mcp/configs, dryRun scale) work cleanly.
      const orgsRes = await fetch(`${secondRun.fabricUrl}/orgs`);
      expect(orgsRes.status).toBe(200);
      const configsRes = await fetch(`${secondRun.fabricUrl}/mcp/configs`);
      expect(configsRes.status).toBe(200);
      const dryScale = (await (
        await fetch(`${secondRun.fabricUrl}/swarms/${encodeURIComponent(swarmId)}/scale`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ targetAgents: 99, dryRun: true }),
        })
      ).json()) as { readonly dryRun: boolean; readonly targetNodes: number };
      expect(dryScale.dryRun).toBe(true);
      expect(dryScale.targetNodes).toBe(99);
    } finally {
      sse?.close();
      if (firstRun !== undefined) await firstRun.daemon.stop();
      if (secondRun !== undefined) await secondRun.daemon.stop();
      await rm(stateDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("supports allowExec opt-in, org launch persistence, node auto-join, and real MCP race", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "omega-live-serve-c3-"));
    const repoDir = await mkdtemp(join(tmpdir(), "omega-live-race-repo-"));
    let run: Awaited<ReturnType<typeof startLiveSwarmServer>> | undefined;
    let nodeDaemon: OmegaNodeDaemon | undefined;

    try {
      // 1. CLI `org launch --state-dir` persists the launched blueprint swarm to disk.
      let cliOut = "";
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stdout.on("data", (chunk: Buffer | string) => {
        cliOut += chunk.toString();
      });
      const code = await runSwarmCli(
        ["org", "launch", "--template", "engineering-swarm", "--state-dir", stateDir, "--json"],
        { stdout, stderr },
      );
      expect(code).toBe(0);
      const launched = JSON.parse(cliOut) as { readonly swarmId: string };
      expect(launched.swarmId.length).toBeGreaterThan(0);

      // 2. Booting LiveSwarmServeDaemon on the same stateDir restores the launched org swarm.
      run = await startLiveSwarmServer({
        host: "127.0.0.1",
        port: 0,
        stateDir,
        repoDir,
        allowExec: true,
        clusterId: "c3-unified-cluster",
      });
      expect(run.restoredSwarms).toBe(1);

      // 3. With allowExec: true, POST /nodes/:id/exec runs real bounded commands.
      const execRes = await fetch(`${run.fabricUrl}/nodes/local-host/exec`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          command: process.execPath,
          args: ["-e", "process.stdout.write('exec-ok')"],
        }),
      });
      expect(execRes.status).toBe(200);
      const execJson = (await execRes.json()) as {
        readonly result: { readonly exitCode: number; readonly stdout: string };
      };
      expect(execJson.result.exitCode).toBe(0);
      expect(execJson.result.stdout).toBe("exec-ok");

      // 4. OmegaNodeDaemon auto-registers onto LiveSwarmServeDaemon via joinFabricUrl.
      nodeDaemon = new OmegaNodeDaemon({
        nodeId: "auto-joined-node-1",
        joinFabricUrl: run.url,
        heartbeatIntervalMs: 60_000,
      });
      await nodeDaemon.start("127.0.0.1", 0);
      const nodesRes = (await (await fetch(`${run.fabricUrl}/nodes`)).json()) as {
        readonly nodes: readonly { readonly nodeId: string }[];
      };
      expect(nodesRes.nodes.some((n) => n.nodeId === "auto-joined-node-1")).toBe(true);

      // 5. Real MCP `swarm_race_speculative` executes real git worktree candidates.
      await execFileAsync("git", ["init", "-q"], { cwd: repoDir });
      await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoDir });
      await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
      await writeFile(join(repoDir, "target.txt"), "initial\n", "utf8");
      await execFileAsync("git", ["add", "target.txt"], { cwd: repoDir });
      await execFileAsync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

      const raceSwarm = run.daemon.engine.createSwarm({
        label: "c3-race-swarm",
        objective: "Write verified winner file",
        budgetCapMicroUsd: 5_000_000n,
      });
      const { adapter } = createSwarmMcpServer({ engine: run.daemon.engine, allowExec: true });
      const raceOut = (await adapter.raceSpeculative({
        swarmId: raceSwarm.id,
        taskId: "c3-real-race",
        repoPath: repoDir,
        objective: "Write verified winner file",
        verifyCommand: {
          command: process.execPath,
          args: [
            "-e",
            "const s = require('node:fs').readFileSync('target.txt', 'utf8'); " +
              "process.exit(s.includes('winner') ? 0 : 1);",
          ],
        },
        candidates: [
          {
            candidateId: "fast-winner",
            nodeId: "worker-fast",
            model: "balanced",
            command: {
              command: process.execPath,
              args: ["-e", "require('node:fs').writeFileSync('target.txt','winner\\n');"],
            },
          },
          {
            candidateId: "slow-loser",
            nodeId: "worker-slow",
            model: "frontier",
            command: {
              command: process.execPath,
              args: ["-e", "setTimeout(()=>{}, 10000);"],
              timeoutMs: 12_000,
            },
          },
        ],
      })) as {
        readonly mode: string;
        readonly winner: string | null;
        readonly abortedCandidateIds: readonly string[];
        readonly merkleRoot?: string;
      };
      expect(raceOut.mode).toBe("real-worktree");
      expect(raceOut.winner).toBe("fast-winner");
      expect(raceOut.abortedCandidateIds).toContain("slow-loser");
      expect(raceOut.merkleRoot?.length).toBe(64);
      const releaseWinner = (raceOut as { readonly releaseWinner?: () => Promise<void> })
        .releaseWinner;
      if (releaseWinner !== undefined) await releaseWinner();
    } finally {
      if (nodeDaemon !== undefined) await nodeDaemon.stop();
      if (run !== undefined) await run.daemon.stop();
      await rm(stateDir, { recursive: true, force: true });
      await rm(repoDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("supports token cookie login and persists MCP batch mutations across restart", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "omega-live-serve-auth-"));
    const token = "serve-secret-cookie-token-32bytes";
    let first: Awaited<ReturnType<typeof startLiveSwarmServer>> | undefined;
    let second: Awaited<ReturnType<typeof startLiveSwarmServer>> | undefined;

    try {
      first = await startLiveSwarmServer({
        host: "127.0.0.1",
        port: 0,
        stateDir,
        authToken: token,
      });

      const unauthSwarms = await fetch(`${first.fabricUrl}/swarms`);
      expect(unauthSwarms.status).toBe(401);

      const loginRes = await fetch(`${first.fabricUrl}/auth/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      expect(loginRes.status).toBe(200);
      const setCookie = loginRes.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain("omega_swarm_session=");
      expect(setCookie).toContain("HttpOnly");
      const cookiePair = setCookie.split(";")[0] ?? "";

      const authedSwarms = await fetch(`${first.fabricUrl}/swarms`, {
        headers: { cookie: cookiePair },
      });
      expect(authedSwarms.status).toBe(200);

      // Batch MCP mutation must persist across restart.
      const batchRes = await fetch(first.mcpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify([
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "swarm_create", arguments: { name: "batched-swarm" } },
          },
        ]),
      });
      expect(batchRes.status).toBe(200);

      await first.daemon.stop();
      first = undefined;

      second = await startLiveSwarmServer({
        host: "127.0.0.1",
        port: 0,
        stateDir,
        authToken: token,
      });
      expect(second.restoredSwarms).toBe(1);
    } finally {
      if (first !== undefined) await first.daemon.stop();
      if (second !== undefined) await second.daemon.stop();
      await rm(stateDir, { recursive: true, force: true });
    }
  }, 30_000);
});
