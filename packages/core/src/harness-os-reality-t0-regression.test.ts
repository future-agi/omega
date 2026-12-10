import { describe, expect, it } from "vitest";
import { createGroundTruthContract } from "./harness-os-contracts.js";
import { createRealityHarness, createRealityOracle } from "./harness-os-reality-harness.js";

const subject = { kind: "release", id: "candidate", ref: "fixture-revision" };
const contract = createGroundTruthContract({
  subjectKind: "release", requiredTrustTier: "strong", allowedOracleKinds: ["execution"],
  quorum: { minDecisiveOracles: 2, minIndependentOracles: 2 }
});
function oracle(id: string, status: "passed" | "failed" = "passed") {
  return createRealityOracle({
    id, kind: "execution", trustTier: "strong", independent: true,
    run: async () => ({ checks: [{ id: `${id}-check`, status, assertions: ["deterministic fixture verdict"] }] })
  });
}

describe("HPROMO T0 reality identity and concurrent evidence", () => {
  it("cannot satisfy a two-oracle quorum by registering the same oracle object twice", async () => {
    const one = oracle("one-verifier");
    const harness = createRealityHarness({ oracles: [one, one] });
    const result = await harness.verify({ subject, contract });
    expect(["failed", "oracle_insufficient"]).toContain(result.status);
  });
  it("cannot count two independently constructed oracles with one identity as independent evidence", async () => {
    const harness = createRealityHarness({ oracles: [oracle("same-id"), oracle("same-id")] });
    const result = await harness.verify({ subject, contract });
    expect(["failed", "oracle_insufficient"]).toContain(result.status);
  });
  it("accepts two distinct oracle identities meeting the demanded quorum", async () => {
    const harness = createRealityHarness({ oracles: [oracle("first"), oracle("second")] });
    expect((await harness.verify({ subject, contract })).status).toBe("passed");
  });
  it("a refutation still blocks duplicate-identity evidence", async () => {
    const harness = createRealityHarness({ oracles: [oracle("same-id"), oracle("same-id", "failed")] });
    expect((await harness.verify({ subject, contract })).status).toBe("failed");
  });
  it("keeps simultaneous opposing verifications attached to their original subject", async () => {
    const harness = createRealityHarness({ oracles: ["first", "second"].map(id => createRealityOracle({
      id, kind: "execution", trustTier: "strong", independent: true,
      run: async ({ subject: checked }) => {
        await Promise.resolve();
        return { checks: [{ id: `${id}-${checked.id}`, status: checked.id === "accepted" ? "passed" : "failed", assertions: [checked.id] }] };
      }
    })) });
    const [accepted, refused] = await Promise.all(["accepted", "refused"].map(id => harness.verify({ subject: { ...subject, id }, contract })));
    expect(accepted).toMatchObject({ status: "passed", subject: { id: "accepted" } });
    expect(refused).toMatchObject({ status: "failed", subject: { id: "refused" } });
    expect(accepted!.checks.some(check => check.assertions.includes("refused"))).toBe(false);
  });
  it("cannot turn missing required evidence into a quorum pass", async () => {
    const harness = createRealityHarness({ oracles: [oracle("first"), oracle("second")] });
    const demanding = createGroundTruthContract({ ...contract, requiredEvidenceRefs: ["unproduced-fixture-evidence"] });
    expect((await harness.verify({ subject, contract: demanding })).status).toBe("failed");
  });
});
