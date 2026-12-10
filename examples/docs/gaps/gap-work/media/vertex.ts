// The Vertex AI media providers: Imagen for images, Veo for video, Cloud Text-to-Speech for speech.
// Each reads a service-account key, mints its own access token, and calls one Vertex endpoint.
// Plug them into the deliverable store as its image, video and audio ports.
import { readFileSync } from "node:fs";
import {
  buildDeliverableGemini,
  createVertexImagenProvider,
  createVertexTtsProvider,
  createVertexVeoProvider
} from "@omega/core";

export async function main() {
  const serviceAccount = JSON.parse(readFileSync(process.env.OMEGA_VERTEX_CREDS!, "utf8")); // (1)
  const project = process.env.GOOGLE_CLOUD_PROJECT ?? serviceAccount.project_id;
  const location = "us-central1"; // (2)

  const images = createVertexImagenProvider({
    serviceAccount, project, location, model: "imagen-4.0-fast-generate-001"
  });
  const video = createVertexVeoProvider({
    serviceAccount, project, location, model: "veo-3.0-fast-generate-001",
    pollIntervalMs: 2_000, pollTimeoutMs: 120_000 // (3)
  });
  const audio = createVertexTtsProvider({ serviceAccount, project, location });
  const gemini = buildDeliverableGemini({ serviceAccount, project, model: "gemini-3.5-flash" });
  console.log(`providers: ${[images.id, video.id, audio.id, gemini.id].join(", ")}`);

  const [picture] = await images.generateImages("A lighthouse at dawn", { aspectRatio: "16:9" });
  console.log(`image: ${picture?.mime}, ${picture?.bytes.length} bytes`);
  const clip = await video.generateVideo("Waves at the lighthouse", { durationSeconds: 5 }); // (4)
  console.log(`video: ${clip.mime}, ${clip.bytes.length} bytes`);
  const speech = await audio.generateAudio("The lighthouse opens at nine.", { kind: "speech" });
  console.log(`speech: ${speech.mime}, ${speech.bytes.length} bytes`);
  return { images, video, audio, gemini };
}

if (process.argv[1] === import.meta.filename) await main();
