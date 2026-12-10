// RuntimeContextManagerOptions.metacognition, metacognitionTrigger and metacognitionTimeoutMs: a
// model-backed confidence check the manager consults after a tool turn, only when it sees trouble.
import {
  RuntimeContextManager,
  type MetacognitionPort,
  type RuntimeContextManagerOptions
} from "@omega/core";
import { contextEvents, readerApp } from "./reader.ts";

const THRESHOLDS = {
  compactAtTokenFraction: 0.7,
  stuckRepeatCount: 3,
  stallTurns: 6,
  maxFreshStarts: 2,
  consolidateAtEpisodicPressure: 1_000_000
};

const judge: MetacognitionPort = {
  id: "confidence-judge",
  async assessConfidence() { // (1)
    return { confidence: 0.9, rationale: "The agent is reading the right pages." };
  }
};

const slowJudge: MetacognitionPort = {
  id: "slow-judge",
  assessConfidence: () =>
    new Promise((resolve) => setTimeout(() => resolve({ confidence: 0.9, rationale: "late" }), 300))
};

async function run(options: Partial<RuntimeContextManagerOptions>) {
  const contextManager = new RuntimeContextManager({
    windowMax: 10_000,
    thresholds: THRESHOLDS,
    ...options
  });
  const { app, trace } = readerApp(contextManager);
  await app.run("Read page 1.");
  return contextEvents(trace);
}

export async function main() {
  const onTrouble = await run({ metacognition: judge }); // (2)
  const raised = await run({
    metacognition: judge,
    metacognitionTrigger: { repeatCount: 3 } // (3)
  });
  const always = await run({ metacognition: judge, metacognitionTrigger: "always" });
  const timedOut = await run({
    metacognition: slowJudge,
    metacognitionTrigger: "always",
    metacognitionTimeoutMs: 50 // (4)
  });
  return { onTrouble, raised, always, timedOut };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
