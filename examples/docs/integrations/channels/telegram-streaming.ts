// Streaming a Telegram reply: the brain forwards the model's text deltas to onProgress, and the
// gateway sends the first one, edits it as the text grows, and edits in the final answer.
import { agent, createOmega, createProviderFromModel } from "@omega/core";
import { type GatewayBrain } from "@omega/gateway";

export function createStreamingBrain(): GatewayBrain {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Support desk",
        instructions: "Answer in one sentence.",
        model: "openai:gpt-4o-mini"
      })
    ]
  });
  return {
    async runTurn({ sessionKey, text, onProgress }) {
      let soFar = "";
      const result = await app.run(text, {
        sessionId: sessionKey,
        onModelStreamEvent: (event) => { // (1)
          if (event.kind === "model.stream.delta" && typeof event.content === "string") {
            soFar += event.content;
            onProgress?.(soFar); // (2)
          }
        }
      });
      return String(result.content);
    }
  };
}
