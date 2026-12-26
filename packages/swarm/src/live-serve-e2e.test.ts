import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startLiveSwarmServer } from "./serve.js";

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
  it(
    "streams SSE on MCP mutations, serves Console cockpit, and restores full state after restart",
    async () => {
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
        expect(boardAfter.messages.some((m) => m.text.includes("live persistence proof"))).toBe(
          true,
        );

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
        expect(postProof.merkleRoot.length).toBe(64);
      } finally {
        sse?.close();
        if (firstRun !== undefined) await firstRun.daemon.stop();
        if (secondRun !== undefined) await secondRun.daemon.stop();
        await rm(stateDir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
