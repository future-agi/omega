// The Vertex AI media providers: Veo for video, Cloud Text-to-Speech for speech.
// Each reads a service-account key, mints its own access token, and calls one Vertex endpoint.
// Plug them into the deliverable store as its video and audio ports.
import { readFileSync } from "node:fs";
import {
  buildDeliverableGemini,
  createVertexTtsProvider,
  createVertexVeoProvider
} from "@omega/core";

export async function main() {
  const serviceAccount = JSON.parse(readFileSync(process.env.OMEGA_VERTEX_CREDS!, "utf8")); // (1)
  const project = process.env.GOOGLE_CLOUD_PROJECT ?? serviceAccount.project_id;
  const location = "us-central1"; // (2)

  const video = createVertexVeoProvider({
    serviceAccount, project, location, model: "veo-3.1-fast-generate-001",
    pollIntervalMs: 2_000, pollTimeoutMs: 120_000 // (3)
  });
  const audio = createVertexTtsProvider({ serviceAccount, project, location });
  const gemini = buildDeliverableGemini({ serviceAccount, project, model: "gemini-3.5-flash" });
  console.log(`providers: ${[video.id, audio.id, gemini.id].join(", ")}`);

  const clip = await video.generateVideo("Waves at the lighthouse", { durationSeconds: 5 }); // (4)
  console.log(`video: ${clip.mime}, ${clip.bytes.length} bytes`);
  const speech = await audio.generateAudio("The lighthouse opens at nine.", { kind: "speech" });
  console.log(`speech: ${speech.mime}, ${speech.bytes.length} bytes`);
  return { video, audio, gemini };
}

if (process.argv[1] === import.meta.filename) await main();
