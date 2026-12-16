import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadPackagePublication } from "../docs/generate-package-reference.mjs";
import { publishedNpmName } from "./coordinates.mjs";

const REPO = fileURLToPath(new URL("../../", import.meta.url));

test("release/npm-publish-receipts.json records full provenance for every published @future-agi/omega* package", () => {
  const { distribution, receipts } = loadPackagePublication(REPO);
  const expectedPackages = [distribution.ship.cli, ...distribution.ship.libraries].map((ws) =>
    publishedNpmName(distribution, ws)
  );
  assert.equal(expectedPackages.length, 32);

  const expectedSet = new Set(expectedPackages);
  assert.ok(receipts.length >= 25, "all published v1.0.1 receipts must remain recorded");
  assert.ok(receipts.length <= expectedPackages.length, "receipts must not exceed the shipped package set");

  for (const receipt of receipts) {
    const pkg = receipt.package;
    assert.ok(expectedSet.has(pkg), `Receipt for unshipped package ${pkg}`);
    assert.match(receipt.version, /^\d+\.\d+\.\d+$/, `${pkg}: exact semver version required`);
    assert.match(receipt.gitHead, /^[0-9a-f]{40}$/, `${pkg}: 40-char gitHead required`);
    assert.match(receipt.integrity, /^sha512-/, `${pkg}: sha512 integrity required`);
    assert.match(receipt.shasum, /^[0-9a-f]{40}$/, `${pkg}: 40-char shasum required`);
    assert.equal(receipt.registry, "https://registry.npmjs.org/");
    assert.ok(receipt.attestation !== undefined && receipt.attestation !== null, `${pkg}: attestation record required`);
  }

  // Verify raw file is well-formed and versioned
  const raw = JSON.parse(readFileSync(path.join(REPO, "release/npm-publish-receipts.json"), "utf8"));
  assert.equal(raw.version, 1);
  assert.equal(raw.receipts.length, receipts.length);
});
