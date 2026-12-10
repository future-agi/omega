import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_PROTOCOL, verifyKit } from "./pack-studio-e2e-kit.mjs";
import { publishStudioUi } from "./publish-studio-ui.mjs";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

test("the kit consumer refuses a file whose sha256 differs from MANIFEST.json, and an unknown kit", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-kit-test-"));
  try {
    await writeFile(path.join(dir, "omega-studio-cli-1.0.0.tgz"), "cli bytes");
    await writeFile(path.join(dir, "studio-fixture-1.0.0.tgz"), "fixture bytes");
    const manifest = {
      kit: KIT_PROTOCOL,
      version: "1.0.0",
      artifacts: [
        { file: "omega-studio-cli-1.0.0.tgz", role: "cli", sha256: sha256("cli bytes") },
        { file: "studio-fixture-1.0.0.tgz", role: "fixture", sha256: sha256("fixture bytes") }
      ]
    };
    await writeFile(path.join(dir, "MANIFEST.json"), JSON.stringify(manifest));
    assert.equal((await verifyKit(dir)).version, "1.0.0");
    await writeFile(path.join(dir, "studio-fixture-1.0.0.tgz"), "tampered bytes");
    await assert.rejects(verifyKit(dir), /studio-fixture-1\.0\.0\.tgz: sha256/);
    await writeFile(path.join(dir, "MANIFEST.json"), JSON.stringify({ ...manifest, kit: "other/9" }));
    await assert.rejects(verifyKit(dir), /unknown kit protocol/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the Studio UI package is never published to a public registry", async () => {
  for (const registry of ["https://registry.npmjs.org/", "https://registry.yarnpkg.com/"]) {
    await assert.rejects(publishStudioUi({ releaseDir: "/nonexistent", registry, env: { OMEGA_PUBLISH_AUTH: "u:p" } }), /refusing to publish/);
  }
});
