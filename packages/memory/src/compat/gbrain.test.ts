import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LivingTenantBinding } from "../living/action-ledger.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { GBrainCompat } from "./gbrain.js";

const TENANT_A: LivingTenantBinding = {
  orgId: "org-atlas",
  workspaceId: "ws-brain-a",
  agentId: "agent-brain",
  ownerId: "dev-101"
};

const TENANT_B: LivingTenantBinding = {
  orgId: "org-atlas",
  workspaceId: "ws-brain-b",
  agentId: "agent-brain",
  ownerId: "dev-202"
};

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("GBrainCompat (1-Command Drop-In garrytan/gbrain Migration & Compat)", () => {
  it("supports init -> sync(markdown dir) -> hybrid RRF query -> doctor -> exportMarkdown with strict tenant isolation", async () => {
    const inDir = await mkdtemp(path.join(os.tmpdir(), "gbrain-compat-in-"));
    const outDir = await mkdtemp(path.join(os.tmpdir(), "gbrain-compat-out-"));
    tempDirs.push(inDir, outDir);

    await mkdir(path.join(inDir, "systems"), { recursive: true });
    await mkdir(path.join(inDir, "skills"), { recursive: true });

    await writeFile(
      path.join(inDir, "systems", "meridian-gateway.md"),
      [
        "---",
        "title: Meridian Gateway",
        "type: system",
        "aliases: [meridian, edge-proxy]",
        "tags: [gateway, routing]",
        "---",
        "# Meridian Gateway",
        "",
        "## Compiled Truth",
        "Meridian Gateway routes inference traffic to [[CobaltCluster]] using zero-markup BYOK keys.",
        "",
        "## Timeline",
        "- **2026-09-01**: Deployed edge routing layer.",
        "- **2026-11-20**: Added streaming SSE fallback to [[CobaltCluster]]."
      ].join("\n"),
      "utf8"
    );

    await writeFile(
      path.join(inDir, "systems", "cobalt-cluster.md"),
      [
        "---",
        "title: CobaltCluster",
        "type: system",
        "tags: [gpu, inference]",
        "---",
        "# CobaltCluster",
        "",
        "## Compiled Truth",
        "CobaltCluster serves low-latency inference behind [[meridian-gateway]].",
        "",
        "## Timeline",
        "- **2026-10-05**: Scaled to 16 H200 nodes."
      ].join("\n"),
      "utf8"
    );

    await writeFile(
      path.join(inDir, "RESOLVER.md"),
      [
        "# Resolver",
        "- edge traffic routing -> [[meridian-gateway]]"
      ].join("\n"),
      "utf8"
    );

    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const brainA = new GBrainCompat(store, { tenant: TENANT_A, brainName: "atlas-brain" });
    const brainB = new GBrainCompat(store, { tenant: TENANT_B, brainName: "isolated-brain" });

    const initRes = await brainA.init();
    expect(initRes.brainName).toBe("atlas-brain");

    const syncRes = await brainA.sync(inDir);
    expect(syncRes.importedPages).toBe(2);
    expect(syncRes.importedTimelineEntries).toBe(3);
    expect(syncRes.resolverRules).toHaveLength(1);

    // Hybrid BM25 + Store + Graph + Resolver RRF query
    const queryRes = await brainA.query("edge traffic routing Meridian Gateway");
    expect(queryRes.hits.length).toBeGreaterThanOrEqual(1);
    expect(queryRes.hits[0]!.slug).toBe("meridian-gateway");
    expect(queryRes.hits[0]!.legsMatched.length).toBeGreaterThanOrEqual(2);
    expect(queryRes.matchedResolverRules).toHaveLength(1);

    // Tenant B sees ZERO pages from Tenant A!
    const queryB = await brainB.query("Meridian Gateway CobaltCluster");
    expect(queryB.hits).toHaveLength(0);

    // Doctor audits health cleanly
    const doctorRes = await brainA.doctor();
    expect(doctorRes.totalCompiledPages).toBeGreaterThanOrEqual(2);

    // Bidirectional Git-friendly Markdown export
    const exportRes = await brainA.exportMarkdown(outDir);
    expect(exportRes.exportedPages).toBeGreaterThanOrEqual(2);
    const indexContent = await readFile(exportRes.indexPath, "utf8");
    expect(indexContent).toContain("Meridian Gateway");
  });
});
