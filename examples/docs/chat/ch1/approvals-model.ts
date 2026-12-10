// A standalone launcher for the scripted model behind chat/approvals-and-safety: an OpenAI-compatible endpoint on
// 127.0.0.1 that asks for the page's risky actions (the plans in approvals.ts), so the page's piped
// `omega chat --backend gateway --json` command can run in your own shell with no key. It prints the three
// variables that point `--backend gateway` at it, then serves until you stop it. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/approvals-model.ts [port]
import { PLANS } from "./approvals.ts";
import { gatewayEnv, startScriptedModel } from "./scripted-model.ts";

export async function main(port = Number(process.argv[2] ?? 4010)) {
  const model = await startScriptedModel(PLANS, port);
  const env = gatewayEnv(model);
  console.log(`export OMEGA_MODEL_BASE_URL=${env.OMEGA_MODEL_BASE_URL} OMEGA_MODEL=${env.OMEGA_MODEL} OMEGA_MODEL_API_KEY=${env.OMEGA_MODEL_API_KEY}`);
  return model;
}

if (process.argv[1] === import.meta.filename) {
  const model = await main();
  const stop = () => { void model.close().then(() => process.exit(0)); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
