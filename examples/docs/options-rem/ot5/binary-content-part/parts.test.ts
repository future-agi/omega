// Each option becomes a field of the part; the string form sets `url` and takes metadata as its
// second argument, which the object form ignores; nothing checks that data or url is present; and
// the session's summary records the url verbatim but never the data.
import assert from "node:assert/strict";
import { test } from "node:test";
import { videoPart } from "@omega/core";
import { main } from "./parts.ts";

test("binary content part options", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { parts, pending } = await main();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "{\"type\":\"audio\",\"hasData\":true,\"hasUrl\":false,\"mimeType\":\"audio/wav\",\"metadata\":{\"seconds\":2}}",
    "{\"type\":\"image\",\"hasData\":false,\"hasUrl\":true,\"url\":\"https://files.example/receipt.png?sig=a1b2\",\"metadata\":{\"page\":1}}",
    "{\"type\":\"image\",\"hasData\":false,\"hasUrl\":true,\"url\":\"https://files.example/receipt.png\"}",
    "{\"type\":\"file\",\"hasData\":false,\"hasUrl\":false,\"mimeType\":\"application/pdf\"}"
  ]);
  assert.deepEqual(parts[0], { type: "audio", data: "UklGRg==", mimeType: "audio/wav", metadata: { seconds: 2 } });
  assert.deepEqual(parts[2], { type: "image", url: "https://files.example/receipt.png" }, "second argument ignored");
  assert.deepEqual(parts[3], { type: "file", mimeType: "application/pdf" }, "neither data nor url, and no error");
  assert.deepEqual(pending, parts, "the pending input keeps the parts whole, data included");
  assert.deepEqual(videoPart({ url: "https://files.example/clip.mp4", mimeType: "video/mp4" }),
    { type: "video", url: "https://files.example/clip.mp4", mimeType: "video/mp4" });
});
