import { describe, expect, it, vi } from "vitest";
import { foldSocietyTree } from "../society/fold-tree.js";
import { SAMPLE_SOCIETY_RUN } from "../society/fixture.js";
import {
  SWARM_COMMAND_PROTOCOL,
  SWARM_SUBCOMMANDS,
  createSwarmSlashCommand,
  parseSwarmArgs,
} from "./swarm-command-surface.js";
import {
  SWARM_MCP_TOOL_COUNT,
  SWARM_PROJECTION_PROTOCOL,
  applySwarmProjectionEvent,
  buildVisibleOrgRows,
  computeMerkleRootHex,
  createHyperscaleRollupProjection,
  createSwarmFabricHttpClient,
  formatCompactCount,
  formatMicroUsd,
  parseSwarmSseChunk,
  projectFromSocietyTree,
  type SwarmProjectionStreamEvent,
} from "./tui/swarm-projection-client.js";
import type { ChatCommandIo, ChatOutputStream } from "./types.js";

function captureIo(env?: NodeJS.ProcessEnv): {
  readonly io: ChatCommandIo;
  readonly text: () => string;
} {
  let out = "";
  const write: ChatOutputStream["write"] = ((chunk: string | Uint8Array) => {
    out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as ChatOutputStream["write"];
  const io: ChatCommandIo = {
    stdout: { write },
    ...(env !== undefined ? { env } : {}),
  };
  return { io, text: () => out };
}

describe("swarm-projection-client — BigInt micro-USD, Merkle proofs, O(visible) 1M rollup & SSE", () => {
  it("formats compact agent counts and exact BigInt micro-USD without float rounding drift", () => {
    expect(formatCompactCount(0)).toBe("0");
    expect(formatCompactCount(500)).toBe("500");
    expect(formatCompactCount(10_000)).toBe("10k");
    expect(formatCompactCount(12_500)).toBe("12.5k");
    expect(formatCompactCount(1_000_000)).toBe("1M");

    expect(formatMicroUsd("0")).toBe("$0.00");
    expect(formatMicroUsd("500")).toBe("$0.0005");
    expect(formatMicroUsd("1250000")).toBe("$1.25");
    expect(formatMicroUsd("145000000")).toBe("$145.00");
    expect(formatMicroUsd("1250000000000")).toBe("$1,250,000.00");
  });

  it("computes deterministic SHA-256 Merkle roots and bounds 1M-node org views to O(visible)", () => {
    const r1 = computeMerkleRootHex(["a", "b", "c"]);
    const r2 = computeMerkleRootHex(["a", "b", "c"]);
    const r3 = computeMerkleRootHex(["a", "b", "d"]);
    expect(r1).toHaveLength(64);
    expect(r1).toBe(r2);
    expect(r1).not.toBe(r3);

    const snap = createHyperscaleRollupProjection({ totalAgents: 1_000_000 });
    expect(snap.protocol).toBe(SWARM_PROJECTION_PROTOCOL);
    expect(snap.ribbon.totalAgents).toBe(1_000_000);
    const visible = buildVisibleOrgRows(
      snap.tree.nodes,
      new Set(["root"]),
      6,
      snap.tree.totalNodeCount,
    );
    expect(visible.rows).toHaveLength(6);
    expect(visible.hiddenCount).toBe(1_000_000 - 6);
  });

  it("reduces SSE events and parses incremental SSE frames cleanly", () => {
    const base = createHyperscaleRollupProjection({ totalAgents: 100 });
    const rawSse = [
      `data: ${JSON.stringify({
        type: "board.message",
        cursor: 9,
        message: {
          seq: 9,
          author: "verifier-2",
          squadId: "dept-1-sq-1",
          text: "@coordinator [VERIFIED PASS] zero conflicts",
          mentions: ["@coordinator"],
          badges: ["verified_pass"],
          timestamp: "2026-12-26T00:01:00.000Z",
        },
      })}\n\n`,
      `data: ${JSON.stringify({
        type: "ribbon.delta",
        cursor: 10,
        ribbon: { activeAgents: 12, doneAgents: 88 },
      })}\n\n`,
    ].join("");
    const events = parseSwarmSseChunk(rawSse);
    expect(events).toHaveLength(2);
    let state = base;
    for (const evt of events) {
      state = applySwarmProjectionEvent(state, evt);
    }
    expect(state.cursor).toBe(10);
    expect(state.ribbon.activeAgents).toBe(12);
    expect(state.ribbon.doneAgents).toBe(88);
    expect(state.board.lastSeq).toBe(9);
    expect(state.board.messages.some((m) => m.seq === 9 && m.author === "verifier-2")).toBe(true);
  });

  it("speaks /workspace/swarms/fabric/* HTTP + SSE routes via createSwarmFabricHttpClient", async () => {
    const calls: Array<{ readonly url: string; readonly method: string }> = [];
    const sample = createHyperscaleRollupProjection({ totalAgents: 64 });
    const ssePayload = `data: ${JSON.stringify({
      type: "ribbon.delta",
      cursor: 42,
      ribbon: { proofPassPct: 100 },
    } satisfies SwarmProjectionStreamEvent)}\n\n`;

    const fetchImpl: typeof fetch = (async (inputUrl, init) => {
      const urlStr = String(inputUrl);
      const method = init?.method ?? "GET";
      calls.push({ url: urlStr, method });

      if (urlStr.endsWith("/stream")) {
        const encoded = new TextEncoder().encode(ssePayload);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoded);
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (urlStr.includes("/tree")) {
        return new Response(JSON.stringify(sample), { status: 200 });
      }
      if (urlStr.endsWith("/swarms")) {
        return new Response(JSON.stringify({ swarms: [sample.ribbon] }), { status: 200 });
      }
      if (urlStr.endsWith("/nodes")) {
        return new Response(JSON.stringify({ nodes: sample.computeNodes }), { status: 200 });
      }
      if (urlStr.endsWith("/orgs")) {
        return new Response(JSON.stringify({ orgs: [] }), { status: 200 });
      }
      if (urlStr.endsWith("/merkle-proof")) {
        return new Response(JSON.stringify(sample.ribbon.merkleProof), { status: 200 });
      }
      if (urlStr.endsWith("/mcp/configs")) {
        return new Response(JSON.stringify({ configs: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const client = createSwarmFabricHttpClient({
      baseUrl: "http://127.0.0.1:4319",
      bearerToken: "test-token",
      fetchImpl,
    });

    const swarms = await client.listSwarms();
    expect(swarms).toHaveLength(1);
    const tree = await client.fetchTree("sw-1", { zoom: 1, limit: 16 });
    expect(tree.ribbon.totalAgents).toBe(64);
    await client.scaleSwarm("sw-1", 128, { pool: "arm64", dryRun: true });
    await client.listNodes();
    await client.listOrgs();
    await client.fetchMerkleProof("sw-1");
    await client.fetchMcpConfigs();
    await client.forkSwarm("sw-1", 3, { goal: "alt" });
    await client.evolveSwarm("sw-1", { generations: 2 });
    await client.raceSwarm("sw-1", { candidates: 3 });

    const seenEvents: SwarmProjectionStreamEvent[] = [];
    await client.subscribeStream("sw-1", (evt) => seenEvents.push(evt));
    expect(seenEvents).toHaveLength(1);
    expect(seenEvents[0]?.type).toBe("ribbon.delta");

    expect(
      calls.some((c) => c.url === "http://127.0.0.1:4319/workspace/swarms/fabric/swarms"),
    ).toBe(true);
    expect(
      calls.some((c) =>
        c.url.startsWith("http://127.0.0.1:4319/workspace/swarms/fabric/swarms/sw-1/tree"),
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.url === "http://127.0.0.1:4319/workspace/swarms/fabric/swarms/sw-1/scale" &&
          c.method === "POST",
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.url === "http://127.0.0.1:4319/workspace/swarms/fabric/fork" && c.method === "POST",
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.url === "http://127.0.0.1:4319/workspace/swarms/fabric/evolve" && c.method === "POST",
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.url === "http://127.0.0.1:4319/workspace/swarms/fabric/race" && c.method === "POST",
      ),
    ).toBe(true);
  });
});

describe("createSwarmSlashCommand — /swarm CLI surface (all subcommands + JSON receipts)", () => {
  it("parses valid subcommands and rejects invalid arguments cleanly", () => {
    expect(parseSwarmArgs("/swarm")).toMatchObject({ ok: true, subcommand: "status" });
    expect(parseSwarmArgs("/swarm tree --scale 1000000 --limit 10 --json")).toMatchObject({
      ok: true,
      subcommand: "tree",
      scaleCount: 1_000_000,
      limit: 10,
      json: true,
    });
    expect(parseSwarmArgs('/swarm fork #4 --goal "alt branch"')).toMatchObject({
      ok: true,
      subcommand: "fork",
      sinceSeq: 4,
      goal: "alt branch",
    });
    expect(parseSwarmArgs("/swarm unknown --json")).toMatchObject({
      ok: false,
      reason: "unexpected-arguments",
      json: true,
    });
    expect(parseSwarmArgs("/swarm scale --json")).toMatchObject({
      ok: false,
      reason: "missing-arguments",
      json: true,
    });
    expect(parseSwarmArgs("/swarm fork --json")).toMatchObject({
      ok: false,
      reason: "missing-arguments",
      json: true,
    });
  });

  it("executes every /swarm subcommand with canonical JSON receipts and zero model turns", async () => {
    const tree = foldSocietyTree(SAMPLE_SOCIETY_RUN);
    const onOpenWatch = vi.fn();
    const runSub = async (line: string): Promise<Record<string, unknown>> => {
      const cap = captureIo();
      const cmd = createSwarmSlashCommand({
        io: cap.io,
        json: false,
        workspaceRoot: "/tmp/workspace",
        getModel: () => "frontier-1",
        getSocietyTree: () => tree,
        onOpenWatch,
      });
      await cmd.run(line, {} as never);
      return JSON.parse(cap.text()) as Record<string, unknown>;
    };

    const statusRes = await runSub("/swarm --json");
    expect(statusRes.swarm).toMatchObject({
      protocol: SWARM_COMMAND_PROTOCOL,
      subcommand: "status",
      source: "local",
      sideEffects: { modelTurns: false, writesFiles: false, liveNetwork: false },
    });

    const treeRes = await runSub("/swarm tree --scale 1000000 --limit 8 --json");
    const treeSwarm = treeRes.swarm as Record<string, unknown>;
    expect(treeSwarm.subcommand).toBe("tree");
    expect((treeSwarm.visibleRows as unknown[]).length).toBe(8);
    expect(treeSwarm.hiddenCount).toBe(1_000_000 - 8);

    const scaleRes = await runSub("/swarm scale 25000 --dry-run --json");
    expect((scaleRes.swarm as Record<string, unknown>).scale).toMatchObject({
      targetAgents: 25_000,
      applied: false,
      mode: "plan",
    });

    const boardRes = await runSub("/swarm board --json");
    expect((boardRes.swarm as Record<string, unknown>).subcommand).toBe("board");

    const nodesRes = await runSub("/swarm nodes --json");
    expect(Array.isArray((nodesRes.swarm as Record<string, unknown>).computeNodes)).toBe(true);

    const orgRes = await runSub("/swarm org --json");
    expect(
      ((orgRes.swarm as Record<string, unknown>).orgs as unknown[]).length,
    ).toBeGreaterThanOrEqual(4);

    const mcpRes = await runSub("/swarm mcp claude --json");
    const mcpSwarm = mcpRes.swarm as Record<string, unknown>;
    expect(mcpSwarm.toolCount).toBe(SWARM_MCP_TOOL_COUNT);
    expect((mcpSwarm.mcpConfigs as Array<{ client: string }>)[0]?.client).toBe("claude");

    const watchRes = await runSub("/swarm watch --zoom 2 --json");
    expect((watchRes.swarm as Record<string, unknown>).watchZoom).toBe(2);
    expect(onOpenWatch).toHaveBeenCalledTimes(1);

    const forkRes = await runSub('/swarm fork 2 --goal "try merkle fastpath" --json');
    expect((forkRes.swarm as Record<string, unknown>).fork).toMatchObject({
      fromSeq: 2,
      goal: "try merkle fastpath",
      mode: "plan",
    });

    const evolveRes = await runSub("/swarm evolve --generations 3 --json");
    expect((evolveRes.swarm as Record<string, unknown>).evolve).toMatchObject({
      generation: 3,
      mode: "plan",
    });

    const raceRes = await runSub("/swarm race --candidates 4 --json");
    const raceData = (raceRes.swarm as Record<string, unknown>).race as {
      candidates: unknown[];
      winnerId: string;
    };
    expect(raceData.candidates).toHaveLength(4);
    expect(raceData.winnerId).toBe("race-c1");

    const errRes = await runSub("/swarm unknown --json");
    expect(errRes.commandError).toMatchObject({
      protocol: "omega-chat-command-error/v0",
      token: "/swarm",
      reason: "unexpected-arguments",
      valid: [...SWARM_SUBCOMMANDS],
    });
  });

  it("elevates projectFromSocietyTree cleanly without mutating the source SocietyTree", () => {
    const tree = foldSocietyTree(SAMPLE_SOCIETY_RUN);
    const snap = projectFromSocietyTree(tree, { zoom: 2 });
    expect(snap.ribbon.totalAgents).toBe(3);
    expect(snap.ribbon.merkleProof.verified).toBe(true);
    expect(snap.ribbon.merkleProof.rootHash).toHaveLength(64);
    expect(snap.board.workers.length).toBe(3);
  });

  it("exposes 35 MCP tools and parses named SSE frames from EE and omega-swarm serve", () => {
    expect(SWARM_MCP_TOOL_COUNT).toBe(35);

    const namedSse = [
      "event: projection\n",
      `data: ${JSON.stringify({
        schemaVersion: "omega-swarm-fabric/v1",
        swarmId: "sw-ee-1",
        zoom: 1,
        parentId: null,
        totalLogicalAgents: 500,
        materializedNodeCount: 2,
        virtualizedAgentCount: 498,
        maxDepth: 2,
        statusCounts: {
          total: 500,
          pending: 0,
          spawning: 0,
          working: 120,
          waiting: 0,
          verifying: 10,
          paused: 0,
          completed: 370,
          failed: 0,
          halted: 0,
        },
        budget: {
          capMicroUsd: "50000000",
          spentMicroUsd: "12500000",
          leasedMicroUsd: "20000000",
          remainingMicroUsd: "17500000",
          capUsd: 50,
          spentUsd: 12.5,
          leasedUsd: 20,
          remainingUsd: 17.5,
          hardCapEnforced: true,
          overshootMicroUsd: "0",
        },
        nodes: [
          {
            id: "root",
            swarmId: "sw-ee-1",
            parentId: null,
            depth: 0,
            name: "Core Org",
            role: "coordinator",
            status: "working",
            model: "frontier-1",
            task: "ship fabric",
            scopeId: "root",
            childCount: 1,
            materializedChildren: 1,
            virtualChildren: 0,
            descendantCount: 499,
            activeDescendants: 130,
            completedDescendants: 370,
            failedDescendants: 0,
            placement: { arch: "arm64", runtime: "local" },
            budget: { spentMicroUsd: "12500000" },
          },
        ],
        page: { offset: 0, limit: 50, returned: 1, totalMatching: 500, hasMore: true },
        merkleRootHash: "a".repeat(64),
        generatedAt: "2026-12-26T00:00:00.000Z",
      })}\n\n`,
      "event: board\n",
      `data: ${JSON.stringify({
        seq: 7,
        swarmId: "sw-ee-1",
        scopeId: "squad-1",
        authorId: "w-1",
        authorName: "builder-arm64",
        mentions: ["@verifier"],
        badges: ["[VERIFIED PASS]", "[done]"],
        text: "all checks green",
        createdAt: "2026-12-26T00:00:05.000Z",
      })}\n\n`,
      "event: node.update\n",
      `data: ${JSON.stringify({
        id: "w-1",
        parentId: "root",
        depth: 2,
        name: "builder-arm64",
        role: "worker",
        status: "completed",
        model: "frontier-1",
        childCount: 0,
        descendantCount: 0,
        activeDescendants: 0,
        completedDescendants: 1,
        failedDescendants: 0,
        checkpointSeq: 8,
      })}\n\n`,
      "event: mcp.activity\n",
      `data: ${JSON.stringify({
        seq: 9,
        client: "claude-code",
        swarmId: "sw-ee-1",
        tool: "swarm_spawn",
        summary: "spawned verifier",
        timestamp: "2026-12-26T00:00:06.000Z",
      })}\n\n`,
      "event: halt\n",
      `data: ${JSON.stringify({ cursor: 10, updatedAt: "2026-12-26T00:00:09.000Z" })}\n\n`,
    ].join("");

    const events = parseSwarmSseChunk(namedSse);
    expect(events).toHaveLength(5);
    expect(events[0]?.type).toBe("snapshot");
    expect(events[1]?.type).toBe("board.message");
    expect(events[2]?.type).toBe("tree.upsert");
    expect(events[3]?.type).toBe("board.message");
    expect(events[4]?.type).toBe("ribbon.delta");

    let state = createHyperscaleRollupProjection({ totalAgents: 1 });
    for (const evt of events) {
      state = applySwarmProjectionEvent(state, evt);
    }
    expect(state.ribbon.swarmId).toBe("sw-ee-1");
    expect(state.ribbon.totalAgents).toBe(500);
    expect(state.ribbon.state).toBe("halted");
    expect(state.ribbon.activeAgents).toBe(0);
    expect(state.ribbon.doneAgents).toBe(370);
    expect(state.ribbon.spendMicroUsd).toBe("12500000");
    expect(state.ribbon.merkleProof.rootHash).toBe("a".repeat(64));
    expect(state.board.messages).toHaveLength(2);
    expect(state.board.messages[0]).toMatchObject({
      seq: 7,
      author: "builder-arm64",
      badges: ["verified_pass", "done"],
    });
    expect(state.board.messages[1]?.text).toContain("[mcp:swarm_spawn]");
    expect(state.tree.nodes.some((n) => n.id === "w-1" && n.state === "done")).toBe(true);
  });

  it("normalizes omega-swarm-fabric/v1 REST payloads from EE and omega-swarm serve", async () => {
    const fetchImpl: typeof fetch = (async (inputUrl) => {
      const urlStr = String(inputUrl);
      if (urlStr.endsWith("/swarms")) {
        return new Response(
          JSON.stringify({
            schemaVersion: "omega-swarm-fabric/v1",
            swarms: [
              {
                id: "sw-ee-99",
                title: "Production Release",
                status: "running",
                totalLogicalAgents: 1000,
                statusCounts: { working: 40, completed: 960, failed: 0 },
                budget: { capMicroUsd: "10000000", spentMicroUsd: "2500000" },
                activeLeaseCount: 4,
                proofPackCount: 12,
                merkleRootHash: "b".repeat(64),
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (urlStr.endsWith("/nodes")) {
        return new Response(
          JSON.stringify({
            schemaVersion: "omega-swarm-fabric/v1",
            nodes: [
              {
                nodeId: "node-m4",
                name: "Mac M4 Pro",
                os: "darwin",
                arch: "arm64",
                runtime: "local",
                status: "online",
                cpuCores: 14,
                memoryMb: 49152,
                activeAgents: 6,
                maxAgents: 32,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (urlStr.endsWith("/orgs")) {
        return new Response(
          JSON.stringify({
            schemaVersion: "omega-swarm-fabric/v1",
            orgs: [
              {
                id: "eng-org",
                name: "Engineering Org",
                description: "Full-stack squad",
                targetAgentCount: 256,
                blindVerificationRequired: true,
                departments: [{ id: "d1", name: "platform" }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (urlStr.endsWith("/merkle-proof")) {
        return new Response(
          JSON.stringify({
            schemaVersion: "omega-swarm-fabric/v1",
            swarmId: "sw-ee-99",
            rootHash: "c".repeat(64),
            leafCount: 12,
            verified: true,
            generatedAt: "2026-12-26T00:00:00.000Z",
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const client = createSwarmFabricHttpClient({
      baseUrl: "http://127.0.0.1:4319/",
      fetchImpl,
    });
    const swarms = await client.listSwarms();
    expect(swarms[0]).toMatchObject({
      swarmId: "sw-ee-99",
      title: "Production Release",
      state: "running",
      totalAgents: 1000,
      activeAgents: 40,
      doneAgents: 960,
      spendMicroUsd: "2500000",
      budgetCapMicroUsd: "10000000",
      activeLeases: 4,
    });
    const nodes = await client.listNodes();
    expect(nodes[0]).toMatchObject({
      nodeId: "node-m4",
      label: "Mac M4 Pro",
      provider: "mac-arm64",
      health: "online",
      ramGb: 48,
      cpuCores: 14,
    });
    const orgs = await client.listOrgs();
    expect(orgs[0]).toMatchObject({
      blueprintId: "eng-org",
      title: "Engineering Org",
      defaultAgents: 256,
      departments: ["platform"],
      verificationMode: "merkle-strict",
    });
    const proof = await client.fetchMerkleProof("sw-ee-99");
    expect(proof).toMatchObject({
      rootHash: "c".repeat(64),
      shortRoot: "c".repeat(12),
      leafCount: 12,
      verifiedCount: 12,
      verified: true,
    });
  });
});
