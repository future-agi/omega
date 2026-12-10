// The command behind the output block of the chat-and-voice example: it runs the example against
// the recorded replies its test uses (no key, no network) and prints what the example prints.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-evolve/chat-voice-output.ts
import { withRoutedReplay } from "@omega/core/testing";
import { MODEL, responder } from "./chat-voice-replies.ts";
import { main as example } from "./chat-voice.ts";

export async function main(): Promise<unknown> {
  const { result } = await withRoutedReplay(MODEL, responder(), () => example(MODEL));
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
