// "Host Omega yourself", step 3 on a real model: a worker with `--provider chat-completions` drains a
// queued run on an OpenAI-compatible model server you run, here a local Ollama. No key, no cost.
//
//   OMEGA_DOCS_LIVE_OLLAMA=qwen2.5:0.5b node --import tsx --test examples/docs/deploy/self-hosting/worker.live.test.ts
//
// OLLAMA_HOST overrides the server address (default http://127.0.0.1:11434).
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { OpsSession } from "../memory-operations/ops-session.ts";
import { SPEC } from "./host-check.ts";

const model = process.env.OMEGA_DOCS_LIVE_OLLAMA ?? "";
const host = (process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434").replace(/\/+$/, "");
const up = model !== "" && (await fetch(`${host}/api/tags`).then((r) => r.ok, () => false));
const skip = model === "" ? "set OMEGA_DOCS_LIVE_OLLAMA=<model> to use a local Ollama" : !up ? `no Ollama server at ${host}` : undefined;

test("a chat-completions worker drains a queued run on a real local model", { skip }, () => {
  const ops = new OpsSession();
  try {
    // The page's spec, with the model id the worker serves.
    writeFileSync(join(ops.dir, "omega.agent.json"), `${JSON.stringify({ ...SPEC, model: "local-llm" }, null, 2)}\n`);
    const queued = ops.sh('omega run --spec omega.agent.json --input "Tickets today: 3 refund requests, 1 login bug, 2 shipping delays." --durable --queued --run-store .omega/runs.sqlite');
    const worker = ops.sh(
      `OMEGA_MODEL_BASE_URL=${host}/v1 OMEGA_MODEL=${model} OMEGA_MODEL_API_KEY=ollama ` +
        "omega worker --run-store .omega/runs.sqlite --provider chat-completions --provider-id local-llm --worker-id host-1 --max-runs 1"
    );
    const status = ops.sh("omega runs list --run-store .omega/runs.sqlite");
    process.stdout.write(`${ops.transcript}\n`);
    assert.equal(queued.status, 0, queued.stderr);
    assert.equal(worker.status, 0, worker.stderr);
    assert.match(worker.stdout, /Provider: local-llm/);
    assert.match(worker.stdout, /: succeeded\n/);
    assert.equal(status.status, 0, status.stderr);
  } finally {
    ops.dispose();
  }
});
