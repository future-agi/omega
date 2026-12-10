// Integrations "Media generation", minimal example: the image engine asks a text model to art-direct
// the brief, then asks an image port for the picture. The port here is a stub; without any port the
// engine still returns the plan, marked as having no image.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createArtifactFs,
  createDeliverableRegistry,
  createDeliverableStore,
  createProviderFromModel,
  imageGenerator,
  type ImageProvider
} from "@omega/core";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const stubImages: ImageProvider = { // (1)
    id: "stub-images",
    generateImages: async () => [{ bytes: PNG_1X1, mime: "image/png" }]
  };
  const registry = createDeliverableRegistry();
  registry.register(imageGenerator);
  const shared = {
    artifactFs: createArtifactFs({ root: mkdtempSync(join(tmpdir(), "media-")) }),
    registry,
    gemini: createProviderFromModel(model) // (2)
  };
  const withPort = createDeliverableStore({ ...shared, image: stubImages }); // (3)
  const noPort = createDeliverableStore(shared);
  const request = {
    kind: "image" as const,
    prompt: "A hero image for a bakery's autumn menu",
    options: { aspectRatio: "16:9" }
  };

  const drawn = await withPort.create(request);
  const file = await withPort.export(drawn.id, "png");
  console.log(`with a port:    "${drawn.title}", ${file.filename} (${file.bytes.length} bytes)`);

  const planned = await noPort.create(request);
  const spec = planned.spec as { prompt: string; metadata: { mediaUnavailable?: boolean } };
  const missing = spec.metadata.mediaUnavailable;
  console.log(`without a port: "${planned.title}", mediaUnavailable=${missing}`);
  console.log(`prompt kept: ${spec.prompt}`);
  return { drawn, planned };
}

if (process.argv[1] === import.meta.filename) await main();
