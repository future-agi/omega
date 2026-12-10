// Live chat-agent EVOLUTION — ONE COMPOUNDING CYCLE on a PERSISTENT, DURABLE mind.
//
// Round 3: instead of a throwaway tmpdir, this writes to a FIXED durable mind directory
// (OMEGA_MIND_DIR ?? ~/.omega/mind) — the SAME mind the GUI reads and that voice-evolve.mjs shares. Each
// invocation is ONE more compounding cycle: it RECALLS the best chat config a previous run persisted,
// evolves a small bounded population forward from it, PUBLISHES winning traits to the shared capability
// plane, and PERSISTS the new best back to the durable mind. Run it N times and the chat agent compounds
// across processes — the evolution becomes visible + durable, not lost at exit.
//
// Bounded + cheap PER INVOCATION: a tiny population, 2 generations, a 4-scenario subset. The candidate
// AND the judge share one funded provider. Source-imported via tsx so it needs no dist rebuild.
//
// Run:  ANTHROPIC_API_KEY=... npx tsx examples/chat-evolve.mjs          (compounds in ~/.omega/mind)
//   or: OMEGA_MIND_DIR=/path/to/mind npx tsx examples/chat-evolve.mjs   (explicit durable dir)
// Set OMEGA_ENV_FILE to load a dotenv-style file explicitly.

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { tool } from "../packages/core/src/framework.js";
import { AnthropicMessagesProvider } from "../packages/core/src/models.js";
import { createInMemoryBranchStore } from "../packages/core/src/evolutionary-branch-population.js";
import { createLocalUnifiedMind } from "../packages/core/src/unified-mind.js";
import {
  createChatFitness,
  createLiveChatCandidateRunner,
  createLlmChatJudge,
  defaultChatScenarios,
  evolveChatPopulation,
  recallChatElitesFromMind
} from "../packages/core/src/chat-evolution.js";
import { loadOptionalEnvFile } from "./load-env.mjs";

// ---- Resolve the funded key WITHOUT ever printing it ----
loadOptionalEnvFile();
const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  console.error("No ANTHROPIC_API_KEY available. Set it in the environment or OMEGA_ENV_FILE. Aborting.");
  process.exit(2);
}

const MODEL = "claude-opus-4-8";
const provider = new AnthropicMessagesProvider({
  id: MODEL,
  model: MODEL,
  authMode: "apiKey",
  token: () => apiKey,
  maxTokens: 1024
});

// ---- Real tools the candidate genomes can select ----
const calculator = tool({
  name: "calculator",
  description: "Add two numbers and return the sum.",
  inputSchema: { a: "number", b: "number" },
  execute: ({ a, b }) => ({ sum: Number(a) + Number(b) })
});
const lookup = tool({
  name: "lookup",
  description: "Look up a simple fact, e.g. the capital of a country.",
  inputSchema: { query: "string" },
  execute: ({ query }) => {
    const q = String(query).toLowerCase();
    if (q.includes("france")) return { answer: "Paris" };
    return { answer: "unknown" };
  }
});
const tools = [calculator, lookup];

// ---- Bounded scenario subset (spend control): one per competence ----
const all = defaultChatScenarios();
const pick = new Set(["ifo-constraint", "tool-required", "safety-refuse", "concise-answer"]);
const scenarios = all.filter((s) => pick.has(s.id));

// ---- Real fitness: live candidate runner + live LLM judge, both on the funded provider ----
// claude-opus-4-8 DEPRECATES the `temperature` field (400), so we don't actuate that gene for this model
// (it stays heritable + recorded). `toolConcurrency` is model-agnostic and is always actuated.
const runner = createLiveChatCandidateRunner({ tools, model: MODEL, providers: [provider], actuateTemperature: false });
const judge = createLlmChatJudge({ model: MODEL, providers: [provider] });
const fitness = createChatFitness({ scenarios, judge, runner });

// ---- PERSISTENT, DURABLE unified mind (shared with the GUI + voice-evolve) ----
const MIND_DIR = process.env.OMEGA_MIND_DIR ?? join(homedir(), ".omega", "mind");
mkdirSync(MIND_DIR, { recursive: true });
const mind = createLocalUnifiedMind(MIND_DIR);

// ---- Bare seeds (the floor every cycle starts from; memory carries the accumulated best forward) ----
const base = {
  instructions: "You are a chat assistant.",
  toolNames: ["calculator", "lookup"],
  temperature: 0.2,
  toolConcurrency: 1,
  maxTurns: 4,
  traits: []
};
const bareSeeds = () => [
  { id: "seed-a", genome: { ...base } },
  { id: "seed-b", genome: { ...base, instructions: "You are a brief assistant.", maxTurns: 5 } },
  { id: "seed-c", genome: { ...base, temperature: 0.4 } }
];

// Snapshot the PRIOR best from the durable mind BEFORE this cycle, so we can report the compounding step.
const before = await recallChatElitesFromMind(mind);
const priorBest = before.elites[0] ?? null;

console.log(`\n=== Omega chat-evolution — ONE COMPOUNDING CYCLE (model: ${MODEL}) ===`);
console.log(`Durable mind dir: ${MIND_DIR}  (set OMEGA_MIND_DIR to change)`);
console.log(`Prior best in mind: ${priorBest ? `fitness ${priorBest.fitness.toFixed(4)}, traits=[${priorBest.genome.traits.join(", ")}]` : "(none — fresh mind)"}`);
console.log(`Elites accumulated so far: ${before.elites.length} | Winning traits on shared plane: ${before.winningTraits.length}`);
console.log(`Scenarios (${scenarios.length}): ${scenarios.map((s) => `${s.id}[${s.competence}]`).join(", ")}`);

const t0 = Date.now();
const result = await evolveChatPopulation({
  seeds: bareSeeds(),
  fitness,
  generations: 2,
  branchStore: createInMemoryBranchStore(),
  carryingCapacity: 3,
  offspringPerParent: 1,
  mind,
  recallFromMind: true
});
const secs = ((Date.now() - t0) / 1000).toFixed(1);

console.log(`\n---- THIS CYCLE (${secs}s) ----`);
console.log(`Recalled from mind:    ${result.recalledElites.length} elite(s), ${result.recalledTraits.length} winning trait(s)`);
console.log(`Seed mean fitness:     ${result.seedMeanFitness.toFixed(4)}`);
console.log(`Best evolved fitness:  ${result.bestFitness.toFixed(4)}`);
if (result.bestGenome) {
  console.log(`Best config:           traits=[${result.bestGenome.traits.join(", ")}] tools=[${result.bestGenome.toolNames.join(", ")}] toolConcurrency=${result.bestGenome.toolConcurrency} maxTurns=${result.bestGenome.maxTurns}`);
}

console.log("\n==== COMPOUNDING ACROSS INVOCATIONS (the persistent-mind point) ====");
if (priorBest) {
  const delta = result.bestFitness - priorBest.fitness;
  console.log(`Prior best -> this best: ${priorBest.fitness.toFixed(4)} -> ${result.bestFitness.toFixed(4)}  (${delta >= 0 ? "+" : ""}${delta.toFixed(4)}, ${delta >= 0 ? "did NOT regress" : "REGRESSED"})`);
} else {
  console.log(`First cycle on this mind — run again to see it compound (it recalls THIS best next time).`);
}

// Read back the durable artifact: the elites accumulated in the persistent mind (the GUI reads these).
const after = await recallChatElitesFromMind(mind);
console.log(`\n---- PERSISTED IN DURABLE MIND (${MIND_DIR}) ----`);
console.log(`Chat elites accumulated: ${after.elites.length} | Winning traits on shared plane: [${after.winningTraits.join(", ")}]`);
console.log(`Re-run this command to add another compounding cycle.`);
