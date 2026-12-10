// The recorded model turns of the chat-and-voice example. A candidate answers according to the
// directives its traits add to its instructions; the judge scores the reply it is shown.
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";
const CITE_TOOLS = "When a tool can answer, CALL it rather than guessing";
const CONCISE = "Be concise: prefer the shortest reply that fully answers.";

export function responder() {
  return (view: ModelRequestView): ReplyOptions => {
    const prompt = lastUserText(view);
    if (view.system.startsWith("You are a strict, fair chat-quality judge")) {
      const reply = prompt.split("CANDIDATE REPLY:\n")[1] ?? "";
      return { text: /shipped/.test(reply) ? "1" : /^Hi there/.test(reply) ? "0.9" : "0.3" };
    }
    if (prompt === "Where is order 42?") {
      if (view.toolResults.length > 0) return { text: "Order 42 has shipped." };
      if (view.system.includes(CITE_TOOLS)) {
        return { toolCalls: [{ id: "call_1", name: "lookup_order", arguments: { id: 42 } }] };
      }
      return { text: "It is probably on its way!" };
    }
    if (prompt === "Greet me in at most three words.") {
      return { text: view.system.includes(CONCISE) ? "Hi there!" : "Hello! How can I help you today?" };
    }
    throw new Error(`no recorded turn for: ${prompt.slice(0, 80)}`);
  };
}
