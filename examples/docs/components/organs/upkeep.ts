// Three library organs a team lead uses between runs: relevance spends a context budget on what
// matters now, survival selection keeps a crew at its size by fitness, and organ admission lets a
// new capability in only when its own checks pass, with the decision in the promotion ledger.
import {
  InMemoryOrganRegistry,
  admitOrgan,
  createPromotionLedger,
  rankRelevance,
  reproduceSurvivor,
  selectSurvivors,
  selectToInvest,
  type ExecutePort
} from "@omega/core";

const AT = "2026-09-27T00:00:00.000Z";

export function attention() {
  const ranked = rankRelevance("checkout latency", [ // (1)
    { id: "runbook", similarity: 0.9, reliability: 0.9, recencyScore: 0.2, tokenCost: 800 },
    { id: "incident", similarity: 0.8, reliability: 0.8, recencyScore: 0.95, tokenCost: 400 },
    { id: "blog-post", similarity: 0.85, reliability: 0.3, recencyScore: 0.9, tokenCost: 600 }
  ]);
  return selectToInvest(ranked, 1_000); // (2)
}

export function crew() {
  const selection = selectSurvivors( // (1)
    [
      { id: "researcher-a", kind: "agent", successRate: 0.9, sampleSize: 20 },
      { id: "researcher-b", kind: "agent", successRate: 0.35, sampleSize: 20 },
      { id: "researcher-c", kind: "agent", successRate: 0.7, sampleSize: 20 }
    ],
    2
  );
  const offspring = reproduceSurvivor( // (2)
    { id: "researcher-a", instructions: "Cite a primary source for every claim." },
    {
      parentId: "researcher-a",
      offspringId: "researcher-a2",
      generation: 2,
      inheritedTraits: ["instructions"],
      inherit: (parent, context) => ({ ...parent, id: context.offspringId })
    }
  );
  return { selection, offspring };
}

export async function admission(runCheck: ExecutePort) {
  const registry = new InMemoryOrganRegistry();
  const result = await admitOrgan( // (1)
    {
      name: "citation_checker",
      version: "1.0.0",
      description: "Checks that every claim in an answer cites a source.",
      capability: "citation checking",
      implementationRef: "src/citation-checker.ts",
      producedByAgentId: "forge-agent",
      checks: [{ id: "unit", command: "node --test citation-checker.test.js" }]
    },
    { ledger: createPromotionLedger(() => AT), execute: runCheck, registry, nowIso: () => AT }
  );
  return { result, registered: registry.get("citation_checker") !== undefined };
}

export async function main() {
  const invest = attention();
  const { selection, offspring } = crew();
  const pass: ExecutePort = async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
  const fail: ExecutePort = async () => ({ exitCode: 1, stdout: "", stderr: "", timedOut: false });
  const admitted = await admission(pass);
  const refused = await admission(fail);
  const lines = [
    `attention: ${invest.selected.map((c) => c.id).join(", ")} in ${invest.tokensUsed} tokens; ` +
      `left out ${invest.excluded.map((c) => c.id).join(", ")}`,
    `crew: keep ${selection.survivors.join(", ")}; ` +
      `cull ${selection.culled.map((c) => c.entityId)} (applied: ${selection.applied})`,
    `offspring: ${offspring.entity.id} (applied: ${offspring.applied})`,
    `organ admission: passing checks ${admitted.result.decision?.decision}, ` +
      `registered ${admitted.registered}; failing checks ${refused.result.decision?.decision}, ` +
      `registered ${refused.registered}`
  ];
  for (const line of lines) console.log(line);
  return { invest, selection, offspring, admitted, refused, lines };
}

if (process.argv[1] === import.meta.filename) await main();
