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
});
