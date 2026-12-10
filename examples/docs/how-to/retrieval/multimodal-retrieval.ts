import {
  InMemoryVectorStore, createMultimodalIndex, createMultimodalQueryEngine,
  type ModelProvider, type MultimodalEmbedder, type MultimodalImage,
} from "@omega/core";

/** A stand-in for an embedding model: text by its words, an image by its first byte, all in three axes. */
export function standInEmbedder(): MultimodalEmbedder {
  const AXES: Record<string, number[]> = { apple: [1, 0, 0], car: [0, 1, 0] };
  const embedText = (text: string) => text.toLowerCase().split(/\W+/).reduce(
    (sum, word) => sum.map((value, axis) => value + (AXES[word]?.[axis] ?? 0)), [0, 0, 1e-6]);
  const embedTexts = async (texts: readonly string[]) => texts.map(embedText);
  return {
    id: "stand-in", dimensions: 3, embedTexts, embedBatch: embedTexts,
    embedImages: async (images) => images.map((image) => [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0.9, 0.1, 0]][image.bytes[0]!] ?? [0, 0, 1]),
  };
}

const picture = (first: number): MultimodalImage => ({ bytes: Uint8Array.from([first, 0, 0, 0]), mediaType: "image/png" });

/** Index two notes and three pictures in one space, then answer one question with the pictures it finds. */
export async function main(embedder: MultimodalEmbedder, model: ModelProvider) {
  const textStore = new InMemoryVectorStore({ embedder }); // (1) text stays in a vector store
  await textStore.addDocuments([
    { id: "apple-note", pageContent: "The red apple is from the orchard.", metadata: {} },
    { id: "car-note", pageContent: "The blue car is parked outside.", metadata: {} },
  ]);
  const index = createMultimodalIndex({ embedder, textStore });
  await index.addImages([ // (2) images live in memory, in the same space
    { id: "apple-photo", ...picture(1), metadata: { subject: "apple" } },
    { id: "car-photo", ...picture(2), metadata: { subject: "car" } },
    { id: "apple-sketch", ...picture(3), metadata: { subject: "apple" } },
  ]);
  const byText = await index.retrieve("apple", { k: 1, imageK: 2 }); // (3) search by text
  const byImage = await index.retrieve({ image: picture(2) }, { imageK: 1 }); // (4) or by image
  const engine = createMultimodalQueryEngine({
    index, provider: model, k: 1, imageK: 2,
    maxImageTokens: 2 * 73_800, // (5) two images that cannot be measured cost 73,800 tokens each
  });
  const answer = await engine.query("What does the apple look like?");
  console.log(`${answer.answer} (images: ${answer.sources.images.map((image) => `${image.id}${image.sent ? "" : " unsent"}`).join(", ")})`);
  return { byText, byImage, answer };
}
