// BinaryContentPartOptions: the object form of audioPart, imagePart, videoPart and filePart. Each
// field becomes a field of the part; a realtime session records a summary of each part it is given.
import { OmegaRealtimeSession, audioPart, filePart, imagePart } from "@omega/core";

export async function main() {
  const parts = [
    audioPart({ data: "UklGRg==", mimeType: "audio/wav", metadata: { seconds: 2 } }), // (1)
    imagePart("https://files.example/receipt.png?sig=a1b2", { page: 1 }), // (2)
    imagePart({ url: "https://files.example/receipt.png" }, { page: 1 }), // (3)
    filePart({ mimeType: "application/pdf" }) // (4)
  ];
  const session = new OmegaRealtimeSession({
    agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" }
  });
  await session.appendInput(parts);

  for (const event of await session.events()) {
    if (event.kind === "realtime.input.appended") console.log(JSON.stringify(event.data.part));
  }
  return { parts, pending: session.pendingInput };
}

if (process.argv[1] === import.meta.filename) await main();
