// The command behind the voice page's utterance output block: utterance-stream.ts fed a stand-in
// microphone (a question, a pause, more words, then silence) with a stand-in for the audio API.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/realtime/utterance-stream-output.ts
import { QUESTION_WITH_PAUSE, micFrames, micStream } from "./mic-frames.ts";
import { withSpeechApi } from "./speech-fake.ts";
import { main as transcribeMicrophone } from "./utterance-stream.ts";

export async function main() {
  const { result, calls } = await withSpeechApi(() => transcribeMicrophone(micStream(QUESTION_WITH_PAUSE)));
  console.log(`${micFrames(QUESTION_WITH_PAUSE).length} frames of 20 ms in, ${result.length} utterances out`);
  for (const call of calls) {
    const { model: _model, ...fields } = call.fields;
    console.log(`audio API ${call.api} ${JSON.stringify(fields)}`);
  }
  return { utterances: result, calls };
}

if (process.argv[1] === import.meta.filename) await main();
