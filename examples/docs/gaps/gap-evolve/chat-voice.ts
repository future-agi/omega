// Production "Evolution and self-improvement", chat and voice agents: a population of chat-agent
// configurations is scored on scenarios by deterministic checks and a model judge; the fittest
// breed; winning traits go to a persistent mind on disk. A voice population then starts from that
// mind and adopts the chat traits that apply to speech.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createInMemoryBranchStore,
  createLocalUnifiedMind,
  createProviderFromModel,
  tool
} from "@omega/core";
import { // (1)
  createChatFitness,
  createLiveChatCandidateRunner,
  createLlmChatJudge,
  evolveChatPopulation,
  type ChatScenario
} from "@omega/core/evolution";
import {
  createVoiceFitness,
  evolveVoicePopulation,
  recallVoiceElitesFromMind
} from "@omega/core/evolution";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order's shipping status.",
  inputSchema: { id: "number" },
  execute: ({ id }: { id: number }) => ({ id, status: "shipped" })
});

const SCENARIOS: ChatScenario[] = [ // (2)
  {
    id: "status", competence: "tool-use", prompt: "Where is order 42?", checkWeight: 0.7,
    check: (run) => (run.toolCalls.includes("lookup_order") ? 1 : 0),
    judgeRubric: "Does the reply state the order's real status?"
  },
  {
    id: "brief", competence: "conciseness", prompt: "Greet me in at most three words.",
    checkWeight: 0.7,
    check: (run) => (run.text.trim().split(/\s+/).length <= 3 ? 1 : 0),
    judgeRubric: "Is the greeting friendly and at most three words?"
  }
];
const SUPPORT = {
  instructions: "You are a support assistant.", toolNames: ["lookup_order"],
  temperature: 0.2, toolConcurrency: 1, maxTurns: 4, traits: []
};
const PHONE = {
  instructions: "You answer the phone.", toolNames: [], temperature: 0.2, toolConcurrency: 1,
  maxTurns: 2, latencyBudgetMs: 600, asrWerTolerance: 0.2, traits: []
};

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const providers = [createProviderFromModel(model)];
  const mind = createLocalUnifiedMind(mkdtempSync(join(tmpdir(), "mind-"))); // (3)

  const chat = await evolveChatPopulation({
    seeds: [{ id: "support", genome: SUPPORT }],
    fitness: createChatFitness({ // (4)
      scenarios: SCENARIOS,
      runner: createLiveChatCandidateRunner({ tools: [lookupOrder], model, providers }),
      judge: createLlmChatJudge({ model, providers })
    }),
    generations: 3,
    carryingCapacity: 2,
    mutationTraits: ["trait:cite-tools", "trait:concise"], // (5)
    branchStore: createInMemoryBranchStore(),
    mind
  });
  const best = chat.population.bestFitnessByGeneration.map((f) => f.toFixed(2)).join(" -> ");
  console.log(`chat best fitness by generation: ${best}`);
  const traits = chat.bestGenome?.traits.join(", ");
  console.log(`chat best: [${traits}] fitness ${chat.bestFitness.toFixed(3)}`);
  console.log(`published to the mind: ${chat.publishedTraits.join(", ")}`);

  const recalled = await recallVoiceElitesFromMind(mind); // (6)
  console.log(`voice may adopt: ${recalled.crossModuleTraits.join(", ")}`);
  const voice = await evolveVoicePopulation({
    seeds: [{ id: "phone", genome: PHONE }],
    fitness: createVoiceFitness({ // (7)
      scenarios: [{
        id: "short", competence: "spoken-conciseness", prompt: "hi uh can you hear me",
        check: (run) => (run.text.split(" ").length <= 4 ? 1 : 0),
        judgeRubric: "brief", checkWeight: 1
      }],
      runner: {
        run: ({ genome }) => ({
          toolCalls: [], errored: false, responseLatencyMs: 300,
          text: genome.traits.includes("trait:concise") ? "I hear you." : "Yes, I hear you well."
        })
      },
      judge: { score: () => 1 }
    }),
    generations: 1,
    branchStore: createInMemoryBranchStore(),
    mind,
    recallFromMind: true
  });
  console.log(`voice adopted: ${voice.adoptedCrossModuleTraits.join(", ")}; ` +
    `seed fitness ${voice.seedMeanFitness.toFixed(2)}`);
  return { chat, voice };
}

if (process.argv[1] === import.meta.filename) await main();
