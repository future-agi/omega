// How-to "Send images and files": a receipt photo from disk, sent to a model with a question. Each
// `### Step` of the page (docs/public-docs/how-to/models/send-images-and-files.md) includes one
// range, in page order.
import { readFile } from "node:fs/promises";
import { createVertexGeminiStreamingProvider, runAgent, type ContentPart } from "@omega/core";

// Step 1: read the image and encode it as base64.
export async function imagePart(path: string, mimeType = "image/png"): Promise<ContentPart> {
  const bytes = await readFile(path);
  return { type: "image", mimeType, data: bytes.toString("base64") }; // (1)
}

// Step 2: put the question and the image in one message.
export async function receiptQuestion(imagePath: string): Promise<ContentPart[]> {
  return [
    { type: "text", text: "What is the total on this receipt?" }, // (1)
    await imagePart(imagePath)
  ];
}

// Step 3: run the agent on a model that takes images.
export async function main(imagePath = "receipt.png", model = "openai:gpt-4o-mini") {
  const result = await runAgent(
    { name: "Receipt reader", instructions: "Answer from the image only.", model }, // (1)
    await receiptQuestion(imagePath) // (2)
  );
  console.log(`answer: ${result.content}`);
  return result;
}

// Variation: an image the vendor fetches from a URL.
export const imageByUrl: ContentPart[] = [
  { type: "text", text: "What is the total on this receipt?" },
  { type: "image", url: "https://example.com/receipt.png", imageDetail: "high" }
];

// Variation: a PDF, sent as a file part.
export async function invoiceQuestion(pdfPath: string): Promise<ContentPart[]> {
  const bytes = await readFile(pdfPath);
  return [
    { type: "text", text: "What is the invoice number?" },
    { type: "file", mimeType: "application/pdf", data: bytes.toString("base64") }
  ];
}

// Variation: Gemini on Vertex AI, through Google's own API, which takes files as well as images.
export async function askVertexGemini(parts: ContentPart[], tokenSource: () => Promise<string>) {
  const gemini = createVertexGeminiStreamingProvider({
    project: "my-project",
    location: "global",
    model: "gemini-3.5-flash",
    tokenSource // (1)
  });
  const result = await runAgent(
    { name: "Reader", instructions: "Answer from the attachment only.", model: gemini.id }, // (2)
    parts,
    { providers: [gemini] }
  );
  return result.content;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3]);
