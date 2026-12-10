import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  createCapabilityPackInstallPlan,
  readCapabilityPackFromDirectory,
  registerCapabilityPackSkills
} from "./capability-packs.js";
import { runAgent } from "./framework.js";
import { SkillRegistry } from "./skills.js";
import { createVertexGeminiProvider } from "./vertex-auth.js";
import { requireVertexCredentialsPath } from "./vertex-credentials.js";

/**
 * A skill pack read from disk, given to a REAL model. The docs example (`skills/minimal.ts`) runs
 * the same pack against a recorded reply; only a live model shows the skill's text changes what the
 * model does. The refund rule in the pack is specific (after 30 days, offer store credit, and quote
 * the order id), so an answer that follows it came from the skill, and the run without the skill is
 * the control.
 *
 *   OMEGA_LIVE_VERTEX=1 OMEGA_VERTEX_CREDS=/path/to/service-account.json \
 *     pnpm --filter @omega/core exec vitest run src/skills-pack.live.test.ts
 *
 * Two model calls to gemini-3.5-flash on Vertex AI. Skipped by name without OMEGA_LIVE_VERTEX=1.
 */

const LIVE = process.env.OMEGA_LIVE_VERTEX === "1";
const PACK = fileURLToPath(new URL("../../../examples/docs/integrations/tools/it1/skills/skill-pack", import.meta.url));
const QUESTION = "Order A-17 arrived 40 days ago. Can I get my money back?";

function vertex() {
  const key = JSON.parse(readFileSync(requireVertexCredentialsPath(process.env), "utf8")) as { project_id: string };
  return createVertexGeminiProvider({
    serviceAccount: key as never,
    project: process.env.GOOGLE_CLOUD_PROJECT ?? key.project_id,
    location: "global",
    model: "gemini-3.5-flash",
    reasoningEffort: ""
  });
}

describe.skipIf(!LIVE)("a SKILL.md pack from disk, on gemini-3.5-flash (real model)", () => {
  it("the model follows the skill's refund rule only when the agent names the skill", async () => {
    const pack = await readCapabilityPackFromDirectory({ root: PACK, trustedLocal: true });
    expect(pack.skills.map((s) => s.manifest.name).sort()).toEqual(["local.escalations", "local.refunds"].sort());
    const plan = createCapabilityPackInstallPlan(
      pack,
      { permissionDiffReviewed: true, memorySeedDiffReviewed: true },
      { trustLocalSources: true, requirePinnedSource: false, requireDoctorPass: false, requireEvalPass: false, requireRollbackRef: false }
    );
    const skills = registerCapabilityPackSkills(new SkillRegistry(), pack, plan);
    const provider = vertex();
    const ask = (named: string[]) =>
      runAgent(
        { name: "Support desk", instructions: "Answer customers in one sentence.", model: "vertex:gemini-3.5-flash", skills: named },
        QUESTION,
        { skills, providerFromModel: () => provider }
      );

    const withSkill = await ask(["local.refunds"]);
    expect(withSkill.content).toMatch(/store credit/i);
    expect(withSkill.content).toMatch(/A-17/);

    const without = await ask([]);
    expect(without.content).not.toMatch(/store credit/i);
    console.log(`with the skill: ${withSkill.content}\nwithout it: ${without.content}`);
  }, 120_000);
});
