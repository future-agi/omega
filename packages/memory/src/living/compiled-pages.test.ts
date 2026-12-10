import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { recordActionEpisode, type LivingTenantBinding } from "./action-ledger.js";
import {
  compileEntityPage,
  compileEntityPages,
  exportCompiledPagesToMarkdown,
  importGBrainMarkdownDirectory,
  renderCompiledPageMarkdown,
  runMemoryDoctor
} from "./compiled-pages.js";
import { recordPlaybookOutcome } from "./outcome-feedback.js";
import { distillProceduralPlaybook, saveProceduralPlaybook } from "./skill-distiller.js";

const TENANT: LivingTenantBinding = {
  orgId: "org-atlas",
  workspaceId: "ws-knowledge",
  agentId: "agent-wiki",
  ownerId: "dev-101"
};

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Compiled Truth Entity Pages, Bidirectional Markdown Sync, and Memory Doctor", () => {
  it("compiles Compiled Truth (excluding superseded facts), [[wikilink]] backlinks, and chronological timelines at $0 LLM cost", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });

    const oldFact = await store.put({
      kind: "semantic",
      scope: "workspace",
      orgId: TENANT.orgId!,
      workspaceId: TENANT.workspaceId!,
      agentId: TENANT.agentId!,
      ownerId: TENANT.ownerId!,
      content: "KestrelAPI runs on port 3000 and connects to [[CobaltDB]].",
      tags: ["infra"],
      importance: 0.8
    });

    await store.put({
      kind: "semantic",
      scope: "workspace",
      orgId: TENANT.orgId!,
      workspaceId: TENANT.workspaceId!,
      agentId: TENANT.agentId!,
      ownerId: TENANT.ownerId!,
      content: "KestrelAPI now runs on port 8443 with TLS and connects to [[CobaltDB]].",
      tags: ["infra", "decision"],
      importance: 0.9,
      metadata: { supersedes: oldFact.id }
    });

    await store.put({
      kind: "semantic",
      scope: "workspace",
      orgId: TENANT.orgId!,
      workspaceId: TENANT.workspaceId!,
      agentId: TENANT.agentId!,
      ownerId: TENANT.ownerId!,
      content: "CobaltDB uses pgvector 0.8 with HNSW indexing for [[KestrelAPI]].",
      tags: ["database"],
      importance: 0.85
    });

    await recordActionEpisode(store, TENANT, {
      episodeId: "ep-kestrel-deploy",
      goal: "Verify KestrelAPI TLS healthcheck on port 8443",
      actions: [{ tool: "curl", argsSummary: "curl -k https://localhost:8443/health", status: "ok" }],
      resolution: "TLS healthcheck returned 200 OK",
      outcome: "success"
    });

    const pages = await compileEntityPages(store, TENANT);
    expect(pages.length).toBeGreaterThanOrEqual(2);

    const kestrel = await compileEntityPage(store, TENANT, "KestrelAPI");
    expect(kestrel).toBeDefined();
    // Compiled Truth MUST have the new port 8443 fact and EXCLUDE the superseded port 3000 fact!
    expect(kestrel!.compiledTruth.join("\n")).toContain("8443");
    expect(kestrel!.compiledTruth.join("\n")).not.toContain("port 3000");
    // Immutable Timeline preserves BOTH the superseded entry and the Action Episode!
    expect(kestrel!.timeline.some((t) => t.superseded && t.summary.includes("port 3000"))).toBe(true);
    expect(kestrel!.timeline.some((t) => t.entryKind === "episode")).toBe(true);
    // Outbound wikilink & backlink to CobaltDB exist
    expect(kestrel!.outboundLinks.some((l) => l.targetSlug === "cobaltdb")).toBe(true);
    expect(kestrel!.backlinks.some((l) => l.targetSlug === "cobaltdb")).toBe(true);

    const md = renderCompiledPageMarkdown(kestrel!);
    expect(md).toContain("## Compiled Truth");
    expect(md).toContain("## Connections");
    expect(md).toContain("## Timeline");
    expect(md).toContain("[[cobaltdb|");

    // Export to Git-friendly Markdown directory and verify INDEX.md + OMEGA-MEMORY.md
    const exportDir = await mkdtemp(path.join(os.tmpdir(), "omega-export-"));
    tempDirs.push(exportDir);
    const exported = await exportCompiledPagesToMarkdown(store, TENANT, exportDir);
    expect(exported.exportedPages).toBeGreaterThanOrEqual(2);
    const indexMd = await readFile(exported.indexPath, "utf8");
    expect(indexMd).toContain("KestrelAPI");
    const briefMd = await readFile(exported.briefPath, "utf8");
    expect(briefMd).toContain("# OMEGA-MEMORY.md");
  });

  it("imports real garrytan/gbrain Markdown directories (pages, Timeline, skills/*.md, RESOLVER.md) while redacting secrets", async () => {
    const gbrainDir = await mkdtemp(path.join(os.tmpdir(), "omega-gbrain-in-"));
    tempDirs.push(gbrainDir);
    await mkdir(path.join(gbrainDir, "projects"), { recursive: true });
    await mkdir(path.join(gbrainDir, "skills"), { recursive: true });

    const leakedKey = "sk_live_" + "9876543210abcdef98765432";

    await writeFile(
      path.join(gbrainDir, "projects", "kestrel.md"),
      [
        "---",
        "title: Kestrel Engine",
        "type: project",
        "aliases: [kestrel-core, kestrel]",
        "tags: [rust, backend]",
        "---",
        "# Kestrel Engine",
        "",
        "## Compiled Truth",
        `Kestrel Engine streams telemetry to [[MercuryBus]] with token ${leakedKey}.`,
        "",
        "## Timeline",
        "- **2026-10-12**: Launched v1 streaming pipeline.",
        "- **2026-11-18**: Cut p99 latency from 80ms to 14ms."
      ].join("\n"),
      "utf8"
    );

    await writeFile(
      path.join(gbrainDir, "skills", "deploy-kestrel.md"),
      [
        "---",
        "title: Deploy Kestrel",
        "tags: [deploy]",
        "---",
        "# Deploy Kestrel",
        "1. Run cargo test --release",
        "2. Apply canary rollout manifest"
      ].join("\n"),
      "utf8"
    );

    await writeFile(
      path.join(gbrainDir, "RESOLVER.md"),
      [
        "# Resolver",
        "| Pattern | Target |",
        "| --- | --- |",
        "| streaming latency | [[kestrel]] |"
      ].join("\n"),
      "utf8"
    );

    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const imported = await importGBrainMarkdownDirectory(store, TENANT, gbrainDir);
    expect(imported.importedPages).toBe(1);
    expect(imported.importedTimelineEntries).toBe(2);
    expect(imported.importedSkills).toBe(1);
    expect(imported.resolverRules).toEqual([{ pattern: "streaming latency", target: "[[kestrel]]" }]);
    expect(imported.redactedFindingCount).toBeGreaterThanOrEqual(1);

    // Zero raw secrets persisted!
    const all = await store.list(undefined, { identity: { orgId: TENANT.orgId!, workspaceId: TENANT.workspaceId! } });
    expect(JSON.stringify(all)).not.toContain(leakedKey);
  });

  it("runMemoryDoctor detects broken wikilinks, expired lessons, low-utility playbooks, missing provenance and safely auto-fixes", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const now = () => "2026-12-04T00:00:00.000Z";

    // Broken wikilink pointing to non-existent [[GhostService]]
    await store.put({
      kind: "semantic",
      scope: "workspace",
      orgId: TENANT.orgId!,
      workspaceId: TENANT.workspaceId!,
      agentId: TENANT.agentId!,
      ownerId: TENANT.ownerId!,
      content: "RouterService forwards retries to [[GhostService]].",
      tags: ["routing"],
      importance: 0.7
    });

    // Expired operational lesson
    await store.put({
      kind: "episodic",
      scope: "workspace",
      orgId: TENANT.orgId!,
      workspaceId: TENANT.workspaceId!,
      agentId: TENANT.agentId!,
      ownerId: TENANT.ownerId!,
      content: "Temporary freeze window active until Nov 2026.",
      tags: ["ops"],
      importance: 0.5,
      metadata: { expiresAt: "2026-11-01T00:00:00.000Z" }
    });

    // Playbook with missing provenance & repeated failures
    const ep = await recordActionEpisode(store, TENANT, {
      episodeId: "ep-flaky",
      goal: "Restart flaky cache node",
      actions: [{ tool: "shell", argsSummary: "redis-cli flushall", status: "ok" }],
      outcome: "success"
    });
    const pb = distillProceduralPlaybook([ep.episode], { slug: "flaky-cache-restart" })!;
    const savedPb = await saveProceduralPlaybook(store, TENANT, { ...pb, provenanceEpisodeIds: [] });
    await recordPlaybookOutcome(store, TENANT, { recordId: savedPb.record.id, outcome: "failed" }, { now });
    await recordPlaybookOutcome(store, TENANT, { recordId: savedPb.record.id, outcome: "failed" }, { now });

    const audit = await runMemoryDoctor(store, TENANT, { autoFix: false, now });
    expect(audit.healthy).toBe(false);
    expect(audit.countsByKind.broken_wikilink).toBeGreaterThanOrEqual(1);
    expect(audit.countsByKind.expired_operational_lesson).toBe(1);
    expect(audit.countsByKind.low_utility_playbook).toBe(1);
    expect(audit.countsByKind.missing_provenance).toBe(1);
    expect(audit.score).toBeLessThan(100);

    // Run autoFix and verify broken wikilink stub + expired lesson prune executed cleanly!
    const fixed = await runMemoryDoctor(store, TENANT, { autoFix: true, now });
    expect(fixed.remediated.some((r) => r.kind === "broken_wikilink")).toBe(true);
    expect(fixed.remediated.some((r) => r.kind === "expired_operational_lesson")).toBe(true);

    // Re-running audit shows 0 broken wikilinks and 0 expired lessons!
    const afterFix = await runMemoryDoctor(store, TENANT, { autoFix: false, now });
    expect(afterFix.countsByKind.broken_wikilink).toBe(0);
    expect(afterFix.countsByKind.expired_operational_lesson).toBe(0);
  });
});
