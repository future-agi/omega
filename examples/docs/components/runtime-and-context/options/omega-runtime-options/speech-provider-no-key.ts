// Run speech-provider.ts with no API key: the transcription endpoint answers with a fixed
// transcript, and the chat model's reply is recorded.
import { MODELS } from "../../../../_shared/models.ts";
import { installReplayFetch, markTestFetch, type RecordedRequest, type ReplayExchange, replyExchange } from "@omega/core/testing";
import { main as example } from "./speech-provider.ts";

export const TRANSCRIPT = "Where is my order 42?";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: "Order 42 ships today." }, { userIncludes: [TRANSCRIPT] })
];

/** Run `run` with the chat replay installed and the transcription endpoint answering `TRANSCRIPT`. */
export async function withTranscription(
  run: () => Promise<unknown>
): Promise<{ transcriptions: number; requests: readonly RecordedRequest[] }> {
  const replay = installReplayFetch({ exchanges: RECORDED });
  const chat = globalThis.fetch;
  let transcriptions = 0;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/audio/transcriptions")) {
      transcriptions += 1;
      return Response.json({ text: TRANSCRIPT });
    }
    return chat(input, init);
  }) as typeof fetch);
  try {
    await run();
    replay.assertDone();
    return { transcriptions, requests: replay.requests };
  } finally {
    replay.restore();
  }
}

export async function main() {
  return withTranscription(example);
}

if (process.argv[1] === import.meta.filename) await main();
