import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createVertexVectorSearchFetchTransport } from "./memory-vertex-vector-search-client.js";
import { createLiveModel } from "./testing/live-model.js";
import { createVertexAnthropicProviderFromModelSpec } from "./vertex-anthropic-chat.js";

/** Made up, and of no shape that a masker knows, so only an error that quotes nothing leaves it out. */
const VALUE = ["zqv", "wkx", "jyp"].join("");

describe("a Vertex key file that is not valid JSON", () => {
  let root = "";
  let file = "";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "omega-broken-key-"));
    file = join(root, "key.json");
    writeFileSync(file, `{\n  "private_key": ${VALUE}\n}`);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const never = (() => {
    throw new Error("no request is sent");
  }) as unknown as typeof fetch;
  it.each<readonly [string, () => unknown]>([
    [
      "the Claude models on Vertex",
      () =>
        createVertexAnthropicProviderFromModelSpec(
          "vertex-anthropic:m",
          "m",
          { OMEGA_VERTEX_CREDS: file },
          { fetch: never },
        ).generate({
          messages: [{ role: "user", content: "hi" }],
        } as never),
    ],
    [
      "the hosted vector index",
      () => createVertexVectorSearchFetchTransport({ serviceAccountPath: file, fetch: never }),
    ],
    [
      "a live test model",
      () =>
        createLiveModel("vertex:gemini-3.5-flash", {
          env: { OMEGA_VERTEX_CREDS: file },
          fetch: never,
        }),
    ],
  ])("%s: the error names the file and the place and quotes nothing", async (_name, run) => {
    const error = await Promise.resolve()
      .then(run)
      .then(
        () => new Error("nothing was thrown"),
        (thrown: Error) => thrown,
      );
    const said = `${error.message}\n${String(error.cause)}`;
    expect(said).toContain(`${file} is not valid JSON at line 2 column 18`);
    for (let at = 0; at + 4 <= VALUE.length; at += 1)
      expect(said).not.toContain(VALUE.slice(at, at + 4));
  });
});
