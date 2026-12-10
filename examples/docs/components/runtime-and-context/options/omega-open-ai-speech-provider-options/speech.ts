// OmegaOpenAISpeechProviderOptions: where a speech provider sends audio, with which models and voice.
// `fetch` is replaced by a function that records each request and answers as the API would.
import { createOmegaOpenAISpeechProvider } from "@omega/core";

export async function main() {
  const requests: string[] = [];
  const api: typeof fetch = async (url, init) => { // (1)
    const headers = init?.headers as Record<string, string>;
    const body = init?.body;
    const form = body instanceof FormData ? body : undefined;
    const fields = form === undefined
      ? JSON.parse(String(body))
      : Object.fromEntries(["file", "model", "language", "prompt"].filter((key) => form.has(key)).map((key) => {
          const value = form.get(key)!;
          return [key, typeof value === "string" ? value : `<${value.type} ${value.name}>`];
        }));
    requests.push(`${String(url)} ${headers.authorization} ${headers["x-team"]} ${JSON.stringify(fields)}`);
    return String(url).endsWith("/audio/transcriptions")
      ? Response.json({ text: "Where is order 42?" })
      : new Response(new Uint8Array([82, 73, 70, 70]), { headers: { "content-type": "audio/wav" } });
  };
  const speech = createOmegaOpenAISpeechProvider({
    id: "voice-desk",
    baseUrl: "https://speech.example.com/v1/", // (2)
    apiKey: "demo-key",
    transcribeModel: "whisper-large-v3", // (3)
    speechModel: "tts-1",
    voice: "nova",
    defaultHeaders: { "x-team": "support" }, // (4)
    fetch: api
  });
  const heard = await speech.transcribe({
    audio: new Uint8Array([82, 73, 70, 70]),
    filename: "call.wav",
    mimeType: "audio/wav",
    language: "en", // (5)
    prompt: "Order numbers are digits."
  });
  const spoken = await speech.synthesize({ text: "Order 42 ships today.", format: "wav", speed: 1.1 }); // (6)
  await speech.synthesize({ text: "Goodbye.", model: "tts-1-hd", voice: "alloy" });
  const lines = [
    `transcript: ${heard.text}`,
    `audio:      ${spoken.audio.byteLength} bytes, ${spoken.contentType}`,
    ...requests
  ];
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
