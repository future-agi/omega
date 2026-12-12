import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const MEMORY_DOCS = path.join(REPO, "docs/memory");

test("docs/memory handbook accurately documents FileMemoryStore AES-256-GCM encryption at rest", () => {
  const checked = ["00-quickstart.md", "21-security.md", "22-faq.md"];
  for (const name of checked) {
    const text = readFileSync(path.join(MEMORY_DOCS, name), "utf8");
    assert.doesNotMatch(
      text,
      /not encrypted|does not implement application-level|No application-level encryption at rest/i,
      `${name} must not claim FileMemoryStore is unencrypted`
    );
    assert.match(text, /AES-256-GCM/, `${name} must document AES-256-GCM encryption for FileMemoryStore`);
    assert.match(text, /OMEGA_MEMORY_FILE_KEY/, `${name} must document OMEGA_MEMORY_FILE_KEY`);
  }
});

test("docs/memory/12-operations.md documents .key, OMEGA_MEMORY_FILE_KEY, and key-export backup step", () => {
  const ops = readFileSync(path.join(MEMORY_DOCS, "12-operations.md"), "utf8");
  assert.match(ops, /<store>\.key/);
  assert.match(ops, /OMEGA_MEMORY_FILE_KEY/);
  assert.match(ops, /omega memory key export --store/);
  assert.match(ops, /AES-256-GCM/);
  assert.doesNotMatch(ops, /It buys a diffable, greppable, hand-inspectable file/);
});
