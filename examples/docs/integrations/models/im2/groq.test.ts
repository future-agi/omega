// integrations/models/groq: the minimal example reaches Groq's OpenAI-compatible endpoint with the key
// from GROQ_API_KEY, and the output block shows exactly what was sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../_shared/models.ts";
import { main as output } from "./groq-output.ts";
import { main } from "./groq.ts";
import { checkVendor, expectedOutput, type VendorCase } from "./vendor-checks.ts";

const GROQ: VendorCase = {
  model: MODELS.groq,
  sentModel: "openai/gpt-oss-120b",
  endpoint: "https://api.groq.com/openai/v1/chat/completions",
  keyVariable: "GROQ_API_KEY",
  example: main
};

checkVendor(GROQ);

test("the output block prints the endpoint, the headers and the body fields", async () => {
  assert.deepEqual(await output(), expectedOutput(GROQ));
});
