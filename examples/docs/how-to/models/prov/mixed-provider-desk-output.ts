// The output block of the variation "A team on several providers" (how-to "Run the cookbook on your
// provider"). It runs mixed-provider-desk.ts against recorded replies in each vendor's own wire
// format, with a placeholder in each vendor's key variable, then says which endpoint each call
// reached and which header carried its key. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODEL_KEY_ENV } from "../../../_shared/models.ts";
import { withReplay, type RecordedRequest } from "@omega/core/testing";
import { deskExchanges, ROLE_MODELS } from "./desk-replies.ts";
import { main as desk } from "./mixed-provider-desk.ts";

const KEY_VARS = [MODEL_KEY_ENV.groq, MODEL_KEY_ENV.anthropic, MODEL_KEY_ENV.openai];

/**
 * Run the desk with placeholder keys: on its three default vendors, or with `liveModel` as
 * OMEGA_LIVE_MODEL, every role on that one model. `amount` is the refund billing asks for.
 */
export async function runDesk({ amount, liveModel }: { amount?: number; liveModel?: string } = {}) {
  const names = ["OMEGA_LIVE_MODEL", ...KEY_VARS];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  delete process.env.OMEGA_LIVE_MODEL;
  for (const name of KEY_VARS) process.env[name] = `placeholder-${name.toLowerCase()}`;
  if (liveModel !== undefined) process.env.OMEGA_LIVE_MODEL = liveModel;
  const models = liveModel === undefined
    ? ROLE_MODELS
    : { triage: liveModel, billing: liveModel, notes: liveModel };
  try {
    return await withReplay({ exchanges: deskExchanges({ amount, models }) }, () => desk());
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** One line per run of consecutive calls to the same endpoint. */
export function wireSummary(requests: readonly RecordedRequest[]): string[] {
  const runs: { url: string; header: string; count: number }[] = [];
  for (const request of requests) {
    const header = ["authorization", "x-api-key"].find((name) => request.headers[name] === "<redacted>") ?? "none";
    const last = runs.at(-1);
    if (last?.url === request.url) last.count += 1;
    else runs.push({ url: request.url, header, count: 1 });
  }
  return runs.map(({ url, header, count }) => `  ${count} call${count === 1 ? "" : "s"} to ${url}, key in ${header}`);
}

export async function main() {
  const { requests } = await runDesk();
  console.log("wire:");
  for (const line of wireSummary(requests)) console.log(line);
}

if (process.argv[1] === import.meta.filename) await main();
