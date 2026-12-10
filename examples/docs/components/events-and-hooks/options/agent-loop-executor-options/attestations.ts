// organs, organProfile, resolvedRuntimeManifest and the four attestation options: the runtime
// components each drive gets, and the records of what each drive was built with.
import {
  createProviderFromModel,
  knownSurfaceFact,
  RuntimeCuriosity,
  tool,
  type CanonicalAgentControllerReceipt,
  type OmegaExecutionCompositionAttestation,
  type SurfaceParityAttestation
} from "@omega/core";
import {
  createAgentLoopExecutor,
  type ManagedTaskExecutionContext
} from "@omega/core/harness-os-managed-agents";

export async function main(ctx: ManagedTaskExecutionContext) {
  const checkStatus = tool({
    name: "check_status",
    description: "Check an order's status.",
    inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
    annotations: { readOnly: true, approval: { mode: "never" } },
    execute: () => ({ status: "packed" })
  });
  const receipts: CanonicalAgentControllerReceipt[] = [];
  const compositions: OmegaExecutionCompositionAttestation[] = [];
  const surfaces: SurfaceParityAttestation[] = [];
  const executor = createAgentLoopExecutor({
    provider: createProviderFromModel("openai:gpt-4o-mini"),
    buildTools: () => [checkStatus],
    organs: () => ({ curiosity: new RuntimeCuriosity({ baseSeed: 7 }) }), // (1)
    organProfile: {
      profileId: "support-organs-v1", // (2)
      configuredSlots: ["curiosity"],
      observedEventKinds: ["curiosity.observed"]
    },
    resolvedRuntimeManifest: (input) => ({
      organs: Object.keys(input.runtimeOrgans).map((id) => ({ id, config: { seed: 7 } })), // (3)
      approval: { mode: input.approvalMode, riskThreshold: "high" },
      memory: { mode: input.memoryMode, durability: input.durability },
      sandbox: { kind: input.sandboxKind },
      policy: { mode: input.policyMode, budgetMode: input.budgetMode }
    }),
    onControllerReceipt: (receipt) => receipts.push(receipt),
    onExecutionCompositionAttestation: (attestation) => compositions.push(attestation),
    hostSurfaceDeclaration: {
      societyMode: knownSurfaceFact("off" as const), // (4)
      declaredDivergences: [
        { axis: "maxTurns", rationale: "Support tasks stop at 16 turns; chat sessions do not." }
      ]
    },
    onSurfaceParityAttestation: (attestation) => surfaces.push(attestation)
  });
  const outcome = await executor.executeTask(ctx);

  const { organProfileId, resolvedRuntime } = receipts[0]!.identity;
  const organs = resolvedRuntime.organs.map((each) => `${each.id} ${JSON.stringify(each.config)}`);
  console.log(`controller receipt: profile ${organProfileId}, organs ${organs.join(", ")}`);
  const activation = outcome.kind === "completed" ? outcome.result.organActivation : undefined;
  const events = activation?.observedEvents.map((event) => `${event.kind} x${event.count}`);
  console.log(`organ activation: ${activation?.runtimeInstances} runtime, ${events?.join(", ")}`);
  const composition = compositions[0]!;
  const tools = composition.canonicality === "canonical" ? composition.composition.tools.count : 0;
  console.log(`composition: ${composition.canonicality}, ${tools} tool`);
  const { facts, declaredDivergences } = surfaces[0]!;
  const fact = (value: { known: boolean }) => (value.known ? JSON.stringify(value) : "unknown");
  const browser = fact(facts.browserOriginPolicy);
  console.log(`surface: browser ${browser}, society ${fact(facts.societyMode)}`);
  console.log(`declared: ${declaredDivergences.map((entry) => entry.axis).join(", ")}`);
  return { outcome, receipts, compositions, surfaces };
}
