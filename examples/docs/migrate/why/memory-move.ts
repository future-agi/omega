// The memory guide's "After the move" example: memory that goes where your data goes. An account
// assistant saves each user's billing facts with a tool, in a file store on a laptop. The records
// move to SQLite with vectors in a sealed bundle that carries recall probes: the bundle is checked
// before import, and the probes run again on the new store. There, each user recalls only their
// own records, and erasing a user's records needs approval and returns a receipt for each record.
// Set OMEGA_LIVE_MODEL to a vendor:model id to run it for real.
import { join } from "node:path";
import { agent, runAgent, tool, type ToolApprovalHandler } from "@omega/core";
import {
  captureMemoryRecallProbes,
  exportPortableMemoryBundleFromStore,
  FileMemoryStore,
  filterMemoryRecordsForScopeIdentity,
  importPortableMemoryBundle,
  parsePortableMemoryBundle,
  serializePortableMemoryBundle,
  SqliteVectorMemoryStore,
  verifiablyDeleteMemory,
  verifyPortableMemoryRecall,
  type MemoryStore
} from "@omega/memory";

export const INSTRUCTIONS = "Save billing facts with remember. Erase with forget. Use memory.";
export const ADA = "ada@acme.example";
export const BO = "bo@globex.example";
export const QUESTION = "Where do my invoices go?";
// Billing addresses are what this assistant keeps, so its memory writes store personal data as written (by
// default the runtime and every store mask it; a detected secret pattern is still refused).
export const KEEP_ADDRESSES = { redactPii: false } as const;

const remember = tool({
  name: "remember",
  description: "Save one lasting billing fact about the signed-in user.",
  inputSchema: { fact: "string" },
  execute: async ({ fact }: { fact: string }, context) => {
    if (context.userId === undefined) return { saved: false };
    await context.remember({
      scope: "user",
      ownerId: context.userId,
      kind: "semantic",
      content: fact,
      tags: ["billing"],
      importance: 0.9
    });
    return { saved: true };
  }
});

// Erasure cannot be undone, so it always asks. Each deleted record returns a receipt.
const forgetIn = (store: MemoryStore) =>
  tool({
    name: "forget",
    description: "Erase everything saved about the signed-in user.",
    inputSchema: { reason: "string" },
    annotations: { risk: "high", approval: { mode: "always", reason: "Erasure is final." } },
    execute: async (_input: { reason: string }, context) => {
      if (context.userId === undefined) return { erased: 0 };
      const all = await store.list("user");
      const mine = filterMemoryRecordsForScopeIdentity(all, { ownerId: context.userId });
      const receipts = [];
      for (const record of mine) receipts.push(await verifiablyDeleteMemory(store, record.id));
      return { erased: receipts.length, verified: receipts.every((receipt) => receipt.verified) };
    }
  });

// The privacy desk's rule: an erasure must say why.
const privacyDesk: ToolApprovalHandler = (request) =>
  String(request.arguments.reason ?? "").trim().length > 0
    ? { approved: true, reviewerId: "privacy-desk" }
    : { approved: false, reason: "Say why the data should be erased.", reviewerId: "privacy-desk" };

export async function main(
  dir = ".",
  model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini"
) {
  const assistant = (store: MemoryStore) =>
    agent({
      name: "Account assistant",
      instructions: INSTRUCTIONS,
      model,
      tools: [remember, forgetIn(store)],
      memory: { enabled: true, scopes: ["user"] }
    });

  // On a laptop: a file store. Two users at two companies save their billing facts.
  const laptop = new FileMemoryStore(join(dir, "memory.json"), { writeGate: KEEP_ADDRESSES });
  const facts = {
    [ADA]: "Remember: invoices go to ap@acme.example and each one needs a PO number.",
    [BO]: "Remember: invoices go to billing@globex.example and we pay net 30."
  };
  for (const [userId, message] of Object.entries(facts)) {
    await runAgent(assistant(laptop), message, { memory: laptop, memoryWriteGate: KEEP_ADDRESSES, run: { userId } });
  }
  console.log(`laptop: ${(await laptop.list("user")).length} records`);

  // The move: a sealed bundle with recall probes, checked before import and after.
  const scopes = ["user" as const];
  const probes = [ADA, BO].map((ownerId) => ({ text: QUESTION, scopes, ownerId }));
  const recallProbes = await captureMemoryRecallProbes(laptop, probes);
  const sealed = await exportPortableMemoryBundleFromStore(laptop, {
    exporterId: "laptop",
    recallProbes
  });
  const { bundle, verification } = parsePortableMemoryBundle(serializePortableMemoryBundle(sealed));
  const production = await SqliteVectorMemoryStore.open(join(dir, "memory.db"), { writeGate: KEEP_ADDRESSES });
  const moved = await importPortableMemoryBundle(bundle, production);
  const recall = await verifyPortableMemoryRecall(bundle!, production);
  console.log(`bundle ok=${verification.ok}, imported ${moved.imported}, recall same=${recall.ok}`);

  // The same assistant on the new store: Bo recalls Globex's facts and never Acme's.
  const bo = await runAgent(assistant(production), QUESTION, {
    memory: production,
    run: { userId: BO }
  });
  console.log(`bo: ${String(bo.content)}`);

  // Ada asks to be forgotten. The privacy desk approves, and every deletion is verified.
  const ada = await runAgent(assistant(production), "Forget me, I am closing my account.", {
    memory: production,
    run: { userId: ADA },
    approveTool: privacyDesk
  });
  console.log(`forget: ${JSON.stringify(ada.toolResults[0]?.content)}`);
  const owners = (await production.list("user")).map((record) => record.ownerId);
  console.log(`left: ${owners.join(", ")}`);
  await production.close();
  return { moved, recall, bo, ada, owners };
}

if (process.argv[1] === import.meta.filename) await main();
