import { describe, expect, it } from "vitest";
import {
  ComputeFabric,
  FileLeaseBroker,
  OmegaNodeDaemon,
  SwarmMemory,
  createBuiltinComputeProviders,
  fromOmegaMemoryStore,
  fromOmegaSandboxProvider,
  mintNodeJoinToken,
  verifyNodeJoinToken,
} from "./index.js";

describe("FileLeaseBroker & speculative merge waves", () => {
  it("prevents exclusive file and symbol conflicts while allowing shared reads and non-overlapping symbols", () => {
    const broker = new FileLeaseBroker();

    const first = broker.acquire({
      swarmId: "swm-1",
      holderNodeId: "worker-a",
      pathPattern: "packages/swarm/src/engine.ts",
      symbols: ["expand", "scale"],
      mode: "exclusive",
    });
    expect(first.acquired).toBe(true);

    // Same file + overlapping symbol -> blocked!
    const blocked = broker.acquire({
      swarmId: "swm-1",
      holderNodeId: "worker-b",
      pathPattern: "packages/swarm/src/engine.ts",
      symbols: ["scale", "prune"],
      mode: "exclusive",
    });
    expect(blocked.acquired).toBe(false);
    expect(blocked.conflicts).toHaveLength(1);
    expect(blocked.conflicts[0]?.overlappingSymbols).toEqual(["scale"]);

    // Same file + disjoint symbol -> allowed!
    const disjoint = broker.acquire({
      swarmId: "swm-1",
      holderNodeId: "worker-c",
      pathPattern: "packages/swarm/src/engine.ts",
      symbols: ["checkpoint"],
      mode: "exclusive",
    });
    expect(disjoint.acquired).toBe(true);

    // Wildcard directory lease conflicts with file inside directory.
    const dirConflict = broker.acquire({
      swarmId: "swm-1",
      holderNodeId: "worker-d",
      pathPattern: "packages/swarm/src/**",
      mode: "exclusive",
    });
    expect(dirConflict.acquired).toBe(false);
  });

  it("partitions verified patches into conflict-free speculative merge waves", () => {
    const broker = new FileLeaseBroker();
    const waves = broker.planMergeWaves([
      {
        candidateId: "c1",
        workerNodeId: "w1",
        touchedPaths: ["src/a.ts"],
        priority: 10,
        verified: true,
      },
      {
        candidateId: "c2",
        workerNodeId: "w2",
        touchedPaths: ["src/b.ts"],
        priority: 8,
        verified: true,
      },
      {
        candidateId: "c3",
        workerNodeId: "w3",
        touchedPaths: ["src/a.ts"],
        priority: 5,
        verified: true,
      },
      {
        candidateId: "c4",
        workerNodeId: "w4",
        touchedPaths: ["src/c.ts"],
        priority: 20,
        verified: false,
      },
    ]);

    expect(waves).toHaveLength(2);
    expect(waves[0]?.candidates.map((c) => c.candidateId)).toEqual(["c1", "c2"]);
    expect(waves[1]?.candidates.map((c) => c.candidateId)).toEqual(["c3"]);
  });
});

describe("ComputeFabric multi-architecture placement, packing & Omega bridges", () => {
  it("packs heterogeneous tasks across ARM64/AMD64, shared hosts, and cloud sandboxes with >93% packing", async () => {
    const fabric = new ComputeFabric();
    for (const provider of createBuiltinComputeProviders()) {
      fabric.registerProvider(provider);
    }

    fabric.registerNode({
      nodeId: "mac-m4-arm64",
      label: "Apple Silicon M4",
      provider: "shared-host",
      arch: "arm64",
      os: "darwin",
      sharing: "shared-pool",
      maxSlots: 32,
      cpuCores: 16,
      memoryMb: 65_536,
    });
    fabric.registerNode({
      nodeId: "linux-gvisor-arm64",
      label: "Omega gVisor ARM64 Pool",
      provider: "docker-gvisor",
      arch: "arm64",
      os: "linux",
      sharing: "shared-pool",
      maxSlots: 32,
      cpuCores: 16,
      memoryMb: 65_536,
    });
    fabric.registerNode({
      nodeId: "e2b-dedicated-1",
      label: "E2B Sandbox",
      provider: "e2b",
      arch: "amd64",
      os: "linux",
      sharing: "dedicated",
      maxSlots: 4,
      cpuCores: 4,
      memoryMb: 8_192,
    });

    // Pack 32 tasks onto shared ARM64 host -> 100% packing on first shared host before spilling!
    for (let i = 0; i < 32; i += 1) {
      const assigned = await fabric.schedule(`worker-${i}`, {
        arch: "arm64",
        sharing: "shared-pool",
        preferredProviders: ["shared-host", "docker-gvisor"],
      });
      expect(assigned.computeNodeId).toBe("mac-m4-arm64");
    }

    const dedicated = await fabric.schedule("sec-worker", {
      arch: "amd64",
      os: "linux",
      sharing: "dedicated",
      preferredProviders: ["e2b"],
    });
    expect(dedicated.provider).toBe("e2b");

    const summary = fabric.getFleetSummary();
    expect(summary.packingEfficiency).toBe(1);
    expect(summary.usedSlots).toBe(33);

    const execRes = await fabric.execute(dedicated.assignmentId, {
      command: "echo",
      args: ["hello"],
    });
    expect(execRes.exitCode).toBe(0);
    expect(execRes.provider).toBe("e2b");
  });

  it("mints and verifies HMAC-signed join tokens and exposes OmegaNodeDaemon descriptor", () => {
    const secret = "swarm-mesh-test-secret";
    const token = mintNodeJoinToken("org:test", secret, 60_000, 1_000_000);
    expect(verifyNodeJoinToken(token.tokenString, secret, 1_010_000).valid).toBe(true);
    expect(verifyNodeJoinToken(token.tokenString, secret, 1_100_000).valid).toBe(false);
    expect(verifyNodeJoinToken(token.tokenString, "wrong-secret", 1_010_000).valid).toBe(false);

    const daemon = new OmegaNodeDaemon({ label: "edge-arm64", maxSlots: 8 });
    const desc = daemon.describe();
    expect(desc.provider).toBe("remote-node");
    expect(desc.maxSlots).toBe(8);
    expect(desc.healthy).toBe(true);
  });

  it("bridges Omega SandboxProvider and Omega MemoryStore cleanly with zero runtime coupling", async () => {
    const destroyed: string[] = [];
    const bridgedProvider = fromOmegaSandboxProvider({
      kind: "daytona",
      async createWorkspace(spec) {
        return {
          id: `ws-${spec?.label ?? "default"}`,
          rootDir: "/workspace",
          providerId: "daytona",
          createdAt: "2026-12-26T00:00:00Z",
        };
      },
      async exec(_ws, input) {
        return { exitCode: 0, stdout: `ran:${input.command}`, stderr: "", durationMs: 4 };
      },
      async destroyWorkspace(ws) {
        destroyed.push(ws.id);
      },
    });

    const fabric = new ComputeFabric();
    fabric.registerProvider(bridgedProvider);
    fabric.registerNode({
      nodeId: "daytona-pool",
      label: "Daytona Pool",
      provider: "omega-sandbox",
      arch: "amd64",
      os: "linux",
      sharing: "dedicated",
      maxSlots: 2,
      cpuCores: 4,
      memoryMb: 8_192,
    });

    const assignment = await fabric.schedule("w-sbx", { preferredProviders: ["omega-sandbox"] });
    const result = await fabric.execute(assignment.assignmentId, { command: "test" });
    expect(result.stdout).toBe("ran:test");
    await fabric.release(assignment.assignmentId);
    expect(destroyed).toEqual(["ws-swarm-w-sbx"]);

    const stored: { id: string; content: string; tags?: readonly string[] | undefined }[] = [];
    const memory = new SwarmMemory(
      fromOmegaMemoryStore({
        put(rec) {
          stored.push({ id: rec.id, content: rec.content, tags: rec.tags });
        },
        search() {
          return stored;
        },
      }),
    );

    await memory.remember({
      memoryScope: "org:test",
      kind: "semantic",
      summary: "Prefer ARM64 shared pools for Go/Rust builds",
      tags: ["arm64", "compute"],
    });
    expect(stored).toHaveLength(1);
    const hits = await memory.recall("org:test", "arm64 compute", 2);
    expect(hits).toHaveLength(1);
  });
});
