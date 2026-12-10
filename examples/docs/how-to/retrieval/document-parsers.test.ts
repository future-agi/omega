// Parses a fixture PNG with a stand-in vision model and a stand-in LlamaParse fetch: no network, no key.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { hostedParser, main, ocrParser } from "./document-parsers.ts";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const requests: ModelRequest[] = [];
const model: ModelProvider = {
  id: "stand-in-vision",
  supports: ["text", "image", "file"],
  async generate(request) {
    requests.push(request);
    return { content: JSON.stringify({ pages: [{ page: 1, text: "Invoice 4417\nTotal 981.20" }] }) };
  },
};

const calls: string[] = [];
const standInFetch: typeof fetch = async (url) => {
  calls.push(String(url));
  const body = calls.length === 1
    ? { id: "job-1" }
    : { job: { status: "COMPLETED" }, markdown: { pages: [{ page_number: 1, markdown: "# Invoice 4417", success: true }] } };
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
};

async function scan(): Promise<{ dir: string; path: string }> {
  const base = resolve(".omega/docs-examples");
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, "document-parsers-"));
  const path = join(dir, "invoice.png");
  await writeFile(path, PNG);
  return { dir, path };
}

if (process.argv.includes("--example")) {
  const { dir, path } = await scan();
  try {
    await main(path, ocrParser(model));
    await main(path, hostedParser("test-key-1", standInFetch));
  } finally { await rm(dir, { recursive: true, force: true }); }
} else {
  test("the vision parser sends the scan to the model and returns its pages", async () => {
    const { dir, path } = await scan();
    try {
      requests.length = 0;
      const docs = await main(path, ocrParser(model));
      assert.deepEqual(docs.map((doc) => doc.pageContent), ["Invoice 4417\nTotal 981.20"]);
      assert.deepEqual(docs[0]!.metadata, { source: path, page: 1, totalPages: 1, parser: "vision-ocr" });
      assert.equal(requests.length, 1);
      assert.deepEqual(requests[0]!.modalities, ["text", "image"]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("the LlamaParse parser uploads, polls and maps the markdown page", async () => {
    const { dir, path } = await scan();
    try {
      calls.length = 0;
      const docs = await main(path, hostedParser("test-key-1", standInFetch));
      assert.equal(docs[0]!.pageContent, "# Invoice 4417");
      assert.equal(docs[0]!.metadata.parser, "llamaparse");
      assert.equal(calls.length, 2);
      assert.match(calls[0]!, /\/api\/v2\/parse\/upload$/u);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("check that it works: the command prints the first line of each page", () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
    const output = execFileSync(process.execPath, [
      "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
      "examples/docs/how-to/retrieval/document-parsers.test.ts", "--example",
    ], { encoding: "utf8", env });
    assert.equal(output, "p1: Invoice 4417\np1: # Invoice 4417\n");
  });
}
