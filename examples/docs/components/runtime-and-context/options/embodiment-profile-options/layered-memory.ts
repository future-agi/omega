// EmbodimentProfileLayeredMemoryOptions: a private scope per agent, and a shared scope that a
// memory reaches only through the promotion gate.
import { createEmbodimentProfile, type CollectiveEvidenceGate } from "@omega/core";

const signal = { novelty: 0.5, confidence: 0.5, risk: "low" as const };
const turn = { query: "password reset", signal };

export async function main() {
  const lines: string[] = [];
  let clock = 0;
  const noAccountNumbers: CollectiveEvidenceGate = (lesson) =>
    /\d{4}/.test(lesson.claim) ? { endorse: false, reason: "names an account" } : { endorse: true };
  const profile = createEmbodimentProfile({
    enabled: true,
    layeredMemory: {
      enabled: true, // (1)
      defaultScope: { agentId: "support-bot" }, // (2)
      backend: { now: () => clock, tau: 0.3 }, // (3)
      promotionGate: noAccountNumbers // (4)
    }
  })!;
  const remember = (content: string, importance = 0.8) =>
    profile.afterTurn(turn, { episode: { content, importance } });
  const safe = await remember("A password reset needs the emailed link");
  const leaky = await remember("Account 4417 asked for a password reset");
  await remember("Invoice PDFs render blank", 0.3);
  clock = 60_000;

  const recall = async (agentId: string) => {
    const hits = await profile.layeredMemory!.recallHits("password reset", { agentId });
    return hits.map((hit) => hit.sourceScope).join(", ") || "nothing";
  };
  lines.push(`support-bot recalls: ${await recall("support-bot")}`);
  lines.push(`billing-bot recalls: ${await recall("billing-bot")}`);

  const denied = await profile.promoteMemory!(leaky.rememberId!); // (5)
  const endorsed = await profile.promoteMemory!(safe.rememberId!);
  lines.push(`promote "Account 4417 ...": ${denied.promoted} (${denied.reason})`);
  lines.push(`promote "A password reset ...": ${endorsed.promoted}`);
  lines.push(`billing-bot recalls: ${await recall("billing-bot")}`);

  const ungated = createEmbodimentProfile({ enabled: true, layeredMemory: { enabled: true } })!;
  const kept = await ungated.afterTurn(turn, { episode: { content: "Resets expire in an hour" } });
  lines.push(`no promotionGate: ${(await ungated.promoteMemory!(kept.rememberId!)).reason}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
