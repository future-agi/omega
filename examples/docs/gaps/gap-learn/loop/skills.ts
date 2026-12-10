// The learning loop, skills: mine a skill from a verified trajectory and admit it only when it
// reproduces held-out examples it never saw; then build a governed adapter for a skill and compose
// the promoted ones onto a base model.
import {
  InMemorySkillArtifactStore,
  admitSkillFromTrajectory,
  buildSkillAdapter,
  composeSkillAdapters,
  createGroundTruthReceipt,
  createHmacSkillSigner,
  createHmacSkillVerifier,
  createPromotionLedger,
  defineSkillAdapterSpec,
  type SkillExecutor,
  type VerifiedTrajectoryRecord
} from "@omega/core";

const NOW = "2026-09-27T09:00:00.000Z";

export const trajectory: VerifiedTrajectoryRecord = {
  id: "run-4411",
  producedByAgentId: "billing-desk",
  summary: "Format an order id",
  trigger: "when an order id must be shown to a customer",
  constraints: ["upper case", "keep the digits"],
  examples: [ // (1)
    { id: "e1", input: "a-12", expectedOutput: "A-12" },
    { id: "e2", input: "b-7", expectedOutput: "B-7" },
    { id: "e3", input: "c-301", expectedOutput: "C-301" },
    { id: "e4", input: "d-9", expectedOutput: "D-9" }
  ],
  receipts: [createGroundTruthReceipt({ // (2)
    generatedAt: NOW,
    subject: { kind: "agent", id: "run-4411" },
    verifier: { id: "order-id-check", kind: "execution", trustTier: "strong", independent: true },
    checks: [{
      id: "format", status: "passed", assertions: ["ids formatted"], oracleKind: "execution",
      trustTier: "strong"
    }]
  })]
};

const uppercase: SkillExecutor = (_skill, input) => input.toUpperCase();

export async function main(executor: SkillExecutor = uppercase) {
  const store = new InMemorySkillArtifactStore();
  const ledger = createPromotionLedger(() => NOW);
  const key = process.env.SKILL_SIGNING_KEY ?? "skill-signing-key";
  const admission = await admitSkillFromTrajectory(trajectory, { // (3)
    ledger,
    store,
    signer: createHmacSkillSigner({ key }),
    verify: { requireSignature: true, verifySignature: createHmacSkillVerifier({ key }) },
    executor, // (4)
    nowIso: () => NOW
  });
  console.log(admission.reason);
  const names = store.load().map((artifact) => artifact.skill.name);
  console.log(`stored skills: ${names.join(", ") || "none"}`);

  const target = { method: "lora" as const, targetModules: ["q_proj", "v_proj"], rank: 8 };
  const spec = defineSkillAdapterSpec("format_an_order_id", "gpt-4o-mini", target, "ids", "c1");
  const adapter = await buildSkillAdapter({ // (5)
    spec,
    dataset: trajectory.examples,
    promoteIf: () => admission.admitted
  });
  const composed = composeSkillAdapters("gpt-4o-mini", adapter.adapter ? [adapter.adapter] : []);
  console.log(`adapter ${adapter.adapter?.spec.status}, rollback ${adapter.adapter?.rollbackRef}`);
  const active = composed.activeAdapters.map((a) => a.skillName);
  console.log(`composed: ${active.join(", ") || "base only"}`);
  return { admission, store, ledger, adapter, composed };
}

if (process.argv[1] === import.meta.filename) await main();
