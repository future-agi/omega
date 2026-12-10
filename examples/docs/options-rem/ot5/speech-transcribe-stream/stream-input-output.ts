// Run stream-input.ts on a two-chunk call and print what each transcription request carried.
import { stream, withAudioApi } from "./audio-api.ts";
import { main as example } from "./stream-input.ts";

export async function main() {
  const { result, requests } = await withAudioApi(() =>
    example(stream("this is Ana Ruiz", "about my refund"), new AbortController().signal));
  for (const request of requests) {
    const { model, language, prompt } = request.fields;
    console.log(`request: file ${request.file}; model ${model}; language ${language}; prompt "${prompt}"`);
  }
  console.log(`heard: ${result.join(" | ")}`);
  return { result, requests };
}

if (process.argv[1] === import.meta.filename) await main();
