import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { recordActionEpisode, type LivingTenantBinding } from "./action-ledger.js";
import {
  compileEntityPage,
  compileEntityPages,
  exportCompiledPagesToMarkdown,
  extractWikilinks,
  importGBrainMarkdownDirectory,
  parseGBrainMarkdown,
  parseResolverMarkdown,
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
  it("keeps records of one time, such as the parts of a document, in the order they were saved", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    // A page finds a name in small letters in a later pass than the name itself.
    const contents = Array.from({ length: 12 }, (_, index) => `${index % 3 === 0 ? "First kestrelapi" : "KestrelAPI"} step ${index + 1} of twelve.`);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-03-01T10:00:00.000Z") });
    const ids: string[] = [];
    try {
      for (const content of contents)
        ids.push((await store.put({ kind: "semantic", scope: "workspace", ...TENANT, content, tags: [], importance: 0.5 })).id);
    } finally {
      vi.useRealTimers();
    }
    const page = await compileEntityPage(store, TENANT, "KestrelAPI");
    expect(page?.timeline.map((entry) => entry.summary)).toEqual(contents);
    expect(page?.compiledTruth).toEqual(contents);
    expect(page?.sourceRecordIds).toEqual(ids);
  });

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

/** The best time of `run` for a short text and for one eight times as long: it grows with the length, not with its square. */
async function expectGrowthWithLength(run: (size: number) => unknown, size: number): Promise<void> {
  const time = async (length: number): Promise<number> => {
    const started = performance.now();
    await run(length);
    return performance.now() - started;
  };
  const short = Math.min(await time(size), await time(size), await time(size));
  // Another process can slow one try down; the growth has to show in one of three.
  let long = await time(size * 8);
  for (let tries = 1; tries < 3 && long >= short * 16 + 50; tries += 1) long = Math.min(long, await time(size * 8));
  expect(long).toBeLessThan(short * 16 + 50);
}

describe("reading Markdown pages", () => {
  const tempDir = async (): Promise<string> => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "omega-pages-"));
    tempDirs.push(dir);
    return dir;
  };

  /** The pages compiled from one stored note with this text. */
  const entitySlugs = async (content: string): Promise<string[]> => {
    const store = new InMemoryMemoryStore();
    await store.put({
      kind: "semantic",
      scope: "workspace",
      orgId: TENANT.orgId!,
      workspaceId: TENANT.workspaceId!,
      agentId: TENANT.agentId!,
      ownerId: TENANT.ownerId!,
      content,
      tags: [],
      importance: 0.5
    });
    return (await compileEntityPages(store, TENANT)).map((page) => page.slug).sort();
  };

  it("keeps the dates of exported pages when they are imported again", async () => {
    const source = await tempDir();
    await writeFile(
      path.join(source, "acme.md"),
      "---\ntitle: Acme\ntype: company\n---\n## Compiled Truth\n[[Acme]] uses [[Postgres]].\n\n## Timeline\n- 2024-03-05T10:20:30Z: [[Acme]] moved to [[Postgres]].\n- 2024-04-06: [[Acme]] opened an office.\n",
      "utf8"
    );
    const now = () => "2026-05-05T00:00:00.000Z";
    const first = new InMemoryMemoryStore();
    await importGBrainMarkdownDirectory(first, TENANT, source, { now });
    const exported = await tempDir();
    await exportCompiledPagesToMarkdown(first, TENANT, exported);
    const second = new InMemoryMemoryStore();
    await importGBrainMarkdownDirectory(second, TENANT, exported, { now });

    const dates = (await second.list())
      .filter((record) => record.kind === "episodic")
      .map((record) => (record.metadata as { source?: { timestamp?: string } } | undefined)?.source?.timestamp?.slice(0, 10));
    expect(dates).toContain("2024-03-05");
    expect(dates).toContain("2024-04-06");
  });

  it.each([
    ["**2024-03-05T10:20:30** (fact): moved", "2024-03-05T10:20", "30** (fact): moved"],
    ["2026-01-02T10:00:30Z did it", "2026-01-02T10:00", "30Z did it"],
    ["2026-01-02T10:00:30Z: did it", "2026-01-02T10:00:30Z", "did it"],
    ["2026-01-02T10:00-05:30 did", "2026-01-02T10:00", "05:30 did"],
    ["**2026-01-02** -  did it", "2026-01-02", "did it"]
  ])("reads the date of the timeline line %s", (line, date, text) => {
    expect(parseGBrainMarkdown(`## Timeline\n- ${line}`).timelineEntries).toEqual([{ date, text }]);
  });

  it("keeps the text below an empty heading", () => {
    expect(parseGBrainMarkdown("intro\n##\n## Compiled Truth\nthe truth").compiledTruth).toBe("the truth");
    expect(parseGBrainMarkdown("intro\n##  \nCompiled Truth\nthe truth").compiledTruth).toBe("the truth");
    expect(parseGBrainMarkdown("intro\r## Compiled Truth\rthe truth").compiledTruth).toBe("the truth");
    expect(parseGBrainMarkdown("## Summary\nthe truth\n##  ").compiledTruth).toBe("the truth");
    expect(parseGBrainMarkdown("##   \n\nTimeline\n- 2026-01-02: did").timelineEntries).toEqual([{ date: "2026-01-02", text: "did" }]);
  });

  it("reads list items without their quote marks", () => {
    const page = parseGBrainMarkdown("---\naliases: [ \"Acme Corp\" , 'A''B', \"\", a \" b ]\ntags:\n  - \"one\"\n  -two\n---\n");
    expect(page.aliases).toEqual(["Acme Corp", "A''B", 'a " b']);
    expect(page.tags).toEqual(["one", "two"]);
  });

  it("takes a blank link for no page, and out of the text the entities are read from", async () => {
    expect(extractWikilinks("[[ ]] [[ #[[b]] [[ |[[c]] [[d]")).toEqual([]);
    expect(extractWikilinks("[[a#part|A]] [[#[[b]] [[c|]] [[a]] [[d]e]] [[f|g]")).toEqual([
      { rawTarget: "a", slug: "a", display: "A" },
      { rawTarget: "b", slug: "b", display: "b" }
    ]);
    expect(await entitySlugs("Alice[[ ]]Bob uses Postgres")).toEqual(["alice-bob", "postgres"]);
  });

  it.each([
    ["short", ""],
    ["long", " and so on".repeat(150)]
  ])("takes the links out of a %s text and leaves unfinished ones in it", async (_length, rest) => {
    expect(await entitySlugs(`Alice[[c [[d]]Bob uses Postgres${rest}`)).toEqual(["alice-bob", "postgres"]);
    expect(await entitySlugs(`Alice [[Carol Smith uses Redis] and [[x]]Bob uses Postgres${rest} [[ [[`)).toEqual([
      "alice",
      "bob",
      "carol-smith",
      "postgres",
      "redis"
    ]);
  });

  it.each([
    "Alice[[ ]]Bob uses Postgres",
    "Alice[[#Redis]]Bob uses Postgres",
    "Alice[[Redis#]]Bob uses Postgres",
    "Alice[[Redis#|Kafka]]Bob uses Postgres",
    "Alice[[Redis|]]Bob uses Postgres",
    "Alice[[Redis#part|Kafka|x]]Bob uses Postgres",
    "Alice[[|[[Redis]]Bob uses Postgres",
    "Alice[[#[[Redis#|[[Kafka]]]Bob uses Postgres",
    "Alice[[Redis]Bob]] uses Postgres"
  ])("takes the same links out of a long text as out of a short one: %s", async (text) => {
    const slugs = await entitySlugs(text);
    expect(slugs).toContain("postgres");
    expect(await entitySlugs(`${text}${" and so on".repeat(150)}`)).toEqual(slugs);
  });

  it("takes the links out of a long text in time that grows with its length", async () => {
    await expectGrowthWithLength(async (size) => {
      expect(await entitySlugs(`Alice uses Postgres. ${"[[".repeat(size)}x] and more`)).toContain("postgres");
    }, 1_500);
  }, 30_000);

  it("reads resolver arrows with blanks and line breaks around them", () => {
    expect(parseResolverMarkdown("- a  -> b\n* c => d -> e\n-  ->->f")).toEqual([
      { pattern: "a", target: "b" },
      { pattern: "c", target: "d -> e" },
      { pattern: "->", target: "f" }
    ]);
    expect(parseResolverMarkdown("- \r->a")).toEqual([]);
  });

  it.each([
    ["front matter value", 3_000, (size: number) => `---\nkey: ${" ".repeat(size)}x\u2028y\n---\n# Page`],
    ["front matter list", 8_000, (size: number) => `---\naliases: [a${" ".repeat(size)}b]\n---\n# Page`],
    ["heading", 4_000, (size: number) => `## a${" ".repeat(size)}b\ntext`],
    ["timeline line", 3_000, (size: number) => `## Timeline\n- 2026-01-02: ${" ".repeat(size)}x\u2028y`],
    ["run of unfinished links", 3_000, (size: number) => `${"[[".repeat(size)}x`]
  ])("reads a long %s in time that grows with its length", async (_name, size, text) => {
    await expectGrowthWithLength((length) => parseGBrainMarkdown(text(length)), size);
  }, 30_000);
});
