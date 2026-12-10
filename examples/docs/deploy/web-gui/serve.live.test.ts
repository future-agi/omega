// "Chat in the local web GUI", step 2 on a real model: the built CLI's `omega web --backend gateway`
// sends a browser turn to a model server you run, here a local Ollama. No key, no cost.
//
//   OMEGA_DOCS_LIVE_OLLAMA=qwen2.5:0.5b node --import tsx --test examples/docs/deploy/web-gui/serve.live.test.ts
//
// OLLAMA_HOST overrides the server address (default http://127.0.0.1:11434).
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { call, cleanEnv, startOmegaWeb, tempDir } from "./omega-web.ts";

const model = process.env.OMEGA_DOCS_LIVE_OLLAMA ?? "";
const host = (process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434").replace(/\/+$/, "");
const up = model !== "" && (await fetch(`${host}/api/tags`).then((r) => r.ok, () => false));
const skip = model === "" ? "set OMEGA_DOCS_LIVE_OLLAMA=<model> to use a local Ollama" : !up ? `no Ollama server at ${host}` : undefined;

test("omega web --backend gateway answers a browser turn from a real local model", { skip }, async () => {
  const root = await tempDir("omega-web-live-");
  await mkdir(join(root, "scratch"));
  const env = cleanEnv(root, { OMEGA_MODEL_BASE_URL: `${host}/v1`, OMEGA_MODEL: model, OMEGA_MODEL_API_KEY: "ollama" });
  const web = await startOmegaWeb(["--backend", "gateway", "--workspace", "scratch"], env, root);
  try {
    const turn = await call(web, {
      method: "POST",
      path: "/api/chat",
      headers: { "content-type": "application/json" },
      body: { message: "What is the capital of France? Answer in one word.", sessionId: "live" }
    });
    const reply = (JSON.parse(turn.text) as { reply: string }).reply;
    process.stdout.write(`model: Ollama ${model}\nPOST /api/chat -> ${turn.status}\nreply: ${reply}\n`);
    assert.equal(turn.status, 200);
    assert.doesNotMatch(reply, /^Echo:/, "the reply came from the model, not the echo provider");
    assert.match(reply, /paris/i);
  } finally {
    await web.stop();
    await rm(root, { recursive: true, force: true });
  }
});
