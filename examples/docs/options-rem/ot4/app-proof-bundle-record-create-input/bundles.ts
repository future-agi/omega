// AppProofBundleRecordCreateInput and AppProofBundleRecordFilter: keep each release's proof
// evidence (from app.prove and createOmegaAppProofReleaseEvidence) as versions in an eval
// registry, then list them by bundle, proof, agent, workflow, release, outcome, tag and count.
import {
  InMemoryEvalRegistry,
  agent,
  createOmega,
  createOmegaAppProofReleaseEvidence,
  echoModel,
  type JsonObject
} from "@omega/core";

const summarizer = agent({ name: "Summarizer", instructions: "Summarize it.", model: "echo" });
const app = createOmega({ providers: [echoModel()], agents: [summarizer] });

async function evidenceFor(id: string, expected: string, metadata: JsonObject) {
  const cases = [{ input: "Ticket A-100", expectedOutputContains: expected }];
  const proof = await app.prove({ evals: [{ name: "Names it", cases }], metadata });
  return createOmegaAppProofReleaseEvidence(proof, { id });
}

export async function main() {
  const registry = new InMemoryEvalRegistry();
  const release = (releaseId: string) => ({ agentId: "summarizer", releaseId });
  const passing = await evidenceFor("proof-2-1-0", "A-100", release("2.1.0"));
  const failing = await evidenceFor("proof-2-2-0", "refund", release("2.2.0"));
  const unlabelled = await evidenceFor("proof-local", "A-100", {});

  const v1 = await registry.saveAppProofBundle({
    evidence: passing, // (1)
    authorId: "ci",
    tags: ["nightly"]
  });
  const unchanged = await registry.saveAppProofBundle({ evidence: passing, tags: ["x"] }); // (2)
  const v2 = await registry.saveAppProofBundle({
    evidence: failing,
    workflowId: "reply-flow", // (3)
    tags: ["nightly", "blocked"],
    metadata: { commit: "4f2c9e1" }
  });
  const canary = await registry.saveAppProofBundle({
    evidence: passing,
    bundleId: "Summarizer / Canary", // (4)
    releaseId: "2.1.0-canary"
  });
  const rerun = await registry.saveAppProofBundle({
    evidence: failing,
    forceNewVersion: true, // (5)
    previousVersionId: v1.id
  });
  const local = await registry.saveAppProofBundle({ evidence: unlabelled }); // (6)

  const ids = async (filter: Parameters<typeof registry.listAppProofBundles>[0]) =>
    (await registry.listAppProofBundles(filter)).map((r) => `${r.bundleId} v${r.version}`);
  return {
    v1, unchanged, v2, canary, rerun, local,
    byBundle: await ids({ bundleId: "Summarizer" }), // (7)
    byProof: await ids({ proofId: "proof-2-1-0" }),
    byRelease: await ids({ releaseId: "2.2.0" }),
    byWorkflow: await ids({ workflowId: "reply-flow" }),
    failing: await ids({ agentId: "summarizer", passed: false }),
    tagged: await ids({ tag: "nightly", tags: ["blocked"] }),
    newest: await ids({ bundleId: "summarizer", limit: 1 }), // (8)
    shorthand: await ids("summarizer-canary")
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
