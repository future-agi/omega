// Search images and text together with no key and no network: a deterministic stand-in embedder puts text and
// images in three axes, and a function model answers from the message it receives.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { functionModel } from "@omega/core/testing";
import type { ModelRequest } from "@omega/core";
import { main, standInEmbedder } from "./multimodal-retrieval.js";

function visionModel() {
  return functionModel({
    id: "stand-in-vision",
    supports: ["text", "image"],
    respond: (request: ModelRequest) => {
      const parts = request.messages.flatMap((message) => typeof message.content === "string" ? [] : message.content);
      assert.ok(parts.some((part) => part.type === "image" && typeof part.data === "string"), "the request carries image parts");
      return "It is red and round, as in [image 1] and [image 2].";
    },
  });
}

const output = "It is red and round, as in [image 1] and [image 2]. (images: apple-photo, apple-sketch)";

if (process.argv.includes("--example")) {
  await main(standInEmbedder(), visionModel());
} else {
const { test } = await import("node:test");

test("a text query finds the apple pictures and an image query finds the car picture", async (t) => {
  t.mock.method(console, "log", () => {});
  const { byText, byImage } = await main(standInEmbedder(), visionModel());
  assert.deepEqual(byText.images.map((image) => image.id), ["apple-photo", "apple-sketch"]);
  assert.deepEqual(byText.texts.map((hit) => hit.doc.id), ["apple-note"]);
  assert.deepEqual(byImage.images.map((image) => image.id), ["car-photo"]);
  assert.deepEqual(byImage.texts, []);
});

test("the model gets the images as image parts and the answer cites them", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const model = visionModel();
  const { answer } = await main(standInEmbedder(), model);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [output]);
  assert.equal(model.requests.length, 1);
  const parts = model.requests[0]!.messages.flatMap((message) => typeof message.content === "string" ? [] : message.content);
  assert.equal(parts.filter((part) => part.type === "image").length, 2);
  assert.ok(model.requests[0]!.modalities.includes("image"));
  assert.deepEqual(answer.sources.images.map((image) => image.sent), [true, true]);
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/multimodal-retrieval.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output);
});
}
