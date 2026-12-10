// A scripted model host for the learning-loop example, served by content (routed replay). It plays
// the base model and every candidate the loop trains: EchoOmegaTrainer trains nothing, so a wrapper
// records each candidate's training file, and the host answers a question correctly only when the
// model it is called as was trained on that topic. A candidate knows only its own training file,
// which is how the second candidate "forgets" shipping. No key and no network.
import { EchoOmegaTrainer, type OmegaTrainer } from "@omega/core";
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";
import { REFUNDS, SHIPPING } from "./weak-task-to-adaptation.ts";

export const MODEL = "openai:gpt-4o-mini";
const ANSWERS = new Map([...SHIPPING, ...REFUNDS]);

export function billingHost() {
  const trainedOn = new Map<string, string>();
  const echo = new EchoOmegaTrainer({ at: "2026-09-27T09:00:00.000Z" });
  const trainer: OmegaTrainer = {
    trainerId: echo.trainerId,
    async train(input) {
      const result = await echo.train(input);
      trainedOn.set(result.candidateModelId, input.jsonl);
      return result;
    }
  };
  const responder = (view: ModelRequestView): ReplyOptions => {
    const question = lastUserText(view);
    const topic = /refund/i.test(question) ? "refunds" : "shipping";
    const knows = (trainedOn.get(view.model) ?? "").includes(`eval ${topic}/`);
    return { text: knows ? (ANSWERS.get(question) ?? "I am not sure.") : "I am not sure." };
  };
  return { trainer, responder, trainedOn };
}
