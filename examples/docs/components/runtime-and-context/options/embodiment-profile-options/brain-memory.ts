// BrainMemoryOptions, set through memory.lifecycle.backend: how the profile's memory ranks what
// it recalls, what counts as a hit, and how importance and forgetting work.
import {
  createEmbodimentProfile,
  embeddingSimilarityPort,
  type BrainMemoryOptions,
  type EmbodimentAgentProfile
} from "@omega/core";

const HOUR = 3_600_000;
const signal = { novelty: 0.5, confidence: 0.5, risk: "low" as const };
const turn = (query: string) => ({ query, signal });

/** Three episodes: an old, more important one, and two from an hour later. */
export async function seeded(backend: BrainMemoryOptions) {
  let clock = 0;
  const profile = createEmbodimentProfile({
    enabled: true,
    memory: { lifecycle: { backend: { now: () => clock, ...backend } } } // (1)
  })!;
  const write = (content: string, importance: number) =>
    profile.afterTurn(turn(""), { episode: { content, importance } });
  await write("refund api timed out", 0.6);
  clock = HOUR;
  await write("refund api returned ok", 0.5);
  await write("invoice pdf was blank", 0.5);
  clock = HOUR + 1_000;
  return profile;
}

/** The memories a turn's recall shows the model, best first. */
export async function recalled(profile: EmbodimentAgentProfile, query: string) {
  const { recallAddendum } = await profile.beforeTurn(turn(query));
  const lines = recallAddendum.split("\n").filter((line) => line.startsWith("•"));
  return lines.map((line) => line.replace(/^• \[[^\]]*\] /, "")).join(", ") || "nothing";
}

export async function main() {
  const lines: string[] = [];
  const settings: Record<string, BrainMemoryOptions> = {
    "defaults": {},
    "tau 0.3": { tau: 0.3 }, // (2)
    "weights.wBase 10": { weights: { wBase: 10 } }, // (3)
    "decayExponent 0.2": { decayExponent: 0.2 }
  };
  for (const [label, backend] of Object.entries(settings)) {
    lines.push(`${label.padEnd(18)} ${await recalled(await seeded(backend), "refund api")}`);
  }

  const toy = {
    embed: (text: string) => [/refund|money back/.test(text) ? 1 : 0, /invoice/.test(text) ? 1 : 0]
  };
  const similarity = embeddingSimilarityPort(toy); // (4)
  const lexical = await recalled(await seeded({ tau: 0.3 }), "money back");
  const semantic = await recalled(await seeded({ tau: 0.3, similarity }), "money back");
  lines.push(`similarity         "money back": lexical ${lexical}; embedding ${semantic}`);

  const surprise = createEmbodimentProfile({
    enabled: true,
    memory: { lifecycle: { backend: { surpriseImportance: true } } } // (5)
  })!;
  for (const content of ["refund api timed out", "refund api timed out again", "invoice pdf"]) {
    await surprise.afterTurn(turn(""), { episode: { content } });
  }
  const stored = surprise.memory.export().backendState.entries;
  const importance = stored.map((entry) => entry.record.importance.toFixed(1)).join(", ");
  lines.push(`surpriseImportance stored importance ${importance}`);

  const sweeps: string[] = [];
  for (const strengthFloor of [0.05, 0.2]) {
    const profile = createEmbodimentProfile({
      enabled: true,
      memory: { lifecycle: { backend: { strengthFloor } } }
    })!;
    await profile.afterTurn(turn(""), { episode: { content: "refund api timed out" } });
    let count = 0;
    while ((await profile.memory.rawLifecycle.stats()).count > 0) {
      await profile.memory.rawLifecycle.forget(); // (6)
      count += 1;
    }
    sweeps.push(`${strengthFloor}: forgotten after ${count} sweeps`);
  }
  lines.push(`strengthFloor      ${sweeps.join("; ")}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
