// messageToText renders any message as plain text, which is also how a part is described where a
// route cannot send it: text as is, an event as "name: payload", and media as its URL or a
// "[type:mimeType]" label.
import { messageToText, type ContentPart } from "@omega/core";

export async function main(): Promise<string> {
  const parts: ContentPart[] = [
    { type: "text", text: "Here is what happened:" }, // (1)
    { type: "event", name: "button_clicked", payload: { id: "export" } }, // (2)
    { type: "image", url: "https://example.com/screen.png" }, // (3)
    { type: "file", mimeType: "application/pdf", data: "JVBERi0xLjQ=" }, // (4)
    { type: "audio", mimeType: "audio/wav", data: "UklGRg==", metadata: { seconds: 3 } } // (5)
  ];
  return messageToText({ role: "user", content: parts });
}

if (process.argv[1] === import.meta.filename) console.log(await main());
