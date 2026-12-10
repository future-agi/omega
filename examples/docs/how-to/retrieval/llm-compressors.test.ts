// Model-backed compressors with no key and no network: a function model answers the filter's yes/no
// prompt and the extractor's prompt the way a real model might.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { LlmCompressionError, createLlmChainExtractor, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { base, createRetriever, documents, main } from "./llm-compressors.js";

const prompt = (request: ModelRequest) => String(request.messages[1]?.content ?? "");

/** Counts calls by kind and answers each prompt from the page text it holds. */
function standInModel() {
  const calls = { filter: 0, extractor: 0 };
  const model = functionModel({
    id: "stand-in",
    respond: (request) => {
      const text = prompt(request);
      if (text.startsWith("Is the context below relevant")) {
        calls.filter += 1;
        return text.includes("Careers") ? "NO" : "YES";
      }
      if (text.startsWith("Given the question and the context")) {
        calls.extractor += 1;
        return text.includes("Refunds are issued") ? "Refunds are issued within 14 days of a return.\nA line the model made up." : "NO_OUTPUT";
      }
      throw new Error("unexpected prompt");
    },
  });
  return { model, calls };
}

if (process.argv.includes("--example")) {
  await main(standInModel().model);
} else {
const { test } = await import("node:test");

const output = "returns: Refunds are issued within 14 days of a return.";

test("the example keeps only the refund line of the returns page", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { model, calls } = standInModel();
  const kept = await main(model);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [output]);
  assert.deepEqual(kept.map((doc) => doc.id), ["returns"]);
  assert.deepEqual(kept[0]!.metadata, { source: "help/returns" });
  assert.deepEqual(calls, { filter: 3, extractor: 2 }, "one call per page, then one per page that is left");
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/llm-compressors.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output);
});

test("verbatimOnly drops a line the model made up, and false keeps it", async () => {
  const { model } = standInModel();
  const strict = await createLlmChainExtractor({ provider: model }).compress([documents[0]!], "refunds?");
  assert.ok(!strict[0]!.pageContent.includes("made up"));
  const loose = await createLlmChainExtractor({ provider: model, verbatimOnly: false }).compress([documents[0]!], "refunds?");
  assert.ok(loose[0]!.pageContent.includes("made up"));
});

test("a failing model rejects with a typed error that holds no page text", async () => {
  const failing = functionModel({ respond: () => { throw new Error("rate limited: Refunds are issued"); } });
  const error = await createRetriever(failing).invoke("refunds?").catch((e: unknown) => e);
  assert.ok(error instanceof LlmCompressionError);
  assert.equal(error.code, "model_failed");
  assert.ok(!error.message.includes("Refunds"));
  assert.equal((await base.invoke("x")).length, 3);
});
}
