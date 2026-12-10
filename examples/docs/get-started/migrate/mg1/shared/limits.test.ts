// The "What has no equivalent" callouts of the migration pages must not list as missing what the
// code ships: the embedders beyond Vertex AI, `omega web --spec`, and middleware that sees tool calls.
// A limit that lists the embedders that ship names every one of them, so no user writes their own.
// The same holds for every other page that lists them, such as a tutorial's Limits callout.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  createAzureOpenAIEmbedder,
  createBedrockEmbedder,
  createCohereEmbedder,
  createGeminiEmbedder,
  createOpenAIEmbedder,
  createVertexEmbedder
} from "@omega/core";

const REPO = resolve(import.meta.dirname, "../../../../../..");
const MIGRATE = "docs/public-docs/get-started/migrate";
const read = (path: string) => readFileSync(join(REPO, path), "utf8");

/** The page's "What has no equivalent" section, up to the next heading of the same level. */
function limits(page: string): string {
  const start = page.indexOf("\n## What has no equivalent");
  if (start === -1) return "";
  const end = page.indexOf("\n## ", start + 1);
  return page.slice(start, end === -1 ? undefined : end);
}

test("the migration pages' limits list as missing only what the code still lacks", () => {
  for (const embedder of [
    createVertexEmbedder,
    createAzureOpenAIEmbedder,
    createOpenAIEmbedder,
    createCohereEmbedder,
    createBedrockEmbedder,
    createGeminiEmbedder
  ]) {
    assert.equal(typeof embedder, "function");
  }
  const shipped = ["Vertex AI", "Azure OpenAI", "OpenAI-compatible servers", "the Gemini API", "Cohere", "Amazon Bedrock"];
  // Since 725162d29 the public CLI reference abbreviates a usage line over 160 characters to `[options]`; the
  // complete line is the command's own help, read here from its source.
  assert.match(read("packages/cli/src/web-command.ts"), /"omega web [^"\n]*\[--spec <file>\]/, "omega web serves an agent spec");
  const middleware = /export interface RuntimeMiddleware \{([\s\S]*?)\n\}/.exec(read("packages/core/src/runtime-middleware.ts"))?.[1] ?? "";
  for (const hook of ["beforeModel", "beforeTool", "afterTool"]) assert.match(middleware, new RegExp(`readonly ${hook}\\?:`), `RuntimeMiddleware has ${hook}`);

  const pages = readdirSync(join(REPO, MIGRATE)).filter((name) => name.endsWith(".md"));
  assert.ok(pages.length >= 8, `expected the migration pages, found ${pages.length}`);
  for (const name of pages) {
    const section = limits(read(`${MIGRATE}/${name}`));
    assert.doesNotMatch(section, /only embedder for real semantic recall/i, `${name}: Azure OpenAI, OpenAI, Gemini, Cohere and Bedrock embedders ship too`);
    for (const line of section.split("\n").filter((text) => text.includes("ones that ship"))) {
      for (const provider of shipped) assert.ok(line.includes(provider), `${name}: the embedders that ship include ${provider}`);
    }
    assert.doesNotMatch(section, /does not load yours|takes no spec/i, `${name}: omega web --spec serves your agent`);
  }
  const pii = limits(read(`${MIGRATE}/from-langchain.md`)).split("\n").find((line) => line.startsWith("> - PII middleware")) ?? "";
  for (const hook of ["`beforeTool`", "`afterTool`"]) assert.ok(pii.includes(hook), `the LangChain PII limit names ${hook}, which can mask tool calls and results`);
});

test("every page that lists the embedders Omega ships names all of them", () => {
  // Short names, so "Amazon Bedrock Titan" and "OpenAI-compatible (OpenAI, Ollama, ...)" count.
  const names = ["Vertex AI", "Azure OpenAI", "OpenAI-compatible", "the Gemini API", "Cohere", "Bedrock"];
  const lists = /ships embedders|embedders that ship|built-in embedders|embedders for Vertex AI/i;
  const pages = [
    "README.md",
    ...readdirSync(join(REPO, "docs/public-docs"), { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".md"))
      .map((name) => `docs/public-docs/${name}`)
  ];
  let checked = 0;
  for (const page of pages) {
    for (const line of read(page).split("\n").filter((text) => lists.test(text))) {
      checked += 1;
      for (const name of names) assert.ok(line.includes(name), `${page}: the embedders that ship include ${name}`);
    }
  }
  assert.ok(checked >= 4, `expected the pages that list the embedders, found ${checked} lines`);
});
