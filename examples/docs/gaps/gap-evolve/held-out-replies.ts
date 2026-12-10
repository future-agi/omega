// The recorded solver turns of the held-out example: two right answers and one wrong one.
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";
const ANSWERS: Record<string, string> = {
  "What is the capital of Australia?": "Canberra.",
  "How many sides does a hexagon have?": "6",
  "Which element has the symbol W?": "Wolframite"
};

export function responder() {
  return (view: ModelRequestView): ReplyOptions => {
    const answer = ANSWERS[lastUserText(view)];
    if (answer === undefined) throw new Error(`no recorded turn for: ${lastUserText(view)}`);
    return { text: answer };
  };
}
