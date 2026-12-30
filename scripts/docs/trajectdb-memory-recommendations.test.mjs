import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const guideFiles = [
  "docs/public-docs/memory/index.md",
  "docs/public-docs/memory/in-agents.md",
  "docs/public-docs/tutorials/chatbot-with-memory.md",
  "docs/public-docs/production/checklist.md",
];
const recommendationFiles = [...guideFiles, "docs/public-docs/integrations/memory/index.md"];
const forbidden = [
  /\|\s*`Sqlite(?:Memory|VectorMemory)Store`/iu,
  /A file, SQLite or server store/iu,
  /use \[SQLite \+ vector\]/iu,
  /Here SQLite with vectors stands in/iu,
  /One machine[^\n]*Sqlite(?:Memory|VectorMemory)Store/iu,
];

test("memory guides do not recommend SQLite as the default memory store", () => {
  for (const file of guideFiles) {
    const text = readFileSync(file, "utf8");
    for (const pattern of forbidden)
      assert.doesNotMatch(text, pattern, `${file} still has a SQLite memory recommendation`);
  }
});

test("memory guides point terminal chat history to TrajectDB", () => {
  for (const file of recommendationFiles)
    assert.match(
      readFileSync(file, "utf8"),
      /TrajectDB|trajectdb/iu,
      `${file} should name TrajectDB`,
    );
});
