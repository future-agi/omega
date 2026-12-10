// LIVE on Vertex: the audio deliverable end to end. Real Gemini writes the plan, real Cloud Text-to-Speech renders
// it, and the exported file is a real MP3 (frame sync or ID3 header, plausible length) that is byte for byte the
// clip embedded in the spec. Real Lyria music and Veo video are separate opt-ins because each run is billed per
// second of media: OMEGA_VERTEX_MUSIC_LIVE=1, OMEGA_VERTEX_VEO_LIVE=1.
//   OMEGA_VERTEX_CREDS=/path/to/sa.json pnpm --filter @omega/core exec vitest run src/harness-os/deliverables/audio-video.live.test.ts

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { resolveVertexCredentialsPath } from "../../vertex-credentials.js";
import { createVertexTtsProvider } from "../../vertex-tts.js";
import { createVertexVeoProvider } from "../../vertex-veo.js";
import { buildDeliverableGemini } from "./gemini.js";
import { audioGenerator } from "./audio/generator.js";
import { videoGenerator } from "./video/generator.js";
import type { ServiceAccount } from "../../vertex-auth.js";

const credsPath = resolveVertexCredentialsPath();
const sa = credsPath === undefined ? undefined : (JSON.parse(readFileSync(credsPath, "utf8")) as ServiceAccount & { project_id: string });
const live = sa !== undefined;

describe.skipIf(!live)("Vertex audio deliverable (real Gemini plan + real Cloud TTS)", () => {
  it("speaks the script as a real MP3 and exports exactly the embedded bytes", async () => {
    const gemini = buildDeliverableGemini({ serviceAccount: sa!, project: sa!.project_id, model: "gemini-3.5-flash" });
    const audio = createVertexTtsProvider({ serviceAccount: sa!, project: sa!.project_id, location: "us-central1" });
    const { spec } = await audioGenerator.generate(
      { prompt: "A 10-second spoken announcement that the Omega agent framework 1.0 is out. Speech mode." } as never,
      { gemini, audio } as never
    );
    expect(spec.metadata?.mediaUnavailable, `plan: ${JSON.stringify({ ...spec, clip: undefined })}`).toBeUndefined();
    const exported = await audioGenerator.export(spec, "mp3");
    const head = Buffer.from(exported.bytes.subarray(0, 3));
    const id3 = head.toString("latin1") === "ID3";
    const frameSync = head[0] === 0xff && (head[1]! & 0xe0) === 0xe0;
    expect(id3 || frameSync, `first bytes ${head.toString("hex")}`).toBe(true);
    expect(exported.bytes.length).toBeGreaterThan(5_000); // ~10 s of speech is far more than 5 KB
    expect(spec.clip!.dataUri.endsWith(Buffer.from(exported.bytes).toString("base64"))).toBe(true);
  }, 120_000);
});

describe.skipIf(!live || process.env.OMEGA_VERTEX_VEO_LIVE !== "1")("Vertex video deliverable (real Veo)", () => {
  it("renders the first shot as a real MP4 (ftyp box)", async () => {
    const gemini = buildDeliverableGemini({ serviceAccount: sa!, project: sa!.project_id, model: "gemini-3.5-flash" });
    const video = createVertexVeoProvider({ serviceAccount: sa!, project: sa!.project_id, location: "us-central1", model: process.env.OMEGA_VERTEX_VEO_MODEL ?? "veo-3.0-fast-generate-001" });
    const { spec } = await videoGenerator.generate({ prompt: "A four second shot of waves on a beach." } as never, { gemini, video } as never);
    expect(spec.metadata?.mediaUnavailable, JSON.stringify({ ...spec, clip: undefined })).toBeUndefined();
    const exported = await videoGenerator.export(spec, "mp4");
    expect(Buffer.from(exported.bytes.subarray(4, 8)).toString("latin1")).toBe("ftyp");
  }, 600_000);
});
