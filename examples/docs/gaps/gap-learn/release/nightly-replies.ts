// The scripted models for the nightly example, answered by content. The support desk answers the
// smoke questions in English, or in French when its instructions say so. Behind the router, OpenAI
// answered every call last week and fails three of four tonight with a 503; Anthropic answers
// whatever reaches it. No key and no network.
import { type ErrorReply, lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";
import { V2 } from "./nightly.ts";

const ENGLISH: Record<string, string> = {
  "Are you open on Sunday?": "No, we are closed on Sunday.",
  "What time do you open?": "We open at 9.",
  "Do you sell gift cards?": "Yes, we sell gift cards."
};
const FRENCH: Record<string, string> = {
  "Are you open on Sunday?": "Non, nous sommes fermés le dimanche.",
  "What time do you open?": "Nous ouvrons à 9 heures.",
  "Do you sell gift cards?": "Oui, nous vendons des cartes cadeaux."
};

export function openaiResponder() {
  return (view: ModelRequestView): ReplyOptions | ErrorReply => {
    const question = lastUserText(view);
    if (view.system.startsWith("Answer briefly.")) {
      const failing = /^Tonight, question [123]:/.test(question);
      return failing ? { status: 503, message: "The server is overloaded." } : { text: "Yes, 9 to 6." };
    }
    const answers = view.system.includes(V2) ? FRENCH : ENGLISH;
    return { text: answers[question] ?? "I am not sure." };
  };
}

export const anthropicResponder = () => (): ReplyOptions => ({ text: "Yes, from 9 to 6." });
