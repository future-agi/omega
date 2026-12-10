// RuntimeContextManagerOptions.ports and maxChunks: a relevance judge decides, message by message,
// what of the older transcript a request carries; a chunker condenses what it marks "summarize".
import {
  RuntimeContextManager,
  type ChunkerPort,
  type Message,
  type RelevanceJudgePort
} from "@omega/core";
import { readerApp } from "./reader.ts";

export const HISTORY: Message[] = [
  { role: "user", content: "The budget for the launch is 40k." },
  { role: "assistant", content: "Noted the launch budget." },
  { role: "user", content: "It rained all week." },
  { role: "assistant", content: "Sorry about the weather." },
  { role: "user", content: "The launch is on 12 May." },
  { role: "assistant", content: "Noted the launch date." }
];

const relevanceJudge: RelevanceJudgePort = {
  id: "keyword-judge",
  async judge(_goal, item) {
    const recommendation = /rain|weather/.test(item.text) ? "reject" // (1)
      : /budget/.test(item.text) ? "summarize"
      : "admit-full";
    return { similarity: 1, informationValue: 1, reliability: 1, recommendation };
  }
};

const chunker: ChunkerPort = {
  id: "joining-chunker",
  async recode(items) { // (2)
    const chunk = items.map((item) => item.text).join(" ");
    const coversIds = items.map((item) => item.id);
    return { chunk, coversIds, estTokens: Math.ceil(chunk.length / 4) };
  }
};

async function runWith(maxChunks?: number) {
  const contextManager = new RuntimeContextManager({
    windowMax: 10_000,
    thresholds: {
      compactAtTokenFraction: 0.7,
      stuckRepeatCount: 3,
      stallTurns: 6,
      maxFreshStarts: 2,
      consolidateAtEpisodicPressure: 1_000_000
    },
    keepRecent: 2,
    ports: { relevanceJudge, chunker }, // (3)
    ...(maxChunks !== undefined ? { maxChunks } : {}) // (4)
  });
  const { app } = readerApp(contextManager);
  return app.run("What do we know about the launch?", { history: HISTORY });
}

export async function main() {
  return { judged: await runWith(), capped: await runWith(1) };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
