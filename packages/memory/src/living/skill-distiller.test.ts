import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { recordActionEpisode, type LivingTenantBinding } from "./action-ledger.js";
import {
  distillProceduralPlaybook,
  listProceduralPlaybooks,
  parsePlaybookSkillMarkdown,
  renderPlaybookAsSkillMarkdown,
  saveProceduralPlaybook
} from "./skill-distiller.js";

const TENANT: LivingTenantBinding = {
  orgId: "org-atlas",
  workspaceId: "ws-compiler",
  agentId: "agent-ts",
  ownerId: "dev-101"
};

describe("Procedural Playbook & SKILL.md Distiller", () => {
  it("distills error->recovery trajectories into ProceduralPlaybook with AVOID pitfalls and valid SKILL.md", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });

    const epRes = await recordActionEpisode(store, TENANT, {
      episodeId: "ep-nodenext-1",
      goal: "Fix ESM TypeScript build errors in NodeNext package",
      environmentContext: "tsconfig uses moduleResolution: NodeNext",
      actions: [
        {
          tool: "edit_file",
          argsSummary: 'import { x } from "./utils" without .js extension',
          touchedFiles: ["src/handler.ts"],
          status: "error",
          errorMessage: "TS2835: Relative import paths need explicit file extensions in ECMAScript imports"
        },
        {
          tool: "edit_file",
          argsSummary: 'import { x } from "./utils.js" with explicit .js extension',
          touchedFiles: ["src/handler.ts"],
          status: "ok"
        },
        {
          tool: "run_command",
          argsSummary: "pnpm typecheck && pnpm test",
          status: "ok",
          outputSummary: "0 errors, all tests pass"
        }
      ],
      resolution: "Always append .js extensions to relative TypeScript imports under NodeNext",
      outcome: "success",
      tags: ["typescript", "nodenext"]
    });

    const playbook = distillProceduralPlaybook([epRes.episode], {
      now: () => "2026-12-01T15:00:00.000Z"
    });
    expect(playbook).toBeDefined();
    expect(playbook!.pitfallsToAvoid.length).toBeGreaterThanOrEqual(1);
    expect(playbook!.pitfallsToAvoid[0]).toContain("AVOID");
    expect(playbook!.pitfallsToAvoid[0]).toContain("TS2835");
    expect(playbook!.verificationChecks.some((c) => c.includes("typecheck"))).toBe(true);
    expect(playbook!.provenanceEpisodeIds).toEqual(["ep-nodenext-1"]);

    // Persist with structural fingerprint deduplication + provenance merge
    const saved1 = await saveProceduralPlaybook(store, TENANT, playbook!, {
      now: () => "2026-12-01T15:00:00.000Z"
    });
    expect(saved1.deduplicated).toBe(false);
    expect(saved1.record.kind).toBe("procedural");

    const saved2 = await saveProceduralPlaybook(store, TENANT, {
      ...playbook!,
      provenanceEpisodeIds: ["ep-nodenext-2"]
    });
    expect(saved2.deduplicated).toBe(true);
    expect(saved2.mergedProvenance).toBe(true);
    expect(saved2.playbook.provenanceEpisodeIds).toEqual(["ep-nodenext-1", "ep-nodenext-2"]);

    const listed = await listProceduralPlaybooks(store, TENANT);
    expect(listed).toHaveLength(1);

    // Export SKILL.md compatible with learned-skills-loader / skill-files.ts
    const skillMd = renderPlaybookAsSkillMarkdown(saved2.playbook);
    expect(skillMd).not.toMatch(/^(?:allowed-tools|tools|permissions|approval|network|shell):/mu);
    const parsed = parsePlaybookSkillMarkdown(skillMd);
    expect(parsed.name).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
    expect(parsed.description.length).toBeGreaterThan(5);
    expect(parsed.body).toContain("## Verified Steps");
    expect(parsed.body).toContain("## Pitfalls to Avoid");
    expect(parsed.body).toContain("## Verification Checks");
    expect(parsed.body).toContain("ep-nodenext-1");
  });

  it("skips low-scoring unrecovered failures without distorting procedural memory", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const ep = await recordActionEpisode(store, TENANT, {
      goal: "Unresolved crash attempt",
      actions: [{ tool: "shell", status: "error", errorMessage: "segfault" }],
      outcome: "failure",
      outcomeScore: 0.05
    });
    const playbook = distillProceduralPlaybook([ep.episode]);
    expect(playbook).toBeUndefined();
  });
});
