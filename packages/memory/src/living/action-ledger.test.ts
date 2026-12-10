import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import {
  ACTION_EPISODE_TAG,
  ActionEpisodeLedger,
  LivingTenantError,
  OMEGA_LIVING_ACTION_LEDGER_PROTOCOL,
  listActionEpisodes,
  recordActionEpisode,
  type LivingTenantBinding
} from "./action-ledger.js";

const TENANT_A: LivingTenantBinding = {
  orgId: "org-atlas",
  workspaceId: "ws-infra",
  agentId: "agent-deployer",
  ownerId: "dev-101",
  sessionId: "sess-01"
};

const TENANT_B: LivingTenantBinding = {
  orgId: "org-atlas",
  workspaceId: "ws-billing",
  agentId: "agent-billing",
  ownerId: "dev-202",
  sessionId: "sess-02"
};

describe("ActionEpisodeLedger", () => {
  it("records chronological episodes, redacts secrets, deduplicates, and supports cryptographic erasure", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const fakeSecret = "sk_live_" + "a1B2c3D4e5F6g7H8i9J0k1L2";

    let tick = 0;
    const now = () => `2026-12-01T10:00:0${tick++}.000Z`;
    const ledger = new ActionEpisodeLedger(store, TENANT_A, { now });

    const first = await ledger.recordEpisode({
      goal: "Migrate KestrelDB schema without downtime",
      actions: [
        {
          tool: "shell",
          argsSummary: `psql --token ${fakeSecret} -c "ALTER TABLE orders ADD COLUMN tier text"`,
          touchedFiles: ["migrations/042_tier.sql"],
          durationMs: 120,
          status: "error",
          errorMessage: `auth failed using ${fakeSecret}: lock timeout`
        },
        {
          tool: "shell",
          argsSummary: "pnpm db:migrate --lock-timeout=5s --online",
          touchedFiles: ["migrations/042_tier.sql"],
          durationMs: 410,
          status: "ok",
          outputSummary: "Migration 042 applied cleanly"
        }
      ],
      resolution: "Use pnpm db:migrate --lock-timeout=5s --online instead of raw psql",
      outcome: "success",
      tags: ["postgres", "migrations"]
    });

    expect(first.protocol).toBe(OMEGA_LIVING_ACTION_LEDGER_PROTOCOL);
    expect(first.deduplicated).toBe(false);
    expect(first.redactedFindingCount).toBeGreaterThanOrEqual(2);
    expect(first.record.kind).toBe("episodic");
    expect(first.record.tags).toContain(ACTION_EPISODE_TAG);
    expect(first.record.tags).toContain("error-recovery");
    // Secret must NEVER appear in stored record content or structured episode JSON
    expect(JSON.stringify(first.record)).not.toContain(fakeSecret);
    expect(JSON.stringify(first.episode)).not.toContain(fakeSecret);
    expect(first.episode.totalDurationMs).toBe(530);
    expect(first.episode.errors).toHaveLength(1);
    expect(first.episode.errors[0]?.recoveredByStepIndex).toBe(1);

    // Deduplication: re-recording identical trajectory returns deduplicated: true without creating a second record
    const duplicate = await ledger.recordEpisode({
      goal: "Migrate KestrelDB schema without downtime",
      actions: [
        {
          tool: "shell",
          argsSummary: `psql --token ${fakeSecret} -c "ALTER TABLE orders ADD COLUMN tier text"`,
          touchedFiles: ["migrations/042_tier.sql"],
          durationMs: 99,
          status: "error",
          errorMessage: `auth failed using ${fakeSecret}: lock timeout`
        },
        {
          tool: "shell",
          argsSummary: "pnpm db:migrate --lock-timeout=5s --online",
          touchedFiles: ["migrations/042_tier.sql"],
          durationMs: 300,
          status: "ok",
          outputSummary: "Migration 042 applied cleanly"
        }
      ],
      resolution: "Use pnpm db:migrate --lock-timeout=5s --online instead of raw psql",
      outcome: "success"
    });
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.record.id).toBe(first.record.id);

    // Tenant B must NEVER see Tenant A's episodes
    const tenantBEpisodes = await listActionEpisodes(store, TENANT_B);
    expect(tenantBEpisodes).toHaveLength(0);

    // Search finds the episode within Tenant A
    const searchHits = await ledger.searchEpisodes("KestrelDB migration lock-timeout");
    expect(searchHits.length).toBeGreaterThanOrEqual(1);
    expect(searchHits[0]?.episode.episodeId).toBe(first.episode.episodeId);

    // Cryptographic erasure removes episode and redacts audit content
    const erased = await ledger.eraseEpisode(first.episode.episodeId);
    expect(erased).toBe(true);
    expect(await ledger.listEpisodes()).toHaveLength(0);
  });

  it("enforces fail-closed tenancy and chronological ordering", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });

    // Missing all tenant IDs fails closed
    await expect(
      recordActionEpisode(store, {}, {
        goal: "Run check",
        actions: [{ tool: "bash", status: "ok" }],
        outcome: "success"
      })
    ).rejects.toThrow(LivingTenantError);

    // Out-of-order writes still list in strict chronological order by startedAt
    await recordActionEpisode(store, TENANT_A, {
      episodeId: "ep-second",
      goal: "Run integration tests",
      actions: [{ tool: "vitest", status: "ok", timestamp: "2026-12-01T12:00:00.000Z" }],
      outcome: "success",
      startedAt: "2026-12-01T12:00:00.000Z",
      finishedAt: "2026-12-01T12:01:00.000Z"
    });
    await recordActionEpisode(store, TENANT_A, {
      episodeId: "ep-first",
      goal: "Build workspace packages",
      actions: [{ tool: "pnpm", status: "ok", timestamp: "2026-12-01T09:00:00.000Z" }],
      outcome: "success",
      startedAt: "2026-12-01T09:00:00.000Z",
      finishedAt: "2026-12-01T09:00:30.000Z"
    });

    const listed = await listActionEpisodes(store, TENANT_A);
    expect(listed.map((e) => e.episodeId)).toEqual(["ep-first", "ep-second"]);
  });
});
