// ManagedAgentSpec: createManagedAgentSpec checks and normalises every field of the input, and
// defaultBuildAgentSpec turns the result into the agent a drive runs.
import { createProviderFromModel } from "@omega/core";
import {
  createManagedAgentSpec,
  defaultBuildAgentSpec,
  type ManagedAgentSpecInput
} from "@omega/core/harness-os-managed-agents";

const base: ManagedAgentSpecInput = {
  id: "support-agent",
  name: "Support agent",
  purpose: "Answer order questions.",
  accountId: "account-1",
  memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope-1", scope: "process" },
  sandboxPolicy: { kind: "local" },
  approvalPolicy: { riskyActions: "require_approval" }
};

function refusal(input: ManagedAgentSpecInput): string {
  try {
    createManagedAgentSpec(input);
    return "accepted";
  } catch (error) {
    return (error as { code: string }).code; // (1)
  }
}

export async function main() {
  const spec = createManagedAgentSpec(
    {
      ...base,
      instructions: "  Answer in one sentence.  ", // (2)
      allowedTools: ["lookup_order", " lookup_order", ""], // (3)
      allowedSkills: ["refund-policy"],
      tenancy: "per-caller",
      orgId: "org-1",
      workspaceId: "ws-1",
      ownerId: "user:dana",
      schedule: "0 9 * * 1-5",
      channels: [{ id: "orders-email", kind: "email", address: "orders@example.com" }],
      metadata: { team: "commerce" }
    },
    3 // (4)
  );
  const provider = createProviderFromModel("openai:gpt-4o-mini");
  const agent = defaultBuildAgentSpec(spec, provider, spec.allowedTools); // (5)
  const fromPurpose = defaultBuildAgentSpec(createManagedAgentSpec(base), provider, []);

  const refused = {
    name: refusal({ ...base, name: " " }),
    workspaceId: refusal({ ...base, workspaceId: "ws 1" }),
    schedule: refusal({ ...base, schedule: "every morning" }),
    channels: refusal({ ...base, channels: [{ id: "a", kind: "sms" }, { id: "a", kind: "sms" }] }),
    memoryScope: refusal({ ...base, memoryScope: { ...base.memoryScope, id: " " } })
  };
  return { spec, agent, fromPurpose, refused };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
