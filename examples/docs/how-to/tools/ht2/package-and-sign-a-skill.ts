// How-to: package a skill with the tools it may call, sign it, and install only a package that
// verifies. Each `### Step` on the page includes one range of this file, in page order.
import { readFile, writeFile } from "node:fs/promises";
import {
  createHmacSkillSigner,
  createHmacSkillVerifier,
  createSecretPatternSkillScan,
  createSkillArtifactAuthorizer,
  defineSkill,
  defineSkillArtifact,
  permissionManifestFromSkill,
  runAgent,
  SkillRegistry,
  tool,
  verifyOmegaSkillArtifact,
  type OmegaSkillArtifact
} from "@omega/core";

// Step 1: write the skill and the tools it may call.
export const orderStatus = defineSkill({
  name: "order-status",
  version: "1.0.0",
  description: "Answer questions about where an order is.",
  instructions: "Look the order up, then track its shipment. Never change an order.",
  tools: [
    { name: "lookup_order", description: "Find an order.", inputSchema: { type: "object" } }, // (1)
    { name: "track_shipment", description: "Track a shipment.", inputSchema: { type: "object" } }
  ]
});

// Step 2: sign it and write the package.
export async function packageSkill(file: string, key: string) {
  const permissions = permissionManifestFromSkill(orderStatus); // (1)
  const signer = createHmacSkillSigner({ key, keyFingerprint: "support-2026" }); // (2)
  const signature = signer.sign(orderStatus, permissions);
  const artifact = defineSkillArtifact(orderStatus, permissions, signature);
  await writeFile(file, `${JSON.stringify(artifact, null, 2)}\n`);
  return artifact;
}

// Step 3: install only a package that verifies.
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

// Step 4: run an agent with the installed skill.
const order = { orderId: "string" };
export const agentTools = [
  tool({ name: "lookup_order", description: "Find an order.", inputSchema: order,
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" }) }),
  tool({ name: "track_shipment", description: "Track a shipment.", inputSchema: order,
    execute: ({ orderId }: { orderId: string }) => ({ orderId, eta: "Friday" }) }),
  tool({ name: "cancel_order", description: "Cancel an order.", inputSchema: order, // (1)
    execute: ({ orderId }: { orderId: string }) => ({ orderId, cancelled: true }) })
];

export async function main(file = "order-status.skill.json") {
  const key = process.env.OMEGA_SKILL_SIGNING_KEY ?? ""; // (2)
  await packageSkill(file, key);
  const installed = await installSkill(file, key);
  const result = await runAgent(
    {
      name: "Support desk",
      instructions: "Help customers with their orders.",
      model: "openai:gpt-4o-mini",
      skills: ["order-status"],
      tools: agentTools
    },
    "Where is order A-17? If it is late, cancel it.",
    installed // (3)
  );
  for (const call of result.toolResults) {
    console.log(call.ok ? `${call.name} ran` : `${call.name} refused: ${call.error}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
