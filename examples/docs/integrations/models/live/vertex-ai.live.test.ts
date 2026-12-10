// Vertex AI live smoke: a real call to Gemini on Vertex AI with a service-account key. It runs only
// when a key file is named (OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA or GOOGLE_APPLICATION_CREDENTIALS)
// and is skipped otherwise. The docs runner always skips it, even with a key file named, so CI never
// calls Vertex AI.
//
//   OMEGA_VERTEX_CREDS=/path/to/key.json node --import tsx --test examples/docs/integrations/models/live/vertex-ai.live.test.ts
//   add OMEGA_LIVE_RECORD=1 to rewrite live/fixtures/vertex-ai.json, which the page's output replays.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  createServiceAccountTokenSource,
  createVertexGeminiProvider,
  resolveVertexCredentialsPath
} from "@omega/core";
import { assertSmoke, describeRecording, liveGate, recordingFetch, runSmoke, saveRecording } from "./smoke.ts";

const NEEDS = [["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS"]] as const;
const gate = liveGate("Vertex AI", NEEDS);

test("vertex live gate: names the key-file variables, and the provider id needs no network", () => {
  assert.deepEqual(liveGate("Vertex AI", NEEDS, {}).missing, ["OMEGA_VERTEX_CREDS or OMEGA_VERTEX_SA or GOOGLE_APPLICATION_CREDENTIALS"]);
  assert.equal(liveGate("Vertex AI", NEEDS, { OMEGA_VERTEX_SA: "/k.json" }).skip, false);
  // Under the docs runner a named key file still skips: run-snippets never makes a live call.
  assert.match(String(liveGate("Vertex AI", NEEDS, { OMEGA_VERTEX_SA: "/k.json" }, true).skip), /^the docs runner never makes live calls/);
  assert.match(String(liveGate("Vertex AI", NEEDS, {}, true).skip), /^KEY-PENDING/);
  const provider = createVertexGeminiProvider({ tokenSource: async () => "t", project: "p", location: "global", model: "gemini-3.5-flash" });
  assert.equal(provider.id, "vertex:gemini-3.5-flash");
});

test("vertex live: calls add, then answers in the schema", { skip: gate.skip, timeout: 240_000 }, async () => {
  const serviceAccount = JSON.parse(readFileSync(resolveVertexCredentialsPath()!, "utf8")) as { project_id: string };
  const project = process.env.GOOGLE_CLOUD_PROJECT ?? serviceAccount.project_id;
  const hide = (text: string) => text.split(project).join("<project>");
  const recorder = recordingFetch(globalThis.fetch, hide);
  const provider = createVertexGeminiProvider({
    tokenSource: createServiceAccountTokenSource(serviceAccount as never), // the token exchange stays out of the recording
    project,
    location: "global",
    model: "gemini-3.5-flash",
    fetch: recorder.fetch
  });
  const result = await runSmoke(provider, { spendBudget: { maxRunUsd: 0.1, reserveOutputTokens: 8192 } });
  const recording = { recordedAt: new Date().toISOString(), model: provider.id, exchanges: recorder.exchanges };
  console.log(describeRecording(recording, result).join("\n"));
  console.log(`cost: $${result.usage?.costUsd?.toFixed(6)}`);
  if (process.env.OMEGA_LIVE_RECORD === "1") saveRecording(new URL("./fixtures/vertex-ai.json", import.meta.url), recording);
  assert.deepEqual(assertSmoke(result), []);
});
