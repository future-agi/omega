import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createOmega } from "./framework.js";
import { createOmegaOpenAISpeechProvider } from "./speech.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import { createLiveModel } from "./testing/live-model.js";
import { textPdfBase64 } from "./testing/live-media-fixtures.js";
import type { ContentPart, ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

/**
 * LIVE: the native Vertex Gemini provider (`createVertexGeminiStreamingProvider`, `:streamGenerateContent`), the
 * route the model registry declares for Vertex, which the matrix files never reach (they run the OpenAI-compatible
 * endpoint). Asserted on Omega's side: the native stream delivers text while the model is still generating (the
 * first delta well before the end) and the deltas join to the answer; a PDF file part and an audio part reach the
 * model natively and the answer carries the word only they hold. The compatible endpoint's stream is timed beside
 * it, which is the evidence for the known-issues entry about that endpoint. Four Vertex calls; the audio is spoken
 * by OpenAI's hosted text-to-speech when OPENAI_API_KEY is set.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_VERTEX_CREDS=<key file> pnpm --filter @omega/core exec vitest run src/vertex-gemini-native.live.test.ts
 */
const credsPath = process.env.OMEGA_VERTEX_CREDS?.trim();
const enabled = process.env.OMEGA_LIVE_MATRIX === "1" && credsPath !== undefined && credsPath !== "";
const MODEL = process.env.OMEGA_LIVE_MODEL_VERTEX ?? "gemini-3.5-flash";
const TIMEOUT = 180_000;

function nativeProvider(): ModelProvider {
  const sa = JSON.parse(readFileSync(credsPath!, "utf8")) as { client_email: string; private_key: string; project_id: string; token_uri?: string };
  return createVertexGeminiStreamingProvider({
    serviceAccount: { client_email: sa.client_email, private_key: sa.private_key, ...(sa.token_uri ? { token_uri: sa.token_uri } : {}) },
    project: process.env.OMEGA_VERTEX_PROJECT || sa.project_id,
    location: process.env.OMEGA_VERTEX_LOCATION || "global",
    model: MODEL,
    reasoningEffort: ""
  });
}

const ask = (provider: ModelProvider, content: ContentPart[]): Promise<{ content: unknown }> =>
  provider.generate({
    agent: { id: "ask", name: "ask", instructions: "Answer exactly as asked.", model: provider.id, tools: [] },
    messages: [{ role: "user", content }],
    tools: [],
    modalities: ["text", "file", "audio"],
    maxOutputTokens: 256
  } as unknown as ModelRequest);

/** Time a streamed run: when the first delta and the completion arrived, from the start. */
async function timedStream(provider: ModelProvider): Promise<{ firstDeltaMs: number; totalMs: number; deltas: string[]; content: string; fallback: boolean }> {
  const app = createOmega({ providers: [provider], agents: [{ id: "a", name: "a", instructions: "Write about 250 words in plain prose, no headings.", model: provider.id }], defaultAgent: "a" });
  const started = performance.now();
  let firstDeltaMs = -1;
  const deltas: string[] = [];
  let fallback = false;
  const out = await app.run("Describe the sea at length.", {
    onModelStreamEvent: (event: ModelStreamEvent) => {
      if (event.kind === "model.stream.delta") {
        if (firstDeltaMs < 0) firstDeltaMs = performance.now() - started;
        deltas.push(String(event.content));
      }
      if (event.kind === "model.stream.completed" && event.metadata?.fallback === true) fallback = true;
    }
  });
  return { firstDeltaMs, totalMs: performance.now() - started, deltas, content: String(out.content), fallback };
}

describe.skipIf(!enabled)(`native Vertex Gemini provider (${MODEL})`, () => {
  it("streams while the model is still generating: the first delta arrives well before the end", { timeout: TIMEOUT }, async () => {
    const native = await timedStream(nativeProvider());
    expect(native.fallback).toBe(false);
    expect(native.deltas.length).toBeGreaterThan(3);
    expect(native.deltas.join("").trim()).toBe(native.content.trim());
    expect(native.firstDeltaMs).toBeGreaterThan(0);
    expect(native.firstDeltaMs, `first delta at ${Math.round(native.firstDeltaMs)} ms of ${Math.round(native.totalMs)} ms`).toBeLessThan(native.totalMs * 0.6);
    // The compatible endpoint, timed the same way: the evidence for the known-issues entry (not an Omega assertion).
    const compat = await timedStream(createLiveModel(`vertex:${MODEL}`, { env: process.env }));
    console.info(`[vertex-native.live] native: first delta ${Math.round(native.firstDeltaMs)} ms of ${Math.round(native.totalMs)} ms, ${native.deltas.length} deltas; ` +
      `compatible: first delta ${Math.round(compat.firstDeltaMs)} ms of ${Math.round(compat.totalMs)} ms, ${compat.deltas.length} deltas, fallback ${compat.fallback}`);
  });

  it("a PDF file part reaches the model and the answer quotes the word inside it", { timeout: TIMEOUT }, async () => {
    const out = await ask(nativeProvider(), [
      { type: "text", text: "What is the code word in the attached PDF? Reply with the word only." },
      { type: "file", data: textPdfBase64("The code word is OSPREY"), mimeType: "application/pdf", filename: "note.pdf" } as ContentPart
    ]);
    expect(String(out.content).toUpperCase()).toContain("OSPREY");
  });

  it.skipIf(!process.env.OPENAI_API_KEY)("an audio part reaches the model and the answer names the word spoken in it", { timeout: TIMEOUT }, async () => {
    const tts = createOmegaOpenAISpeechProvider({ id: "openai-hosted", baseUrl: "https://api.openai.com/v1", apiKey: process.env.OPENAI_API_KEY!, speechModel: "gpt-4o-mini-tts" });
    const spoken = await tts.synthesize({ text: "The code word is pelican.", format: "wav" });
    expect(new TextDecoder().decode(spoken.audio.slice(0, 4))).toBe("RIFF");
    const out = await ask(nativeProvider(), [
      { type: "text", text: "Listen to the attached audio. What is the code word? Reply with the word only." },
      { type: "audio", data: Buffer.from(spoken.audio).toString("base64"), mimeType: "audio/wav" }
    ]);
    expect(String(out.content).toLowerCase()).toContain("pelican");
  });
});
