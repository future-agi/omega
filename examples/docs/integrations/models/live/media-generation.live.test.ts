// Media generation live smoke: one Imagen image and one Text-to-Speech clip on Vertex AI. Media calls
// are billed per image and per character, so the live run needs an explicit opt-in on top of the key
// file, and is skipped otherwise. The docs runner always skips it, even with both set, so CI never
// calls Vertex AI.
//
//   OMEGA_VERTEX_CREDS=/path/to/key.json OMEGA_LIVE_MEDIA=1 node --import tsx --test examples/docs/integrations/models/live/media-generation.live.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createVertexImagenProvider, createVertexTtsProvider, resolveVertexCredentialsPath } from "@omega/core";
import { liveGate } from "./smoke.ts";

const NEEDS = [["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS"], "OMEGA_LIVE_MEDIA"] as const;
const gate = liveGate("media generation", NEEDS);

/** The URL of each request, answered with one image or one clip, both a few stand-in bytes. */
function standIn(urls: string[]): typeof fetch {
  return async (input) => {
    const url = String(input);
    urls.push(url);
    const body = url.includes(":predict")
      ? { predictions: [{ bytesBase64Encoded: Buffer.from("png").toString("base64"), mimeType: "image/png" }] }
      : { audioContent: Buffer.from("mp3").toString("base64") };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
}

test("media live smoke, keyless: Imagen predicts in the region, Text-to-Speech on its own host", async () => {
  const urls: string[] = [];
  const serviceAccount = { client_email: "stand-in@example.com", private_key: "unused: tokenSource answers" };
  const shared = { serviceAccount, tokenSource: async () => "t", project: "p", location: "us-central1", fetch: standIn(urls) };
  const [image] = await createVertexImagenProvider({ ...shared, model: "imagen-4.0-fast-generate-001" }).generateImages("A lighthouse", {});
  const speech = await createVertexTtsProvider(shared).generateAudio("Open at nine.", { kind: "speech" });
  assert.equal(image?.mime, "image/png");
  assert.equal(speech.bytes.length > 0, true);
  assert.deepEqual(urls, [
    "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google/models/imagen-4.0-fast-generate-001:predict",
    "https://texttospeech.googleapis.com/v1/text:synthesize"
  ]);
  assert.deepEqual(liveGate("media generation", NEEDS, {}).missing, ["OMEGA_VERTEX_CREDS or OMEGA_VERTEX_SA or GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_LIVE_MEDIA"]);
});

test("media live smoke: one Imagen image and one speech clip", { skip: gate.skip, timeout: 180_000 }, async () => {
  const serviceAccount = JSON.parse(readFileSync(resolveVertexCredentialsPath()!, "utf8")) as { client_email: string; private_key: string; project_id: string };
  const shared = {
    serviceAccount,
    project: process.env.GOOGLE_CLOUD_PROJECT ?? serviceAccount.project_id,
    location: "us-central1"
  };
  const [image] = await createVertexImagenProvider({ ...shared, model: "imagen-4.0-fast-generate-001" }).generateImages("A lighthouse at dawn", { aspectRatio: "16:9" });
  const speech = await createVertexTtsProvider(shared).generateAudio("The lighthouse opens at nine.", { kind: "speech" });
  console.log(`image: ${image?.mime}, ${image?.bytes.length} bytes`);
  console.log(`speech: ${speech.mime}, ${speech.bytes.length} bytes`);
  assert.equal(image?.mime, "image/png");
  assert.ok((image?.bytes.length ?? 0) > 1000);
  assert.ok(speech.bytes.length > 1000);
});
