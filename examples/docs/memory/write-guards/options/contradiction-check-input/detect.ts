// ContradictionCheckInput: scope, content and contentKey decide which prior events conflict.
import {
  createMemoryEventLog,
  createMemoryScopeRef,
  detectContradictions,
  type ContradictionCheckInput
} from "@omega/memory";

export async function main() {
  const acme = createMemoryScopeRef({ id: "acme", scope: "workspace", workspaceId: "acme" });
  const globex = createMemoryScopeRef({ id: "globex", scope: "workspace", workspaceId: "globex" });
  const producer = { id: "ops", source: "user" as const };
  const log = createMemoryEventLog();
  log.append({ id: "limit-100", kind: "observe", scope: acme, producer,
    content: { text: "The API rate limit is 100 requests per minute." } });
  log.append({ id: "owner-dana", kind: "observe", scope: acme, producer,
    content: { text: "Dana owns billing." }, metadata: { contentKey: "billing.owner" } });

  const say = (text: string) => ({ text });
  const limit500 = say("The API rate limit is 500 requests per minute.");
  const checks: Array<[string, ContradictionCheckInput]> = [
    ["new value", { scope: acme, content: limit500 }], // (1)
    ["addition", { scope: acme, content: say("The API rate limit is 100 requests/minute/key.") }],
    ["other scope", { scope: globex, content: limit500 }], // (2)
    ["keyed", { scope: acme, content: say("Priya runs it."), contentKey: "billing.owner" }] // (3)
  ];
  const found: Record<string, string[]> = {};
  for (const [label, input] of checks) {
    found[label] = detectContradictions(input, log.list()).map((conflict) =>
      `${conflict.existingEventId} by ${conflict.basis}` +
        (conflict.overlap !== undefined ? ` (overlap ${conflict.overlap})` : ""));
    console.log(`${label}: [${found[label]!.join(", ")}]`);
  }
  return found;
}

if (process.argv[1] === import.meta.filename) await main();
