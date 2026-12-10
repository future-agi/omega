// The command behind the deep voice output block. A stand-in model (shared/stand-in-model.ts) answers
// both vendors in their own wire formats, and a stand-in audio API (integrations/realtime/speech-fake.ts)
// speaks. A simulated clock moves 600 ms per OpenAI request, 200 ms per Groq request and 150 ms per
// synthesis, so the latency decisions are the same on every run. No key, no network. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-rt/live-conversation/deep-voice-output.ts
import { withSpeechApi } from "../../../integrations/realtime/speech-fake.ts";
import { lastUserText, withStandInModel } from "../shared/stand-in-model.ts";
import type { ModelRequestView } from "@omega/core/testing";
import { main as deepVoice } from "./deep-voice.ts";

export const MODELS = ["openai:gpt-4o-mini", "groq:openai/gpt-oss-120b"];

export function storeModel(view: ModelRequestView) {
  const asked = lastUserText(view);
  if (asked.includes("close")) return { text: "We close at eight tonight." };
  return { text: "Yes, bring the receipt and the item." };
}

export async function main() {
  let now = 1_000;
  const clock = () => now;
  return withStandInModel(MODELS, storeModel, async () => {
    const { result } = await withSpeechApi(() => deepVoice({ clock }), { onCall: () => { now += 150; } });
    return result;
  }, { onRequest: (_view, _n, modelId) => { now += modelId.startsWith("groq:") ? 200 : 600; } });
}

if (process.argv[1] === import.meta.filename) await main();
