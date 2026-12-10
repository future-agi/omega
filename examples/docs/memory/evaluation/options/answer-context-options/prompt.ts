/**
 * `AnswerContextOptions`: how many recalled items reach the answerer, the instruction above them,
 * the date relative times are grounded to, and how the items are ordered and annotated.
 */
import {
  DEFAULT_TYPED_RESOLUTION_BEFORE_REFUSAL,
  PLAIN_ANSWERER_PROMPT,
  buildAnswerPrompt,
  type MemoryEvalCorpusItem,
  type MemoryEvalQuestion
} from "@omega/memory/eval";

const item = (id: string, text: string, timestamp: string): MemoryEvalCorpusItem => ({
  id,
  sessionId: "s",
  text,
  timestamp
});
const corpus = [
  item("m2", "Yesterday we moved the launch back two weeks.", "2:00 pm on 15 May, 2023"),
  item("m1", "The launch is planned for 1 June.", "9:00 am on 2 May, 2023"),
  item("m3", "The office printer is fixed.", "4:00 pm on 20 May, 2023")
];
const question: MemoryEvalQuestion = {
  id: "q",
  text: "When is the launch?",
  goldAnswer: "15 June",
  questionType: "temporal",
  evidenceIds: ["m1", "m2"]
};
const ranked = ["m2", "m1", "m3"];

export async function main() {
  const shipped = buildAnswerPrompt(question, ranked, corpus, { contextK: 2 }); // (1)
  const custom = buildAnswerPrompt(question, ranked, corpus, {
    contextK: 3,
    instruction: PLAIN_ANSWERER_PROMPT, // (2)
    referenceDate: "1 July 2023", // (3)
    ordering: "legacy-string-compare", // (4)
    eventTimeResolution: "annotate" // (5)
  });
  console.log(shipped.prompt);
  return { shipped, custom, typedDefault: DEFAULT_TYPED_RESOLUTION_BEFORE_REFUSAL };
}

if (process.argv[1] === import.meta.filename) await main();
