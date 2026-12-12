import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const DOCKER_DOC = path.join(REPO, "docs/public-docs/deploy/docker.md");

function extractIncludeBlock(doc, relPath, lang) {
  const escaped = relPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<!-- include: ${escaped} -->\\n\`\`\`${lang}\\n([\\s\\S]*?)\\n\`\`\``);
  const match = doc.match(re);
  assert.ok(match, `Expected include block for ${relPath} (\`\`\`${lang}) in docker.md`);
  return match[1];
}

test("docs/public-docs/deploy/docker.md matches Dockerfile and docker-compose.yml byte-for-byte", () => {
  const doc = readFileSync(DOCKER_DOC, "utf8");
  for (const [relPath, lang] of [
    ["Dockerfile", "dockerfile"],
    ["docker-compose.yml", "yaml"],
  ]) {
    const actual = readFileSync(path.join(REPO, relPath), "utf8").replace(/\n+$/, "");
    const embedded = extractIncludeBlock(doc, relPath, lang);
    assert.equal(embedded, actual, `${relPath} block in docker.md must match ${relPath} byte-for-byte`);
  }
});

test("docs/public-docs/deploy/docker.md does not claim no Omega image is published", () => {
  const doc = readFileSync(DOCKER_DOC, "utf8");
  assert.doesNotMatch(doc, /No Omega image is published to a registry/i);
  assert.match(doc, /ghcr\.io\/future-agi\/omega-server/);
});
