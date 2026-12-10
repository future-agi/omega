// OmegaMemoryScopeRefInput: the scope reference an event-log event carries. Its identity fields
// decide which views see the event: a scope that sets fewer of them is broader.
import {
  createMemoryEventLog,
  createMemoryScopeRef,
  createMemoryTranslator,
  type OmegaMemoryScopeRef
} from "@omega/memory";

export async function main() {
  const acme = { tenantId: "t-1", orgId: "acme" };
  const org = createMemoryScopeRef({ id: "org:acme", scope: "org", ...acme }); // (1)
  const ada = createMemoryScopeRef({ id: "user:ada", scope: "user", ...acme, userId: "ada" });
  const bob = createMemoryScopeRef({ id: "user:bob", scope: "user", ...acme, userId: "bob" });
  const adaChat = createMemoryScopeRef({
    id: "chat:ada-7", scope: "session", ...acme, userId: "ada", sessionId: "ada-7", // (2)
    metadata: { channel: "web" }
  });
  const typo = createMemoryScopeRef({ id: "user:x", scope: "user", ...acme, userId: " " }); // (3)
  const bucket = createMemoryScopeRef({ id: "conversation-42", scope: "session" }); // (4)
  const everyone = createMemoryScopeRef({ id: "all", scope: "global" });

  const log = createMemoryEventLog();
  const producer = { id: "support-agent", source: "runtime" as const };
  const notes: [OmegaMemoryScopeRef, string][] = [
    [org, "Acme closes on Fridays."], [ada, "Ada prefers email."], [bob, "Bob prefers calls."],
    [adaChat, "Ada asked about invoice 1182."], [typo, "Meant for one user."],
    [bucket, "Chat 42 is about shipping."], [everyone, "Support hours are 9 to 5."]
  ];
  for (const [scope, text] of notes) {
    log.append({ kind: "observe", scope, producer, content: { text } });
  }

  const view = (scope: OmegaMemoryScopeRef) =>
    createMemoryTranslator({ id: "view", version: "1", scope }).translate(log) // (5)
      .entries.map((entry) => entry.text);
  const views = {
    "Ada": view(ada), "Ada's chat": view(adaChat), "Bob": view(bob), "chat 42": view(bucket)
  };
  for (const [label, texts] of Object.entries(views)) console.log(`${label}: ${texts.join(" | ")}`);
  console.log(`stored typo ref: ${JSON.stringify(typo)}`);

  let refused = "";
  try {
    createMemoryScopeRef({ id: " ", scope: "user", userId: "ada" }); // (6)
  } catch (error) {
    refused = (error as Error).message;
  }
  console.log(`blank id: ${refused}`);
  return { views, typo, adaChat, refused };
}

if (process.argv[1] === import.meta.filename) await main();
