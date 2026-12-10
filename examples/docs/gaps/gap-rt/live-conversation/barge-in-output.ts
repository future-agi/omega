// The command behind the barge-in output block. A stand-in model (shared/stand-in-model.ts) keeps the
// caller's request open until the barge-in aborts it, then answers the supervisor with a lookup_order
// call and a sentence; a stand-in audio API (integrations/realtime/speech-fake.ts) speaks it. A
// simulated clock moves 350 ms per model request and 140 ms per synthesis, so the latency budget
// is the same on every run. No key, no network. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-rt/live-conversation/barge-in-output.ts
import { withSpeechApi } from "../../../integrations/realtime/speech-fake.ts";
import { lastUserText, withStandInModel } from "../shared/stand-in-model.ts";
import type { ModelRequestView } from "@omega/core/testing";
import { main as bargeIn } from "./barge-in.ts";

export const MODEL = "openai:gpt-4o-mini";

export function deskModel(view: ModelRequestView) {
  if (lastUserText(view).includes("Where is order 88")) return "hold" as const;
  if (view.toolResults.length === 0) {
    return { toolCalls: [{ id: "call_1", name: "lookup_order", arguments: { orderId: "88" } }] };
  }
  return { text: "Order 88 is cancelled and the refund has been issued." };
}

export async function main() {
  let now = 1_000;
  const clock = () => now;
  return withStandInModel(MODEL, deskModel, async () => {
    const { result } = await withSpeechApi(() => bargeIn({ clock, model: MODEL }), {
      onCall: () => { now += 140; }
    });
    return result;
  }, { onRequest: () => { now += 350; } });
}

if (process.argv[1] === import.meta.filename) await main();
