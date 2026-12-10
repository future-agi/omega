// The page's omega.studio.json, read by the same parser Studio and `omega deploy` use for a project manifest.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseStudioProjectManifest } from "@omega/studio-protocol";

const manifest = () => JSON.parse(readFileSync(new URL("./omega.studio.json", import.meta.url), "utf8"));

test("the container manifest is accepted: no entries, a digest-pinned bridge.image and its command", () => {
  const parsed = parseStudioProjectManifest(manifest());
  assert.equal(parsed.name, "container-agent");
  assert.deepEqual(parsed.entries, []);
  assert.equal(parsed.bridge?.image, "registry.example.invalid/team/agent@sha256:" + "0".repeat(64));
  assert.deepEqual(parsed.bridge?.command, ["/opt/container-go/bridge"]);
});

test("an image without a sha256 manifest digest is refused", () => {
  for (const image of ["registry.example.invalid/team/agent:latest", "registry.example.invalid/team/agent@sha256:ABC"]) {
    const value = manifest();
    value.bridge.image = image;
    assert.throws(() => parseStudioProjectManifest(value), /bridge\.image must be an image reference pinned by @sha256/);
  }
});
