// Claude on Vertex AI live smoke. Runs only when OMEGA_LIVE_CLAUDE_VERTEX=1 and a Vertex service-account key
// file is named (OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA or GOOGLE_APPLICATION_CREDENTIALS); skipped otherwise as
// KEY-PENDING. Calling Claude on Vertex bills the Google Cloud project and needs the model enabled in Model
// Garden, so it has its own opt-in variable. The docs runner always skips it, so CI never calls Vertex AI.
//
//   OMEGA_LIVE_CLAUDE_VERTEX=1 OMEGA_VERTEX_CREDS=/path/to/key.json OMEGA_VERTEX_LOCATION=global \
//     node --import tsx --test examples/docs/integrations/models/live/claude-on-vertex.live.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProviderFromModel } from "@omega/core";
import { assertSmoke, describeRecording, liveGate, recordingFetch, runSmoke, saveRecording } from "./smoke.ts";

const NEEDS = ["OMEGA_LIVE_CLAUDE_VERTEX", ["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS"]] as const;
const MODEL = process.env.OMEGA_LIVE_MODEL_VERTEX_ANTHROPIC ?? "vertex-anthropic:claude-haiku-4-5";
const gate = liveGate("Claude on Vertex AI", NEEDS);

test("claude-on-vertex keyless: the route mints a token, then calls rawPredict with the Messages body", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const file = join(mkdtempSync(join(tmpdir(), "omega-claude-vertex-")), "key.json");
  writeFileSync(file, JSON.stringify({ client_email: "sa@stand-in.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), project_id: "stand-in" }));
  const seen: { url: string; body: string }[] = [];
  const stub: typeof fetch = async (input, init) => {
    const url = String(input);
    seen.push({ url, body: typeof init?.body === "string" ? init.body : "" });
    if (url.startsWith("https://oauth2.googleapis.com/")) return Response.json({ access_token: "stand-in-token", expires_in: 3600 });
    return Response.json({ error: { message: "stub: unauthorized" } }, { status: 401 });
  };
  const provider = createProviderFromModel(MODEL, { env: { OMEGA_VERTEX_CREDS: file }, fetch: stub });
  await assert.rejects(runSmoke(provider));
  assert.equal(seen[0]?.url, "https://oauth2.googleapis.com/token");
  assert.match(seen[1]?.url ?? "", /^https:\/\/aiplatform\.googleapis\.com\/v1\/projects\/stand-in\/locations\/global\/publishers\/anthropic\/models\/[^/]+:streamRawPredict$/);
  const body = JSON.parse(seen[1]!.body) as Record<string, unknown>;
  assert.equal(body.anthropic_version, "vertex-2023-10-16");
  assert.equal("model" in body, false);
  assert.match(String(liveGate("Claude on Vertex AI", NEEDS, {}).skip), /^KEY-PENDING: set OMEGA_LIVE_CLAUDE_VERTEX, /);
});

test("claude-on-vertex live: calls add, then answers in the schema", { skip: gate.skip, timeout: 240_000 }, async () => {
  const recorder = recordingFetch(globalThis.fetch, (text) => text.replace(/\/projects\/[^/]+\//g, "/projects/<project>/"));
  const provider = createProviderFromModel(MODEL, { fetch: recorder.fetch });
  const result = await runSmoke(provider);
  const recording = { recordedAt: new Date().toISOString(), model: provider.id, exchanges: recorder.exchanges };
  console.log(describeRecording(recording, result).join("\n"));
  if (process.env.OMEGA_LIVE_RECORD === "1") saveRecording(new URL("./fixtures/claude-on-vertex.json", import.meta.url), recording);
  assert.deepEqual(assertSmoke(result), []);
});
