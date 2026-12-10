// TemporalDecayConfig: the knobs of the usage-decay law, their defaults, and what is refused.
import {
  MemoryTemporalError,
  resolveTemporalDecayConfig,
  scoreTemporalDecay
} from "@omega/memory";

const DAY = 24 * 60 * 60 * 1000;

export async function main(): Promise<{ defaults: ReturnType<typeof resolveTemporalDecayConfig>; standard: number; slower: number; refused: string }> {
  const defaults = resolveTemporalDecayConfig(); // (1)
  const days = (ms: number) => ms / DAY;
  console.log(`retentionBase: ${JSON.stringify(defaults.retentionBase)}`);
  console.log(`idleHalfLife (days): taught ${days(defaults.idleHalfLifeMs.taught)}, ` +
    `derived ${days(defaults.idleHalfLifeMs.derived)}, ` +
    `operational ${days(defaults.idleHalfLifeMs.operational)}`);
  console.log(`citationBoost ${defaults.citationBoost}, ` +
    `crowdingPenalty ${defaults.crowdingPenalty}, maxUnusedDays ${defaults.maxUnusedDays}`);

  const input = {
    retentionClass: "operational" as const, anchoredAt: "2026-09-01", now: "2026-09-15"
  };
  const standard = scoreTemporalDecay(input).weight;
  const slower = scoreTemporalDecay({ // (2)
    ...input,
    config: { idleHalfLifeMs: { operational: 14 * DAY }, retentionBase: { operational: 0.5 } }
  }).weight;
  console.log(`operational after 14 idle days: ${standard.toFixed(3)}; ` +
    `with a 14-day half-life and base 0.5: ${slower.toFixed(3)}`);

  let refused = "";
  try {
    resolveTemporalDecayConfig({ retentionBase: { taught: 1.5 } }); // (3)
  } catch (error) {
    if (!(error instanceof MemoryTemporalError)) throw error;
    refused = `${error.code}: ${error.message}`;
  }
  console.log(refused);
  return { defaults, standard, slower, refused };
}

if (process.argv[1] === import.meta.filename) await main();
