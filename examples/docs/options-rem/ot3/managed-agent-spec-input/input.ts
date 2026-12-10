// ManagedAgentSpecInput: what `createManagedAgentSpec(input)` needs, what it fills in, and which
// ManagedAgentError code each missing required field gives.
import {
  createManagedAgentSpec,
  type ManagedAgentError,
  type ManagedAgentSpecInput
} from "@omega/core/harness-os-managed-agents";

const input: ManagedAgentSpecInput = {
  id: " support-agent ", // (1)
  name: "Support agent",
  purpose: "Answer order questions.",
  accountId: "account-1",
  memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope-1", scope: "process" }, // (2)
  sandboxPolicy: { kind: "container", envPassthrough: ["LANG", " LANG", ""] }, // (3)
  approvalPolicy: { riskyActions: "deny", unattended: true, approvers: ["ops", "ops "] }, // (4)
  budget: { perTask: { maxCostUsd: 0.5, maxWallMs: 60_000 } }
};

function refusal(changed: Record<string, unknown>): string {
  try {
    createManagedAgentSpec({ ...input, ...changed } as ManagedAgentSpecInput);
    return "accepted";
  } catch (error) {
    return (error as ManagedAgentError).code;
  }
}

export function main() {
  const spec = createManagedAgentSpec(input); // (5)
  const lines = [
    `protocol ${spec.protocol}, version ${spec.version}, id "${spec.id}"`,
    `allowedTools ${JSON.stringify(spec.allowedTools)}`,
    `allowedSkills ${JSON.stringify(spec.allowedSkills)}`,
    `channels ${JSON.stringify(spec.channels)}, tenancy ${spec.tenancy ?? "(absent)"}`,
    `sandboxPolicy ${JSON.stringify(spec.sandboxPolicy)}`,
    `approvalPolicy ${JSON.stringify(spec.approvalPolicy)}`
  ];
  const required = [
    "id", "name", "purpose", "accountId", "memoryScope", "sandboxPolicy", "approvalPolicy"
  ];
  for (const field of required) {
    lines.push(`without ${field}: ${refusal({ [field]: undefined })}`); // (6)
  }
  lines.push(`protocol v1: ${refusal({ protocol: "omega-managed-agent/v1" })}`);
  lines.push(`budget maxWallMs 0: ${refusal({ budget: { perTask: { maxWallMs: 0 } } })}`);
  for (const line of lines) console.log(line);
  return { spec, lines };
}

if (process.argv[1] === import.meta.filename) main();
