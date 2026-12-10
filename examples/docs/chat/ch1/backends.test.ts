// chat/setup-and-login "How chat picks a model": each launch resolves its backend and model, or says
// what credential is missing, without a model turn or a network call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./backends.ts";

test("every launch on the page resolves as printed", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.deepEqual(lines, [
    "$ omega chat --backend echo",
    "  backend=echo  model=echo",
    "$ omega chat --backend ollama --model qwen3",
    "  backend=ollama  model=qwen3",
    "$ omega chat --backend lmstudio",
    "  backend=lmstudio  model=local-model",
    "$ GROQ_API_KEY=... omega chat --backend groq",
    "  backend=groq  model=openai/gpt-oss-120b",
    "$ OPENROUTER_API_KEY=... OMEGA_OPENROUTER_MODEL=qwen/qwen3-coder omega chat --backend openrouter",
    "  backend=openrouter  model=qwen/qwen3-coder",
    "$ omega chat --backend mistral    # key in ~/.omega/mistral.key",
    "  backend=mistral  model=mistral-large-latest",
    "$ TEAM_VLLM_KEY=... OMEGA_PROVIDERS_FILE=~/.omega/custom-providers.json omega chat --backend team-vllm",
    "  backend=team-vllm  model=qwen2.5-coder-32b",
    `$ omega setup --answers '{"backend":"ollama","model":"qwen3"}' --apply --check --yes && omega chat`,
    "  backend=ollama  model=qwen3",
    "$ omega chat --backend openai",
    "  setup required: No openai credential found.",
    "$ omega chat --backend gateway",
    "  setup required: The gateway backend needs an OpenAI-compatible endpoint: set OMEGA_MODEL_BASE_URL (and OMEGA_MODEL, OMEGA_MODEL_API_KEY), or choose another backend with --backend.",
    "$ omega chat --backend vertex",
    "  setup required: No Vertex service-account credential found."
  ]);
  assert.equal(log.mock.callCount(), lines.length);
});
