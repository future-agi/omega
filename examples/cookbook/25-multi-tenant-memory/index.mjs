/**
 * Cookbook 25: multi-tenant memory. One helpdesk agent and one memory store serve two customer
 * companies, Acme and Globex. Each run sees only its own tenant's records; an admin can explain why a
 * record was withheld, list what a tenant can see, and offboard a tenant with erasure receipts.
 *
 * Keyless by default: a scripted model answers from whatever the runtime recalled into its system
 * prompt. With OMEGA_LIVE_VERTEX=1 (and OMEGA_VERTEX_CREDS) the two customer questions run on Gemini
 * through Vertex AI: two model calls. The admin steps never call a model.
 *
 *     node examples/cookbook/25-multi-tenant-memory/index.mjs
 */
import {
  createMemoryRecord,
  filterMemoryRecordsForScopeIdentity,
  InMemoryMemoryStore,
  memoryAdmissionVerdict,
  runAgent,
  verifiablyDeleteMemory
} from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

// 1. One store, many tenants. Each record carries the tenant id its scope requires: orgId for "org",
//    ownerId for "user". "global" needs none, because it is shared with everyone on purpose.
export async function seedHelpdesk(store) {
  const put = (record) => store.put(createMemoryRecord({ tags: ["helpdesk"], importance: 0.7, ...record }));
  return {
    acmePolicy: await put({ scope: "org", orgId: "acme", content: "Acme refund policy: full refunds within 30 days of purchase." }),
    globexPolicy: await put({ scope: "org", orgId: "globex", content: "Globex refund policy: no cash refunds, store credit within 14 days." }),
    aliceNote: await put({ scope: "user", ownerId: "alice", orgId: "acme", content: "Alice wants refund updates by email." }),
    danNote: await put({ scope: "user", ownerId: "dan", orgId: "globex", content: "Dan wants refund updates by phone." }),
    supportHours: await put({ scope: "global", content: "Support hours are 09:00 to 17:00 UTC, Monday to Friday." })
  };
}

// 2. The helpdesk agent. The tenant ids come from your authentication layer on every run, never from
//    the conversation. Recall passes them to the store, which admits a record only on a match.
export function helpdesk(model) {
  return {
    id: "helpdesk",
    name: "Helpdesk",
    instructions:
      "You answer customer questions for the customer's own company. Use only the memory context. " +
      "If it holds no policy, say you can't find one. Reply in one or two sentences.",
    model: model.id,
    memory: { enabled: true, scopes: ["global", "org", "user", "session"], writeUserMessages: true, topK: 5 }
  };
}

export async function askHelpdesk({ store, model, question, userId, orgId, sessionId }) {
  return runAgent(helpdesk(model), question, {
    providers: [model],
    memory: store,
    run: { sessionId, ...(userId !== undefined ? { userId } : {}), ...(orgId !== undefined ? { orgId } : {}) }
  });
}

// 3. The scripted model answers only from the "Memory context" block of its system prompt.
export function memoryContext(request) {
  const system = request.messages.find((message) => message.role === "system")?.content ?? "";
  const at = system.indexOf("Memory context");
  return at === -1 ? "" : system.slice(at);
}

export function answerFromMemory(request) {
  const memory = memoryContext(request);
  const policy = /(\w+ refund policy: [^\n]+)/.exec(memory)?.[1];
  const channel = /refund updates by (\w+)/.exec(memory)?.[1];
  if (policy === undefined) return "I can't find a refund policy for your account.";
  return channel === undefined ? policy : `${policy} Updates go out by ${channel}.`;
}

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-helpdesk", turns: [answerFromMemory, answerFromMemory] } });
}

// 4. Admin tools. Why was a record withheld from an identity? Which records can an identity see?
//    store.list() without { identity } applies no tenant rule: it returns every tenant's records.
export function whyWithheld(record, identity) {
  return memoryAdmissionVerdict(record, { text: "", scopes: [record.scope], ...identity });
}

export async function visibleTo(store, identity) {
  return filterMemoryRecordsForScopeIdentity(await store.list(), identity);
}

// 5. Offboard a tenant: select what the tenant OWNS, then erase each record with a receipt. "What it
//    can see" is the wrong list, because it includes global records shared with every tenant. The
//    runtime's automatic session records carry ownerId but no orgId, so they are selected by user.
export async function offboardTenant(store, { orgId, userIds }) {
  const owned = (await store.list()).filter(
    (record) => record.orgId === orgId || (record.ownerId !== undefined && userIds.includes(record.ownerId))
  );
  const receipts = [];
  for (const record of owned) {
    receipts.push(await verifiablyDeleteMemory(store, record.id, { reason: `offboarding ${orgId}`, requestedBy: "ops" }));
  }
  return receipts;
}

export const QUESTION = "What is the refund policy, and how will I get refund updates?";

if (isMain(import.meta.url)) {
  const store = new InMemoryMemoryStore();
  const seeded = await seedHelpdesk(store);
  const model = createModel();

  const alice = await askHelpdesk({ store, model, question: QUESTION, userId: "alice", orgId: "acme", sessionId: "ticket-1" });
  const dan = await askHelpdesk({ store, model, question: QUESTION, userId: "dan", orgId: "globex", sessionId: "ticket-2" });
  console.log(`alice@acme: ${alice.content}`);
  console.log(`dan@globex: ${dan.content}`);

  const verdict = whyWithheld(seeded.globexPolicy, { ownerId: "alice", orgId: "acme" });
  console.log(`Globex's policy, for alice@acme: admitted=${verdict.admitted} gate=${verdict.gate}`);
  console.log(`store.list("org") returns orgs: ${(await store.list("org")).map((record) => record.orgId).join(", ")}`);
  const globexView = await visibleTo(store, { orgId: "globex" });
  console.log(`visible to org globex: ${globexView.map((record) => record.scope).join(", ")}`);

  const receipts = await offboardTenant(store, { orgId: "globex", userIds: ["dan"] });
  const scopes = receipts.map((receipt) => receipt.scope).sort();
  console.log(`offboarded globex: ${receipts.length} records (${scopes.join(", ")}), all verified: ${receipts.every((r) => r.found && r.verified)}`);
  const left = await store.list();
  const leaked = left.some((record) => record.orgId === "globex" || record.ownerId === "dan");
  console.log(`left in store: ${left.length} records, globex or dan data left: ${leaked}`);
}
