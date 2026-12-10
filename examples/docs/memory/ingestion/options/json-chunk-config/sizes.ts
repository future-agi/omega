// JsonChunkConfig: the token budget of the JSON and JSON Lines chunkers. A chunk holds whole
// elements; an element too large for maxTokens is split and labelled as a cut.
import { chunkJsonDocument, type MemoryDocument } from "@omega/memory";

const orders: MemoryDocument = {
  id: "orders",
  text: JSON.stringify([
    { id: 1, item: "desk" },
    { id: 2, item: "chair" },
    { id: 3, item: "lamp", note: "ships from Lyon after the spring stock count is complete" }
  ]),
  binding: { scope: "workspace", workspaceId: "acme" },
  provenance: { sourceUri: "file:///orders.json", channel: "upload", actor: "ops" }
};

export async function main() {
  const describe = (targetTokens: number, maxTokens: number) =>
    chunkJsonDocument(orders, { targetTokens, maxTokens }).map((chunk) =>
      [chunk.boundary, ...chunk.headingPath].join(" @ ") // (1)
    );
  return {
    roomy: describe(200, 400), // (2)
    tight: describe(8, 16) // (3)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
