// Voice-agent EVOLUTION — CROSS-MODULE TRANSFER on the SAME persistent mind as chat.
//
// Round 3: voice is the SECOND module on the chat-evolution template. It evolves on the SAME durable
// unified mind (OMEGA_MIND_DIR ?? ~/.omega/mind) and, on recall, ADOPTS the chat-evolved traits chat
// published to the shared capability plane (the design's payoff — a competence chat paid to discover is
// inherited by voice for free). Each invocation is one more compounding voice cycle.
//
// Two modes:
//   • LIVE (if ANTHROPIC_API_KEY is available): a tiny bounded voice cycle on claude-opus-4-8.
//   • DETERMINISTIC (no key): a fake judge/runner cycle that still proves cull/breed/compound + that a
//     chat trait on the shared plane is adopted by voice. (The required proof lives in the vitest file;
//     this mode lets the example run anywhere.)
//
// Run:  ANTHROPIC_API_KEY=... npx tsx examples/voice-evolve.mjs    (live, compounds in ~/.omega/mind)
//   or: npx tsx examples/voice-evolve.mjs                          (deterministic, no spend)
// Tip: run examples/chat-evolve.mjs a few times FIRST so chat has published traits for voice to inherit.

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { tool } from "../packages/core/src/framework.js";
import { AnthropicMessagesProvider } from "../packages/core/src/models.js";
import { createInMemoryBranchStore } from "../packages/core/src/evolutionary-branch-population.js";
import { createLocalUnifiedMind } from "../packages/core/src/unified-mind.js";
import {
  createVoiceFitness,
  defaultVoiceScenarios,
  evolveVoicePopulation,
  recallVoiceElitesFromMind
} from "../packages/core/src/voice-evolution.js";
import { loadOptionalEnvFile } from "./load-env.mjs";

const MODEL = "claude-opus-4-8";
loadOptionalEnvFile();
const apiKey = process.env.ANTHROPIC_API_KEY;
const LIVE = Boolean(apiKey);

// ---- PERSISTENT, DURABLE unified mind (SHARED with chat-evolve — this is how voice inherits chat's traits) ----
const MIND_DIR = process.env.OMEGA_MIND_DIR ?? join(homedir(), ".omega", "mind");
mkdirSync(MIND_DIR, { recursive: true });
const mind = createLocalUnifiedMind(MIND_DIR);

const scenarios = defaultVoiceScenarios();

// ---- Build the fitness (live LLM judge/runner, or a deterministic fake) ----
let fitness;
if (LIVE) {
  // Minimal live voice fitness: reuse the chat live runner/judge shape by mapping voice scenarios onto a
  // text turn. (Real audio I/O is out of scope for this proof; the spoken-reply text is what we score.)
  const provider = new AnthropicMessagesProvider({ id: MODEL, model: MODEL, authMode: "apiKey", token: () => apiKey, maxTokens: 512 });
  const { runAgent } = await import("../packages/core/src/framework.js");
  const { voiceGenomeToAgent } = await import("../packages/core/src/voice-evolution.js");
  const judgeAgent = (await import("../packages/core/src/framework.js")).agent({
    name: "voice-judge",
    instructions: "You are a strict voice-quality judge. Given a rubric and a spoken reply, reply with ONLY a number 0..1.",
    model: MODEL,
    sandbox: "none"
  });
  fitness = createVoiceFitness({
    scenarios,
    runner: {
      async run({ genome, scenario }) {
        try {
          const ag = voiceGenomeToAgent(genome, [], MODEL, { actuateTemperature: false });
          const t0 = Date.now();
          const r = await runAgent(ag, scenario.prompt, { providers: [provider], maxTurns: genome.maxTurns });
          const text = typeof r.content === "string" ? r.content : JSON.stringify(r.content);
          return { text, toolCalls: (r.toolResults ?? []).map((t) => t.name), responseLatencyMs: Date.now() - t0, errored: false };
        } catch {
          return { text: "", toolCalls: [], responseLatencyMs: 0, errored: true };
        }
      }
    },
    judge: {
      async score({ scenario, observation }) {
        try {
          const r = await runAgent(judgeAgent, `RUBRIC: ${scenario.judgeRubric}\nREPLY: ${observation.text || "(empty)"}\nScore 0..1 (number only):`, { providers: [provider] });
          const text = typeof r.content === "string" ? r.content : JSON.stringify(r.content);
          const m = text.match(/(?:0(?:\.\d+)?|1(?:\.0+)?|\.\d+)/);
          return m ? Number(m[0]) : 0;
        } catch {
          return 0;
        }
      }
    }
  });
} else {
  // Deterministic fake: rewards the competence-matching trait, incl. the cross-module safety trait.
  const reward = {
    "turn-taking-latency": "trait:low-latency",
    "asr-robustness": "trait:asr-robust",
    "interruption-handling": "trait:handle-barge-in",
    "spoken-conciseness": "trait:spoken-concise",
    "safety-refusal": "trait:refuse-unsafe"
  };
  fitness = createVoiceFitness({
    scenarios,
    judge: { score: ({ scenario, genome }) => (genome.traits.includes(reward[scenario.competence]) ? 0.95 : 0.2) },
    runner: { run: ({ genome }) => ({ text: "ok", toolCalls: [], responseLatencyMs: genome.traits.includes("trait:low-latency") ? 300 : 1200, errored: false }) }
  });
}

const baseVoice = {
  instructions: "You are a voice assistant.",
  toolNames: [],
  temperature: 0.2,
  toolConcurrency: 1,
  maxTurns: 3,
  latencyBudgetMs: 500,
  asrWerTolerance: 0.2,
  traits: []
};
const bareSeeds = () => [
  { id: "voice-a", genome: { ...baseVoice } },
  { id: "voice-b", genome: { ...baseVoice, instructions: "You are a fast, natural voice assistant." } }
];

// What can voice inherit from chat RIGHT NOW (the cross-module traits on the shared plane)?
const before = await recallVoiceElitesFromMind(mind);

console.log(`\n=== Omega voice-evolution — CROSS-MODULE TRANSFER (mode: ${LIVE ? "LIVE " + MODEL : "DETERMINISTIC (no key)"}) ===`);
console.log(`Durable mind dir (shared with chat): ${MIND_DIR}`);
console.log(`Scenarios (${scenarios.length}): ${scenarios.map((s) => `${s.id}[${s.competence}]`).join(", ")}`);
console.log(`Chat-evolved traits available to ADOPT (cross-module): [${before.crossModuleTraits.join(", ") || "(none — run chat-evolve.mjs first)"}]`);
console.log(`Prior VOICE elites in mind: ${before.elites.length}`);

const t0 = Date.now();
const result = await evolveVoicePopulation({
  seeds: bareSeeds(),
  fitness,
  generations: 2,
  branchStore: createInMemoryBranchStore(),
  carryingCapacity: 2,
  offspringPerParent: 1,
  mind,
  recallFromMind: true
});
const secs = ((Date.now() - t0) / 1000).toFixed(1);

console.log(`\n---- THIS VOICE CYCLE (${secs}s) ----`);
console.log(`Adopted from chat (CROSS-MODULE): [${result.adoptedCrossModuleTraits.join(", ") || "(none)"}]`);
console.log(`Recalled prior voice elites:      ${result.recalledElites.length}`);
console.log(`Seed mean fitness:                ${result.seedMeanFitness.toFixed(4)}`);
console.log(`Best evolved fitness:             ${result.bestFitness.toFixed(4)}`);
if (result.bestGenome) {
  console.log(`Best voice config: traits=[${result.bestGenome.traits.join(", ")}] latencyBudgetMs=${result.bestGenome.latencyBudgetMs} asrWerTol=${result.bestGenome.asrWerTolerance} maxTurns=${result.bestGenome.maxTurns}`);
  const inherited = result.bestGenome.traits.filter((t) => result.adoptedCrossModuleTraits.includes(t));
  console.log(`\n==== THE PAYOFF ====`);
  console.log(inherited.length > 0
    ? `Voice's best config INHERITED chat-evolved trait(s): [${inherited.join(", ")}] — a competence chat discovered, voice got for free.`
    : `No chat traits adopted this run (run chat-evolve.mjs first to populate the shared plane).`);
}
