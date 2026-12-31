// The .vsix of a release carries that release's version, not the one before it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { versionToRelease, writeExtensionVersion } from "./vscode-extension-version.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));

/** A checkout after the latest recorded release with `bumps` pending: the files the version is made from, and the extension's manifest. */
function withCheckout(bumps, check, { releases = ["1.4.1", "1.4.2"], ownerDecisions } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-vsix-version-"));
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  try {
    const latest = releases.at(-1);
    const policy = {
      releases: releases.map((version) => ({ version })),
      ...(ownerDecisions ? { ownerDecisions } : {}),
    };
    write("release/version-policy.json", JSON.stringify(policy));
    write("package.json", JSON.stringify({ version: latest }));
    const manifest = { name: "omega-vscode", version: latest, main: "./dist/extension.js" };
    write("integrations/vscode/package.json", `${JSON.stringify(manifest, null, 2)}\n`);
    bumps.forEach((bump, at) => {
      const body =
        bump === "major"
          ? "Breaking: a thing.\n\nUpgrade: update callers.\n"
          : bump === "minor"
            ? "Added: a thing.\n"
            : "Fixed: a thing.\n";
      write(`.changeset/note-${at}.md`, `---\n"@omega/cli": ${bump}\n---\n\n${body}`);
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

test("stayOnMinorLine lowers minor changesets to the next patch on the matching line", () => {
  const options = {
    releases: ["1.17.1", "1.17.2"],
    ownerDecisions: { stayOnMinorLine: { line: "1.17" } },
  };
  for (const [bumps, version] of [
    [["minor"], "1.17.3"],
    [["patch", "minor", "patch"], "1.17.3"],
    [["patch"], "1.17.3"],
    [[], "1.17.2"],
  ])
    withCheckout(
      bumps,
      (root, manifest) => {
        const before = manifest();
        assert.equal(versionToRelease(root), version);
        assert.equal(writeExtensionVersion(root), version);
        assert.equal(manifest(), before.replace("1.17.2", version));
      },
      options,
    );
});

test("without matching stayOnMinorLine, minor changesets bump the minor version", () => {
  for (const options of [
    { releases: ["1.17.1", "1.17.2"] },
    {
      releases: ["1.17.1", "1.17.2"],
      ownerDecisions: { stayOnMinorLine: { line: "1.16" } },
    },
  ])
    withCheckout(
      ["minor"],
      (root, manifest) => {
        const before = manifest();
        assert.equal(versionToRelease(root), "1.18.0");
        assert.equal(writeExtensionVersion(root), "1.18.0");
        assert.equal(manifest(), before.replace("1.17.2", "1.18.0"));
      },
      options,
    );
});

test("stayOnMinorLine never lowers a major breaking changeset", () => {
  const options = {
    releases: ["1.17.1", "1.17.2"],
    ownerDecisions: { stayOnMinorLine: { line: "1.17" } },
  };
  for (const bumps of [["major"], ["minor", "major"], ["patch", "major"]])
    withCheckout(
      bumps,
      (root, manifest) => {
        const before = manifest();
        assert.equal(versionToRelease(root), "2.0.0");
        assert.equal(writeExtensionVersion(root), "2.0.0");
        assert.equal(manifest(), before.replace("1.17.2", "2.0.0"));
      },
      options,
    );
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
