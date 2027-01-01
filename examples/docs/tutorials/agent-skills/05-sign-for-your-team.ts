// Tutorial "Give an agent skills, and keep only the ones that help", step 5: share a kept skill
// with your team as one signed file. The tools its SKILL.md allows become the only tools it may
// call, and a teammate installs the file only when its signature verifies with the team's key.
import { mkdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createHmacSkillSigner,
  createHmacSkillVerifier,
  createProviderFromModel,
  createSecretPatternSkillScan,
  createSkillArtifactAuthorizer,
  defineSkillArtifact,
  runAgent,
  SkillRegistry,
  tool,
  verifyOmegaSkillArtifact,
  type ModelProvider,
  type OmegaSkillArtifact,
  type SkillManifest
} from "@future-agi/omega-core";
import { readSkill, SALES_ANALYTICS } from "./01-read-the-skill.ts";
import { analyst, runSql } from "./02-give-it-to-an-agent.ts";
import { createShop } from "./shop.ts";

/** You: sign the skill and the tools it may call, and write one file to share. */
export async function packageSkill(skill: SkillManifest, file: string, key: string) {
  const allowedTools = (skill.metadata?.allowedTools ?? []) as string[]; // (1)
  const permissions = { allowedTools };
  const signer = createHmacSkillSigner({ key, keyFingerprint: "analytics-2026" }); // (2)
  const artifact = defineSkillArtifact(skill, permissions, signer.sign(skill, permissions));
  mkdirSync(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(artifact, null, 2)}\n`);
  return artifact;
}

/** Your teammate: install the file only when it verifies with the team's key. */
export async function installSkill(file: string, key: string) {
  const artifact = JSON.parse(await readFile(file, "utf8")) as OmegaSkillArtifact;
  const options = {
    verifySignature: createHmacSkillVerifier({ key }), // (1)
    scan: createSecretPatternSkillScan()
  };
  const verdict = verifyOmegaSkillArtifact(artifact, options);
  if (!verdict.ok) {
    throw new Error(`${artifact.skill.name} not installed: ${verdict.blockedReason}`); // (2)
  }
  return {
    skills: new SkillRegistry().register(artifact.skill),
    preActionAuthorizer: createSkillArtifactAuthorizer(artifact, options) // (3)
  };
}

/** A tool your teammate's app also has. It writes, and the skill does not allow it. */
export function markRefunded(db: string) {
  return tool({
    name: "mark_refunded",
    description: "Mark an order as refunded.",
    inputSchema: { orderId: "number" },
    execute: ({ orderId }: { orderId: number }) => {
      const connection = new DatabaseSync(db);
      try {
        connection.prepare("UPDATE orders SET status = 'refunded' WHERE id = ?").run(orderId);
        return { orderId, status: "refunded" };
      } finally {
        connection.close();
      }
    }
  });
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  key = process.env.OMEGA_SKILL_SIGNING_KEY ?? "", // (1)
  db = createShop(),
  file = ".omega/agent-skills/sales-analytics.skill.json"
) {
  const { skill } = await readSkill(SALES_ANALYTICS);
  await packageSkill(skill, file, key);
  const installed = await installSkill(file, key); // (2)
  const result = await runAgent(
    analyst(provider.id, [skill.name], [runSql(db), markRefunded(db)]),
    "Order 1002 came back. Mark it refunded, then tell me our revenue for March 2026.",
    { providers: [provider], ...installed } // (3)
  );
  for (const call of result.toolResults) {
    console.log(call.ok ? `${call.name} ran` : `${call.name} refused: ${call.error}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
