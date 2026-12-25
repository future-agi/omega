// The .vsix of a release carries that release's version, not the one before it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { versionToRelease, writeExtensionVersion } from "./vscode-extension-version.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));

/** A checkout after release 1.4.2 with `bumps` pending: the files the version is made from, and the extension's manifest. */
function withCheckout(bumps, check) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-vsix-version-"));
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  try {
    const releases = ["1.4.1", "1.4.2"].map((version) => ({ version }));
    write("release/version-policy.json", JSON.stringify({ releases }));
    write("package.json", JSON.stringify({ version: "1.4.2" }));
    const manifest = { name: "omega-vscode", version: "1.4.2", main: "./dist/extension.js" };
    write("integrations/vscode/package.json", `${JSON.stringify(manifest, null, 2)}\n`);
    bumps.forEach((bump, at) => {
      write(`.changeset/note-${at}.md`, `---\n"@omega/cli": ${bump}\n---\n\nFixed: a thing.\n`);
    });
    check(root, () => readFileSync(path.join(root, "integrations/vscode/package.json"), "utf8"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the extension gets the version its commit is released as, and nothing else changes", () => {
  for (const [bumps, version] of [
    [["patch"], "1.4.3"],
    [["patch", "minor", "patch"], "1.5.0"],
    [[], "1.4.2"],
  ])
    withCheckout(bumps, (root, manifest) => {
      const before = manifest();
      assert.equal(versionToRelease(root), version);
      assert.equal(manifest(), before, "asking for the version writes nothing");
      assert.equal(writeExtensionVersion(root), version);
      assert.equal(manifest(), before.replace("1.4.2", version));
      assert.equal(writeExtensionVersion(root), version, "a second run gives the same version");
    });
});

test("vsce runs the script before it packs", () => {
  const { scripts } = JSON.parse(
    readFileSync(path.join(repo, "integrations/vscode/package.json"), "utf8"),
  );
  const [program, file, ...rest] = scripts["vscode:prepublish"].split(" ");
  assert.deepEqual([program, rest], ["node", []]);
  assert.equal(
    path.join(repo, "integrations/vscode", file),
    path.join(repo, "scripts/release/vscode-extension-version.mjs"),
  );
});
