import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("process-hardening input names library imports without a held-scope glob", () => {
  const data = JSON.parse(readFileSync(new URL("./env-descriptions.json", import.meta.url), "utf8"));
  assert.match(data.groupNotes["Process hardening"], /Importing an Omega package as a library freezes nothing\./);
  assert.doesNotMatch(data.groupNotes["Process hardening"], /@omega\/\*/);
});

test("variables described but not found in package sources are documented as not read", () => {
  const data = JSON.parse(readFileSync(new URL("./env-descriptions.json", import.meta.url), "utf8"));
  const hits = JSON.parse(readFileSync(new URL("./env-reference.hits.json", import.meta.url), "utf8"));
  assert.ok(hits.describedButNotFound.includes("OMEGA_TUI_AUTO_COMPACT"));
  for (const name of hits.describedButNotFound) {
    const entry = data.variables[name];
    assert.match(entry.description, /^Not read\./, name);
  }
});

test("OMEGA_SHELL_KERNEL_READABLE says that it opens files to a team's tools too", () => {
  const data = JSON.parse(readFileSync(new URL("./env-descriptions.json", import.meta.url), "utf8"));
  const { description } = data.variables.OMEGA_SHELL_KERNEL_READABLE;
  assert.match(description, /It also opens these paths, and `\.env` and `secrets`, to tools a team wrote\./);
  const page = readFileSync(new URL("../../docs/public-docs/reference/env.md", import.meta.url), "utf8");
  assert.ok(page.includes(description), "run node scripts/docs/generate-env-reference.mjs");
});
