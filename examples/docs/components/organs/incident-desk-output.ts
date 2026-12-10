// Run incident-desk.ts on recorded replies: the story it prints, then, per incident, the organ
// messages each fixer request carried (a dash for none).
import { withReplay } from "@omega/core/testing";
import { main as example } from "./incident-desk.ts";
import { incidentExchanges } from "./replies.ts";

const TAG = /\[(PRESSURE|TOOL-SKILL|ADVERSARIAL-VERIFY)\]/g;

export async function main() {
  delete process.env.OMEGA_LIVE_MODEL;
  const replay = await withReplay({ exchanges: incidentExchanges() }, () => example());
  const perRequest = replay.requests.map((r) => {
    const text = [r.view.system, ...r.view.messages.map((m) => m.text)].join("\n");
    return [...new Set([...text.matchAll(TAG)].map((m) => m[1]))].join(" ") || "-";
  });
  const lines = [
    `inc-1 fixer requests: ${perRequest.slice(1, 8).join(" | ")}`,
    `inc-2 fixer requests: ${perRequest.slice(9).join(" | ")}`
  ];
  for (const line of lines) console.log(line);
  return { ...replay, lines };
}

if (process.argv[1] === import.meta.filename) await main();
