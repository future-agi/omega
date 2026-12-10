// Amazon Bedrock live smoke. Runs only when AWS_REGION or AWS_DEFAULT_REGION is set, and either
// AWS_BEARER_TOKEN_BEDROCK or both AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY; skipped
// otherwise. The docs runner always skips it, even with them set, so CI never calls Amazon Bedrock.
//
//   AWS_REGION=<value> AWS_BEARER_TOKEN_BEDROCK=<value> node --import tsx --test examples/docs/integrations/models/live/aws-bedrock.live.test.ts
//   OMEGA_LIVE_BEDROCK_MODEL picks another model id (default amazon.nova-lite-v1:0, which needs no use-case form; Anthropic models need the form). The live run reads credentials from the environment only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { liveGate } from "./smoke.ts";
import { defineVendorSmoke } from "./vendor-smoke.ts";

const NEEDS = [["AWS_REGION", "AWS_DEFAULT_REGION"], ["AWS_BEARER_TOKEN_BEDROCK", ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]]] as const;

test("Amazon Bedrock live gate: a key id without its secret still skips", () => {
  const keyIdOnly = liveGate("Amazon Bedrock", NEEDS, { AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "AKIDSTANDIN" });
  assert.equal(keyIdOnly.skip, "KEY-PENDING: set AWS_BEARER_TOKEN_BEDROCK or AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY to run the Amazon Bedrock live smoke");
  assert.equal(liveGate("Amazon Bedrock", NEEDS, { AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "s" }).skip, false);
  assert.equal(liveGate("Amazon Bedrock", NEEDS, { AWS_DEFAULT_REGION: "eu-west-1", AWS_BEARER_TOKEN_BEDROCK: "t" }).skip, false);
});

defineVendorSmoke({
  vendor: "Amazon Bedrock",
  file: "aws-bedrock",
  model: (env) => `bedrock:${env.OMEGA_LIVE_BEDROCK_MODEL ?? "amazon.nova-lite-v1:0"}`,
  needs: NEEDS,
  standIn: {"AWS_REGION": "us-east-1", "AWS_ACCESS_KEY_ID": "AKIDSTANDIN", "AWS_SECRET_ACCESS_KEY": "stand-in"},
  firstUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.nova-lite-v1%3A0/converse-stream",
  structuredOutput: "none (the schema travels in the system prompt)"
});
