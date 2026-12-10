/**
 * `typedResolutionBeforeRefusal`: when the answerer refuses, a deterministic step may resolve the
 * question from the memories the prompt carried. Here the model refuses both times.
 */
import {
  answerQuestion,
  type JudgeModel,
  type MemoryEvalCorpusItem,
  type MemoryEvalQuestion
} from "@omega/memory/eval";

const said = (id: string, text: string, timestamp: string): MemoryEvalCorpusItem => ({
  id,
  sessionId: "s",
  text,
  timestamp
});
const corpus = [
  said("a", "My favourite colour is blue.", "9:00 am on 2 May, 2023"),
  said("b", "My favourite colour is green now.", "2:00 pm on 15 May, 2023")
];
const question: MemoryEvalQuestion = {
  id: "q",
  text: "What is my favourite colour?",
  goldAnswer: "green",
  questionType: "knowledge-update",
  evidenceIds: ["a", "b"]
};

/** A stand-in answerer that always refuses. */
const refuses: JudgeModel = { id: "refuses", complete: async () => "no information available" };

export async function main() {
  const ranked = ["a", "b"];
  const withStep = await answerQuestion(refuses, question, ranked, corpus, { contextK: 2 }); // (1)
  const without = await answerQuestion(refuses, question, ranked, corpus, {
    contextK: 2,
    typedResolutionBeforeRefusal: false // (2)
  });
  console.log(`default: ${withStep.answer}`);
  console.log(`off: ${without.answer}`);
  return { withStep, without };
}

if (process.argv[1] === import.meta.filename) await main();
