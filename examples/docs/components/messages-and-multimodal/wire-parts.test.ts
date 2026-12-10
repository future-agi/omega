// Pins the per-vendor table: what each route sends for each kind of part, and which kinds it refuses
// before a request is made.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./wire-parts.ts";

test("each vendor route's wire shape for each content part", async () => {
  assert.deepEqual(await main(), [
    "openai:gpt-4o-mini",
    "  image url, detail high  input_image image_url=https://example.com/c.png detail=high",
    "  image data              input_image image_url=data:image/png;base6...",
    "  file data               input_file filename=file.pdf file_data=data:application/pdf...",
    "  audio data              refused before the call: the provider does not support audio",
    "anthropic:claude-sonnet-4-6",
    "  image url, detail high  image type=url url=https://example.com/c.png",
    "  image data              image type=base64 media_type=image/png data=iVBORw0KGgoAAAANSUhE...",
    "  file data               document type=base64 media_type=application/pdf data=JVBERi0xLjQ= enabled=true",
    "  audio data              refused before the call: the provider does not support audio",
    "google:gemini-3.5-flash",
    "  image url, detail high  image_url url=https://example.com/c.png",
    "  image data              image_url url=data:image/png;base6...",
    "  file data               image_url url=data:application/pdf...",
    "  audio data              refused before the call: the provider does not support audio"
  ]);
});
