// The forge's code writer and its diagnosis step are model calls, and any provider can make them.
// The written tool fails two of its own tests; the diagnosis explains why and patches the code,
// and the second round passes. In CI the replies are scripted, in Anthropic's wire format.
import {
  RuntimeToolForge,
  createDiagnoseFromProvider,
  createIterativeCodegenFromProvider,
  createProviderFromModel
} from "@omega/core";

export async function main(model = "anthropic:claude-sonnet-4-6") {
  const provider = createProviderFromModel(model); // (1)
  const writer = {
    id: "tool-writer",
    name: "Tool writer",
    instructions: "Tool writer.",
    model: provider.id
  };
  const forge = new RuntimeToolForge({
    codegen: createIterativeCodegenFromProvider(provider, writer),
    diagnose: createDiagnoseFromProvider(provider, writer), // (2)
    maxIterations: 3
  });
  const outcome = await forge.forge({
    capability: "iso_week",
    reason: "No tool gives the ISO 8601 week number of a date.",
    turn: 1
  });
  type Round = {
    round: number;
    verdict: string;
    failedTests: string[];
    diagnosis?: { explanation: string };
  };
  const rounds = (outcome.result as { rounds: Round[] }).rounds;
  for (const round of rounds) {
    const failed = round.failedTests.length > 0 ? ` failed: ${round.failedTests.join(", ")}` : "";
    console.log(`round ${round.round}: ${round.verdict}${failed}`);
    if (round.diagnosis) console.log(`  diagnosis: ${round.diagnosis.explanation}`);
  }
  const isoWeek = forge.getRegisteredTool("iso_week");
  const week = await isoWeek?.execute({ date: "2027-01-01" } as never, {} as never); // (3)
  console.log(`adopted=${outcome.adopted}; iso_week(2027-01-01) = ${JSON.stringify(week)}`);
  return { outcome, forge };
}

if (process.argv[1] === import.meta.filename) await main();
