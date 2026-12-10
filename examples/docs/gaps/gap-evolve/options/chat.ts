// Options of the chat-evolution functions: whether temperature reaches the agent spec, how a
// scenario weighs its check against the judge, and how a second cycle starts from the first
// cycle's best by recalling it from the persistent mind. The runner and judge here are plain code.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInMemoryBranchStore, createLocalUnifiedMind } from "@omega/core";
import {
  createChatFitness,
  evolveChatPopulation,
  genomeToAgent,
  type ChatGenome
} from "@omega/core/evolution";

const GENOME: ChatGenome = {
  instructions: "You are a support assistant.", toolNames: [], temperature: 0.7,
  toolConcurrency: 2, maxTurns: 4, traits: ["trait:concise"]
};

export async function main() {
  const lines: string[] = [];
  for (const actuateTemperature of [true, false]) { // (1)
    const { spec } = genomeToAgent(GENOME, [], "openai:gpt-4o-mini", { actuateTemperature });
    const temperature = spec.temperature ?? "not set";
    lines.push(`actuateTemperature ${actuateTemperature}: temperature ${temperature}, ` +
      `toolConcurrency ${spec.toolConcurrency}`);
  }

  for (const checkWeight of [1, 0.5, 0]) { // (2)
    const fitness = createChatFitness({
      scenarios: [{
        id: "s", competence: "conciseness", prompt: "hi", judgeRubric: "-", checkWeight,
        check: () => 1
      }],
      runner: { run: () => ({ text: "Hi.", toolCalls: [], errored: false }) },
      judge: { score: () => 0.2 }
    });
    const { successRate } = await fitness(GENOME);
    lines.push(`checkWeight ${checkWeight}: fitness ${successRate.toFixed(2)}`);
  }

  const mind = createLocalUnifiedMind(mkdtempSync(join(tmpdir(), "mind-")));
  const fitness = createChatFitness({
    scenarios: [{
      id: "s", competence: "conciseness", prompt: "hi", judgeRubric: "-", checkWeight: 1,
      check: (run) => (run.text === "short" ? 1 : 0.4)
    }],
    runner: {
      run: ({ genome }) => ({
        text: genome.traits.includes("trait:concise") ? "short" : "long",
        toolCalls: [],
        errored: false
      })
    },
    judge: { score: () => 0 }
  });
  for (const cycle of [1, 2]) { // (3)
    const result = await evolveChatPopulation({
      seeds: [{ id: "base", genome: { ...GENOME, traits: [] } }],
      fitness, generations: 2, branchStore: createInMemoryBranchStore(), mind,
      mutationTraits: ["trait:concise"], recallFromMind: true, recallLimit: 1
    });
    lines.push(`cycle ${cycle}: recalled ${result.recalledElites.length} elite(s), ` +
      `seed mean ${result.seedMeanFitness.toFixed(2)}, best ${result.bestFitness.toFixed(2)}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
