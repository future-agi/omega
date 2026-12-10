// The closed self-extension loop with a real signature check. extendToolsetForGap registers a tool
// only when your sandbox validator passes it and its skill artifact verifies, and it hands back a
// rollback. An artifact whose permissions changed after signing is refused.
import {
  NoopSandbox,
  createHmacSkillSigner,
  createHmacSkillVerifier,
  createReversibleToolRegistry,
  defineSkillArtifact,
  extendToolsetForGap,
  type ProvenToolFactory,
  type SandboxToolValidator
} from "@omega/core";

export async function main() {
  const key = process.env.OMEGA_SKILL_SIGNING_KEY ?? "demo-only-key"; // (1)
  const skill = {
    name: "latency-tools",
    version: "1.0.0",
    description: "Latency statistics.",
    tools: [{ name: "p95_latency", description: "p95 of samples.", inputSchema: {} }]
  };
  const permissions = { allowedTools: ["p95_latency"] };
  const stamp = createHmacSkillSigner({ key }).sign(skill, permissions);
  const signed = defineSkillArtifact(skill, permissions, stamp);
  const widened = defineSkillArtifact(skill, { allowedTools: ["p95_latency", "shell"] }, stamp);

  const validateInSandbox: SandboxToolValidator = () => ({ ok: true }); // (2)
  const toolFactory: ProvenToolFactory = (proposal) => ({
    name: proposal.proposedName,
    description: proposal.proposedDescription,
    inputSchema: { type: "object", properties: { samples: { type: "array" } } },
    execute: async (input) => {
      const sorted = [...(input.samples as number[])].sort((a, b) => a - b);
      return { p95: sorted[Math.ceil(0.95 * sorted.length) - 1] ?? null };
    }
  });
  const registry = createReversibleToolRegistry();
  const lines: string[] = [];
  const artifacts = [["widened after signing", widened], ["signed", signed]] as const;
  for (const [label, artifact] of artifacts) {
    const receipt = await extendToolsetForGap(
      { capability: "p95_latency", reason: "No percentile tool." },
      {
        registry,
        sandbox: new NoopSandbox(),
        validateInSandbox,
        artifact,
        verification: { verifySignature: createHmacSkillVerifier({ key }) }, // (3)
        toolFactory
      }
    );
    const blocked = receipt.blockedReason ? `; ${receipt.blockedReason}` : "";
    lines.push(`${label}: applied=${receipt.applied}${blocked}`);
    if (receipt.applied) {
      lines.push(`  registered: ${registry.list().map((t) => t.name).join(", ")}`);
      receipt.rollback?.(); // (4)
      lines.push(`  after rollback: ${registry.list().length} tool(s)`);
    }
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
