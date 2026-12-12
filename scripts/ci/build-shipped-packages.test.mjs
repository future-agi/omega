import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { shippedPackageFilters } from "./build-shipped-packages.mjs";

const REPO = fileURLToPath(new URL("../../", import.meta.url));

test("shippedPackageFilters covers ship.cli and every ship.libraries package in release/distribution.json", () => {
  const dist = JSON.parse(readFileSync(path.join(REPO, "release/distribution.json"), "utf8"));
  const filters = shippedPackageFilters(path.join(REPO, "release/distribution.json"));
  const expected = [dist.ship.cli, ...dist.ship.libraries];
  for (const name of expected) {
    assert.ok(filters.includes(`${name}...`), `Missing pnpm --filter for shipped package ${name}`);
  }
  assert.ok(filters.includes("@omega/sdk..."), "Must include @omega/sdk so build-release staging succeeds");
});
