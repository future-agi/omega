import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createRepoSkillConsolidator,
  FileRepoPlaybookStore,
  renderCompactRepoBriefing,
  type RepoEpisodeReceipt,
} from "./repo-skill-consolidator.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_TS = 1_750_000_000_000;

function makeEpisode(
  overrides: Partial<RepoEpisodeReceipt> & { episodeId: string },
): RepoEpisodeReceipt {
  return {
    repoRoot: "/repo/omega",
    timestamp: BASE_TS,
    touchedFiles: [],
    commands: [],
    succeeded: true,
    ...overrides,
  };
}

describe("RepoSkillConsolidator — CLS dreaming repo-memory consolidation", () => {
  it("promotes verified build/test commands after >= minConfirmations and demotes/prunes contradicted commands", () => {
    const consolidator = createRepoSkillConsolidator({
      minConfirmations: 2,
      pruneAfterConsecutiveFailures: 2,
    });

    const playbook = consolidator.consolidate([
      makeEpisode({
        episodeId: "ep-1",
        timestamp: BASE_TS,
        commands: [
          { command: "pnpm --filter @omega/memory test", exitCode: 0, durationMs: 1200 },
          { command: "npm test", exitCode: 0 },
        ],
      }),
      makeEpisode({
        episodeId: "ep-2",
        timestamp: BASE_TS + DAY_MS,
        commands: [
          { command: "pnpm --filter @omega/memory test", exitCode: 0, durationMs: 1400 },
          { command: "npm test", exitCode: 0 },
          { command: "pnpm run lint", exitCode: 0 },
        ],
      }),
      // Now `npm test` breaks twice consecutively -> demoted & pruned!
      makeEpisode({
        episodeId: "ep-3",
        timestamp: BASE_TS + 2 * DAY_MS,
        commands: [{ command: "npm test", exitCode: 1 }],
      }),
      makeEpisode({
        episodeId: "ep-4",
        timestamp: BASE_TS + 3 * DAY_MS,
        commands: [{ command: "npm test", exitCode: 1 }],
      }),
    ]);

    const memTest = playbook.commands.find((c) => c.command === "pnpm --filter @omega/memory test");
    const lint = playbook.commands.find((c) => c.command === "pnpm run lint");
    const brokenNpm = playbook.commands.find((c) => c.command === "npm test");

    expect(memTest?.promoted).toBe(true);
    expect(memTest?.category).toBe("test");
    expect(memTest?.passCount).toBe(2);
    expect(memTest?.avgDurationMs).toBe(1300);

    // Only 1 confirmation -> not yet promoted
    expect(lint?.promoted).toBe(false);
    expect(lint?.category).toBe("lint");

    // Pruned after 2 consecutive failures
    expect(brokenNpm).toBeUndefined();
  });

  it("orders commands using Ebbinghaus recency-frequency decay so fresh spaced confirmations outrank stale ones", () => {
    const consolidator = createRepoSkillConsolidator({
      minConfirmations: 2,
      halfLifeMs: 7 * DAY_MS,
    });

    const playbook = consolidator.consolidate([
      makeEpisode({
        episodeId: "old-1",
        timestamp: BASE_TS,
        commands: [{ command: "pnpm old-test", exitCode: 0 }],
      }),
      makeEpisode({
        episodeId: "old-2",
        timestamp: BASE_TS + DAY_MS,
        commands: [{ command: "pnpm old-test", exitCode: 0 }],
      }),
      makeEpisode({
        episodeId: "fresh-1",
        timestamp: BASE_TS + 28 * DAY_MS,
        commands: [{ command: "pnpm fresh-test", exitCode: 0 }],
      }),
      makeEpisode({
        episodeId: "fresh-2",
        timestamp: BASE_TS + 29 * DAY_MS,
        commands: [{ command: "pnpm fresh-test", exitCode: 0 }],
      }),
    ]);

    expect(playbook.commands[0]?.command).toBe("pnpm fresh-test");
    expect(playbook.commands[1]?.command).toBe("pnpm old-test");
    expect((playbook.commands[0]?.strength ?? 0) > (playbook.commands[1]?.strength ?? 0)).toBe(
      true,
    );
  });

  it("invalidates stale promoted commands when lockfileHash changes", () => {
    const consolidator = createRepoSkillConsolidator({ minConfirmations: 2 });

    const v1 = consolidator.consolidate([
      makeEpisode({
        episodeId: "ep-1",
        timestamp: BASE_TS,
        lockfileHash: "lock-v1",
        commands: [{ command: "pnpm build", exitCode: 0 }],
      }),
      makeEpisode({
        episodeId: "ep-2",
        timestamp: BASE_TS + 1000,
        lockfileHash: "lock-v1",
        commands: [{ command: "pnpm build", exitCode: 0 }],
      }),
    ]);
    expect(v1.commands[0]?.promoted).toBe(true);

    const v2 = consolidator.consolidate(
      [
        makeEpisode({
          episodeId: "ep-3",
          timestamp: BASE_TS + 2000,
          lockfileHash: "lock-v2",
          commands: [],
        }),
      ],
      v1,
    );
    expect(v2.lockfileHash).toBe("lock-v2");
    expect(v2.commands[0]?.promoted).toBe(false);
  });

  it("detects fragile hot-spot file regions, recurring root causes, and proven capability affinities", () => {
    const consolidator = createRepoSkillConsolidator({ minConfirmations: 2 });

    const playbook = consolidator.consolidate([
      makeEpisode({
        episodeId: "ep-1",
        timestamp: BASE_TS,
        touchedFiles: ["src/auth.ts", "src/utils.ts"],
        failureInvariants: [
          { pattern: "token_expiry", file: "src/auth.ts", rootCause: "clock skew breaks JWT test" },
        ],
        capabilityOutcomes: [
          {
            capability: "browser_automation",
            toolOrProvider: "omega-browser",
            domain: "browser",
            succeeded: true,
          },
        ],
        succeeded: false,
      }),
      makeEpisode({
        episodeId: "ep-2",
        timestamp: BASE_TS + 1000,
        touchedFiles: ["src/auth.ts"],
        failureInvariants: [
          { pattern: "token_expiry", file: "src/auth.ts", rootCause: "clock skew breaks JWT test" },
        ],
        capabilityOutcomes: [
          {
            capability: "browser_automation",
            toolOrProvider: "omega-browser",
            domain: "browser",
            succeeded: true,
          },
        ],
        succeeded: false,
      }),
      makeEpisode({
        episodeId: "ep-3",
        timestamp: BASE_TS + 2000,
        touchedFiles: ["src/utils.ts"],
        succeeded: true,
      }),
    ]);

    const authRegion = playbook.fragileRegions.find((r) => r.file === "src/auth.ts");
    expect(authRegion?.failureCount).toBe(2);
    expect(authRegion?.failureRate).toBe(1);
    expect(authRegion?.recurringRootCauses).toEqual(["clock skew breaks JWT test"]);

    expect(playbook.capabilityAffinities[0]).toMatchObject({
      capability: "browser_automation",
      toolOrProvider: "omega-browser",
      successCount: 2,
    });
  });

  it("renders a compact system-prompt briefing strictly bounded to <= maxChars", () => {
    const consolidator = createRepoSkillConsolidator({ minConfirmations: 1 });
    const playbook = consolidator.consolidate([
      makeEpisode({
        episodeId: "ep-1",
        timestamp: BASE_TS,
        touchedFiles: ["packages/core/src/runtime.ts"],
        commands: [
          { command: "pnpm --filter @omega/core build", exitCode: 0 },
          { command: "pnpm --filter @omega/core exec vitest run", exitCode: 0 },
        ],
        failureInvariants: [
          {
            pattern: "c26",
            file: "packages/core/src/runtime.ts",
            rootCause: "update c26 hash after editing core ts files",
          },
        ],
        capabilityOutcomes: [
          { capability: "sql_query", toolOrProvider: "postgres-mcp", succeeded: true },
        ],
        succeeded: false,
      }),
      makeEpisode({
        episodeId: "ep-2",
        timestamp: BASE_TS + 1000,
        touchedFiles: ["packages/core/src/runtime.ts"],
        succeeded: false,
      }),
    ]);

    const fullBriefing = renderCompactRepoBriefing(playbook, { maxChars: 1200 });
    expect(fullBriefing).toContain("[Repo Playbook: omega | episodes=2]");
    expect(fullBriefing).toContain("pnpm --filter @omega/core build");
    expect(fullBriefing).toContain("packages/core/src/runtime.ts");
    expect(fullBriefing).toContain("sql_query -> postgres-mcp");
    expect(fullBriefing.length).toBeLessThanOrEqual(1200);

    const tightBriefing = renderCompactRepoBriefing(playbook, { maxChars: 120 });
    expect(tightBriefing.length).toBeLessThanOrEqual(120);
    expect(tightBriefing.endsWith("...")).toBe(true);
  });

  it("persists atomically to disk, reloads cleanly, and fails soft on corrupt JSON", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-repo-playbook-"));
    try {
      const store = new FileRepoPlaybookStore(dir);
      const consolidator = createRepoSkillConsolidator({ store, minConfirmations: 1 });

      await consolidator.ingest(
        makeEpisode({
          episodeId: "ep-1",
          timestamp: BASE_TS,
          commands: [{ command: "pnpm test", exitCode: 0 }],
        }),
      );

      const reloaded = await consolidator.load("/repo/omega");
      expect(reloaded?.episodeCount).toBe(1);
      expect(reloaded?.commands[0]?.command).toBe("pnpm test");

      // Corrupt the JSON file -> must fail soft and return undefined without throwing!
      await writeFile(store.path, "{not valid json!!!", "utf8");
      const corrupted = await consolidator.load("/repo/omega");
      expect(corrupted).toBeUndefined();

      // Next ingest cleanly overwrites the corrupt file atomically
      const recovered = await consolidator.ingest(
        makeEpisode({
          episodeId: "ep-2",
          timestamp: BASE_TS + 5000,
          commands: [{ command: "pnpm build", exitCode: 0 }],
        }),
      );
      expect(recovered.episodeCount).toBe(1);
      expect(recovered.commands[0]?.command).toBe("pnpm build");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
