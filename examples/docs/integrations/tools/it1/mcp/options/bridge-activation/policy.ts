// McpToolBridgeActivationPolicy: each flag makes one activation gate required or optional. The
// trust-provider gate stays required for an untrusted server whatever the policy says.
import { fileURLToPath } from "node:url";
import {
  createMcpToolBridgeActivationPlan,
  InMemoryMcpToolBridgeIntakeStore,
  McpStdioClient,
  planMcpToolBridge,
  type McpToolBridgeActivationEvidence,
  type McpToolBridgeActivationPlan,
  type McpToolBridgeActivationPolicy,
  type McpToolBridgeIntakeRecord
} from "@omega/core";

const NOTES_SERVER = fileURLToPath(
  new URL("../../../../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url)
);

const failing = (plan: McpToolBridgeActivationPlan) =>
  plan.gates.filter((gate) => gate.required && !gate.passed).map((gate) => gate.name).join(", ");

export async function main() {
  const client = new McpStdioClient({ command: process.execPath, args: [NOTES_SERVER] });
  try {
    const options = { source: "notes", namePrefix: "notes_" };
    const trustedPlan = await planMcpToolBridge(client, { ...options, trustedServer: true });
    const untrustedPlan = await planMcpToolBridge(client, options);
    const save = (plan: typeof trustedPlan, reviewed: boolean) =>
      new InMemoryMcpToolBridgeIntakeStore().save(
        reviewed ? { plan, status: "accepted", reviewerId: "ana" } : { plan }
      );
    const accepted = await save(trustedPlan, true);
    const pending = await save(trustedPlan, false);
    const untrusted = await save(untrustedPlan, true);

    const adapter = { bridgeAdapterId: "notes-stdio" };
    const pinned = { ...adapter, releaseId: "2026.09.2", rollbackRef: "notes-bridge@2026.09.1" };
    const releaseAndRollback = { requireReleaseLink: true, requireRollbackRef: true }; // (1)
    const cases: [string, McpToolBridgeIntakeRecord, McpToolBridgeActivationEvidence,
      McpToolBridgeActivationPolicy][] = [
      ["defaults", accepted, adapter, {}],
      ["release and rollback required", accepted, adapter, releaseAndRollback],
      ["...and both given", accepted, pinned, releaseAndRollback],
      ["trust review required", accepted, adapter, { requireTrustProviderReview: true }], // (2)
      ["no adapter required", accepted, {}, { requireBridgeAdapter: false }], // (3)
      ["pending, no acceptance or review required", pending, adapter,
        { requireAcceptedIntake: false, requirePermissionSurfaceReview: false }], // (4)
      ["untrusted, trust review not required", untrusted, adapter,
        { requireTrustProviderReview: false }] // (5)
    ];
    const plans = [];
    for (const [label, intake, evidence, policy] of cases) {
      const plan = createMcpToolBridgeActivationPlan(intake, evidence, policy);
      const by = plan.status === "blocked" ? ` by ${failing(plan)}` : "";
      console.log(`${label}: ${plan.status}${by}`);
      plans.push(plan);
    }
    return plans;
  } finally {
    await client.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
