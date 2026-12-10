import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FileMemoryStore,
  OMEGA_MEMORY_DREAMING_PROTOCOL,
  type DreamReceipt
} from "@omega/core";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { createServeMemoryDreaming } from "./memory-dreaming.js";
import { mintServeToken } from "./token.js";

const STUDIO_FIXTURE = fileURLToPath(new URL("../../../studio/fixtures/studio-fixture", import.meta.url));
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function seedFileMemory(filePath: string): Promise<void> {
  const store = new FileMemoryStore(filePath, { graph: true });
  await store.put({
    scope: "workspace",
    workspaceId: "ws-serve-dream",
    kind: "episodic",
    content: "Production cache failed when REDIS_TLS was missing; resolved by enabling TLS.",
    tags: ["redis", "tls"],
    importance: 0.8
  });
  await store.put({
    scope: "workspace",
    workspaceId: "ws-serve-dream",
    kind: "episodic",
    content: "Redis TLS handshake fixed the staging cache outage.",
    tags: ["redis", "tls"],
    importance: 0.7
  });
}

describe("C0125: omega serve DreamScheduler daemon hook (createServeMemoryDreaming + startAgentServer)", () => {
  it("auto-discovers saved .omega/memory.json.dream-schedule.json and fires idle + cron dreams on fake clock", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-10T02:58:00.000Z"));

    const root = await makeTempDir("omega-serve-dream-auto-");
    const memoryPath = path.join(root, ".omega", "memory.json");
    await mkdir(path.dirname(memoryPath), { recursive: true });
    await seedFileMemory(memoryPath);

    // Simulate `omega memory dream schedule --enable --cron "0 3 * * *" --idle-after 30s`
    await writeFile(
      `${memoryPath}.dream-schedule.json`,
      JSON.stringify(
        {
          protocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
          enabled: true,
          cron: "0 3 * * *",
          idleAfterMs: 30_000,
          maxCostUsd: 0.25,
          maxTokens: 25_000,
          updatedAt: "2026-12-10T02:58:00.000Z"
        },
        null,
        2
      ),
      "utf8"
    );

    const receipts: Array<{ readonly reason: "cron" | "idle"; readonly receipt: DreamReceipt }> = [];
    const runner = await createServeMemoryDreaming({
      projectRoot: root,
      storePath: path.join(root, "serve.sqlite"),
      checkRun: false,
      options: {
        pollIntervalMs: 10_000,
        now: () => new Date(Date.now()).toISOString(),
        onDreamCompleted: (entry) => receipts.push(entry)
      }
    });
    expect(runner).toBeDefined();

    runner!.start();
    try {
      expect(runner!.scheduler.isRunning()).toBe(true);

      // 30s idle triggers an idle dream cycle producing a real DreamReceipt.
      await vi.advanceTimersByTimeAsync(30_000);
      await runner!.scheduler.waitForInflight();
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.reason).toBe("idle");
      expect(receipts[0]?.receipt.status).toBe("applied");

      // Record activity to keep idle trigger suppressed until 03:00:00 UTC cron fires.
      runner!.recordActivity();
      await vi.advanceTimersByTimeAsync(20_000); // 02:58:50
      runner!.recordActivity();
      await vi.advanceTimersByTimeAsync(20_000); // 02:59:10
      runner!.recordActivity();
      await vi.advanceTimersByTimeAsync(20_000); // 02:59:30
      runner!.recordActivity();
      await vi.advanceTimersByTimeAsync(20_000); // 02:59:50
      runner!.recordActivity();
      expect(receipts).toHaveLength(1);

      // Crossing 03:00:00 UTC fires the scheduled cron dream cycle!
      await vi.advanceTimersByTimeAsync(10_000); // 03:00:00
      await runner!.scheduler.waitForInflight();
      expect(receipts).toHaveLength(2);
      expect(receipts[1]?.reason).toBe("cron");
      expect(receipts[1]?.receipt.status).toBe("applied");
    } finally {
      await runner!.stop();
      expect(runner!.scheduler.isRunning()).toBe(false);
    }
  });

  it("does not start dreaming in check containers or when disabled", async () => {
    const root = await makeTempDir("omega-serve-dream-disabled-");
    const checkRunner = await createServeMemoryDreaming({
      projectRoot: root,
      storePath: path.join(root, "serve.sqlite"),
      checkRun: true,
      options: { initialConfig: { enabled: true, cron: "0 3 * * *", idleAfterMs: 1_000 } }
    });
    expect(checkRunner).toBeUndefined();

    const offRunner = await createServeMemoryDreaming({
      projectRoot: root,
      storePath: path.join(root, "serve.sqlite"),
      checkRun: false,
      options: { enabled: false }
    });
    expect(offRunner).toBeUndefined();
  });

  it("starts DreamScheduler inside startAgentServer when --memory-store has a saved schedule and stops it on close()", async () => {
    const dir = await makeTempDir("omega-serve-dream-live-");
    const memoryFile = path.join(dir, "chat-memory.json");
    await seedFileMemory(memoryFile);
    await writeFile(
      `${memoryFile}.dream-schedule.json`,
      JSON.stringify(
        {
          protocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
          enabled: true,
          cron: "0 3 * * *",
          idleAfterMs: 60_000,
          maxCostUsd: 0.25,
          maxTokens: 25_000,
          updatedAt: "2026-12-10T10:00:00.000Z"
        },
        null,
        2
      ),
      "utf8"
    );

    let clockMs = Date.parse("2026-12-10T10:00:00.000Z");
    const completed: DreamReceipt[] = [];
    let handle: AgentServerHandle | undefined;
    try {
      handle = await startAgentServer({
        projectPath: STUDIO_FIXTURE,
        port: 0,
        token: mintServeToken(),
        storePath: path.join(dir, "serve.sqlite"),
        studio: false,
        projectMemoryStorePath: memoryFile,
        memoryDreaming: {
          pollIntervalMs: 25,
          now: () => new Date(clockMs).toISOString(),
          onDreamCompleted: ({ receipt }) => completed.push(receipt)
        }
      });

      expect(handle.memoryDreaming).toBeDefined();
      expect(handle.memoryDreaming!.scheduler.isRunning()).toBe(true);

      // Advance synthetic clock past idleAfterMs (60s) and let the live poll interval fire!
      clockMs += 65_000;
      const deadline = Date.now() + 5_000;
      while (completed.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      expect(completed.length).toBeGreaterThanOrEqual(1);
      expect(completed[0]?.status).toBe("applied");
      expect(completed[0]?.trigger).toBe("idle");

      const status = await handle.memoryDreaming!.status();
      expect(status.totalDreams).toBeGreaterThanOrEqual(1);
      expect(status.lastReceipt?.dreamId).toBe(completed[0]?.dreamId);
    } finally {
      await handle?.close();
      if (handle?.memoryDreaming !== undefined) {
        expect(handle.memoryDreaming.scheduler.isRunning()).toBe(false);
      }
    }
  }, 60_000);
});
