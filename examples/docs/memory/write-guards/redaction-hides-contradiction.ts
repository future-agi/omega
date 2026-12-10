// Contradictions are checked on the redacted copy. When the only difference is a redacted span,
// the two writes look the same and no contradiction is found.
import { createMemoryEventLog, createMemoryScopeRef, createMemoryWriteGate } from "@omega/memory";

export async function main() {
  const scope = createMemoryScopeRef({ id: "acme", scope: "workspace", workspaceId: "acme" });
  const producer = { id: "ops", source: "user" as const };
  const gate = createMemoryWriteGate();

  const check = (first: string, second: string) => {
    const log = createMemoryEventLog();
    const contentKey = "billing.contact";
    const screened = gate.screen({ scope, content: { text: first }, contentKey });
    log.append({ kind: "observe", scope, producer, content: screened.content,
      metadata: { ...screened.guardMetadata } });
    const priorEvents = log.list();
    const next = gate.screen({ scope, content: { text: second }, contentKey, priorEvents });
    return next.contradictions.length;
  };

  const emails = check("Billing: dana@acme.example", "Billing: priya@acme.example"); // (1)
  const names = check("Billing: Dana", "Billing: Priya"); // (2)
  console.log(`only the email differs: ${emails} contradiction(s)`);
  console.log(`the name differs: ${names} contradiction(s)`);
  return { emails, names };
}

if (process.argv[1] === import.meta.filename) await main();
