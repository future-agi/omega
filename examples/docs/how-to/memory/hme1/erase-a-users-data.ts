// How-to: erase a user's data. Find every record the user owns, erase each one with a receipt that
// proves what was removed without keeping it, and check the store file for what is left.
import { createDecipheriv, createHash } from "node:crypto";
import { FileThreadStore, type ThreadStore } from "@omega/core";
import { appendFile, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileMemoryStore,
  isMemoryConnector, supportsMemoryBlockErasure,
  memoryDeletionReceiptToJson,
  verifiablyDeleteMemories,
  verifiablyEraseMemoryBlock,
  type MemoryBlockCreateInput,
  type MemoryConnector,
  type MemoryStore
} from "@omega/memory";

export const PHONE = "+351 912 345 678";

export async function seedShop(store: FileMemoryStore) {
  const orgId = "shop";
  const profile = await store.put({ scope: "user", ownerId: "alice", orgId, tags: ["profile"],
    content: "Alice Martins prefers email.", importance: 0.6 });
  const chat = await store.put({ scope: "session", ownerId: "alice", orgId, sessionId: "chat-1",
    agentId: "shop-assistant", tags: ["conversation"], importance: 0.3,
    content: `My phone number is ${PHONE}.` }); // (1)
  await store.createLink({ sourceId: chat.id, targetId: profile.id, kind: "about" });
  await store.put({ scope: "workspace", workspaceId: "support", orgId, tags: [], importance: 0.5,
    content: "Alice Martins reported the invoice bug on 12 September." }); // (2)
  await store.put({ scope: "user", ownerId: "bob", orgId, tags: [], importance: 0.5,
    content: "Bob prefers SMS." });
}

export async function findUserData(
  store: MemoryStore, userId: string, name: string, orgId: string
) {
  if (typeof orgId !== "string" || !orgId.trim() || orgId !== orgId.trim()) {
    throw new Error("Provide one non-empty orgId without surrounding whitespace.");
  }
  const records = (await store.list()).filter((record) => record.orgId === orgId); // (1)
  return {
    owned: records.filter((record) => record.ownerId === userId),
    mentions: records.filter(
      (record) => record.ownerId !== userId && String(record.content).includes(name) // (2)
    )
  };
}

// Each row binds one principal to a physical thread key. The application supplies all bindings.
interface TranscriptErasure {
  registry: readonly { orgId: string; userId: string; sessionId: string }[];
  threadStore: Pick<ThreadStore, "load" | "clear">;
}

export async function eraseUser(
  store: MemoryStore, userId: string, name: string, log: string, orgId: string,
  transcripts?: TranscriptErasure
) {
  const { owned, mentions } = await findUserData(store, userId, name, orgId);
  await refuseSharedBlockEdits(store, userId); // (1)
  const mine = new Set<string>(), others = new Set<string>();
  for (const row of transcripts?.registry ?? []) {
    (row.orgId === orgId && row.userId === userId ? mine : others).add(row.sessionId);
  }
  const sessions = [...new Set([...mine,
    ...owned.flatMap((record) => typeof record.sessionId === "string" ? [record.sessionId] : [])])];
  const blocks = await checkUserBlocks(store, userId, orgId, sessions); // (2)
  const skippedSharedTranscripts: string[] = [], exclusiveTranscripts: string[] = [];
  for (const key of mine) {
    (others.has(key) ? skippedSharedTranscripts : exclusiveTranscripts).push(key); // (3)
  }
  if (exclusiveTranscripts.length > 0) {
    const threadStore = transcripts?.threadStore;
    if (typeof threadStore?.clear !== "function") throw new Error("Transcript store must support clear.");
    for (const key of exclusiveTranscripts) {
      await threadStore.clear(key);
      if ((await threadStore.load(key)).length) throw new Error("Transcript replay is not empty.");
    }
  }
  const receipts = await verifiablyDeleteMemories(store, owned.map((record) => record.id), {
    reason: "GDPR Art. 17 request REQ-88",
    requestedBy: "dpo@shop.example" // (4)
  }); // (5)
  for (const receipt of receipts) {
    if (!receipt.found || !receipt.verified || receipt.auditContentResidual) { // (6)
      throw new Error(`Erasure of ${receipt.recordId} is incomplete.`);
    }
    await appendFile(log, `${JSON.stringify(memoryDeletionReceiptToJson(receipt))}\n`); // (7)
    console.log(`erased ${receipt.scope} record: keyed digest ${receipt.contentSha256?.length} hex, ` + // (8)
      `links cascaded ${receipt.cascadedLinkIds.length}, ` +
      `log entries redacted ${receipt.auditEntriesRedacted}`);
  }
  await eraseCheckedBlocks(store, blocks, log);
  return { mentions, skippedSharedTranscripts };
}

// Blocks an agent wrote for the user (working memory) are user data too. A block carries no orgId:
// run this step against a store that serves one organization.
export async function eraseUserBlocks(
  store: MemoryStore, userId: string, log: string, orgId: string, sessionIds: readonly string[] = []
) {
  await eraseCheckedBlocks(store, await checkUserBlocks(store, userId, orgId, sessionIds), log);
}

// Every block check runs here, before eraseUser erases a transcript or a record.
export async function checkUserBlocks(
  store: MemoryStore, userId: string, orgId: string, sessionIds: readonly string[] = []
) {
  if (!isMemoryConnector(store)) return [];
  const owned = (await store.listBlocks({ ownerId: userId })).filter((block) => {
    const blockOrg = Object.hasOwn(block, "orgId") ? (block as { orgId?: unknown }).orgId : undefined;
    return block.ownerId === userId && (blockOrg === undefined || blockOrg === orgId); // (1)
  });
  if (owned.length === 0) return [];
  if (!supportsMemoryBlockErasure(store)) {
    throw new Error("Refusing to erase owned blocks: the memory store must support eraseBlock.");
  }
  if ((store as { tenancy?: unknown }).tenancy === "multi-tenant") {
    throw new Error("Refusing to erase blocks in a multi-tenant store: a block carries no orgId.");
  }
  if ((await store.list()).some((record) => typeof record.orgId === "string" && record.orgId !== orgId)) {
    throw new Error("Refusing to erase blocks: the store holds more than one organization's records.");
  }
  if (!owned.every((block) => block.scope === "session" || managedTagMatches(block, orgId, sessionIds))) {
    throw new Error("Refusing to erase blocks: a working-memory block's tag names another organization, " +
      "so the store holds more than one organization's blocks.");
  }
  if (!owned.every((block) => managedTagMatches(block, orgId, sessionIds))) {
    throw new Error("Refusing to erase blocks: a session-scope working-memory block's tag matches no session " +
      "id of this user in this organization; pass the block's session ids to eraseUserBlocks.");
  }
  return owned;
}

async function eraseCheckedBlocks(store: MemoryStore, blocks: readonly { id: string }[], log: string) {
  if (!isMemoryConnector(store)) return;
  for (const block of blocks) {
    const receipt = await verifiablyEraseMemoryBlock(store, block.id, {
      reason: "GDPR Art. 17 request REQ-88", requestedBy: "dpo@shop.example"
    });
    if (!receipt.verified || receipt.auditContentResidual) { // (2)
      throw new Error(`Erasure of block ${block.id} is incomplete.`);
    }
    await appendFile(log, `${JSON.stringify(receipt)}\n`); // (3)
    console.log(`erased block: log entries redacted ${receipt.auditEntriesRedacted}`);
  }
}

// A block the agent manages carries a tag hashed from its binding, organization included. A
// user-scope tag is keyed by the user id; a session-scope tag (the default) by the session id: the
// one the runtime stamps in the block's metadata, or one the caller supplies. Either passes only
// when hashed for this organization or for a run with no organization.
function managedTagMatches(block: Awaited<ReturnType<MemoryConnector["listBlocks"]>>[number], orgId: string,
  sessionIds: readonly string[]) {
  const managed = block.tags.filter((tag) => tag.startsWith("omega:working:v1:"));
  if (managed.length === 0) return true;
  if ((block.scope !== "user" && block.scope !== "session") || block.agentIds.length !== 1) return false;
  const stamped = block.metadata?.sessionId;
  const scopeIds = block.scope === "user" ? [block.ownerId]
    : [...sessionIds, ...(typeof stamped === "string" ? [stamped] : [])]; // (4)
  const tagFor = (org: string | undefined, scopeId: string | undefined) => "omega:working:v1:" +
    createHash("sha256").update(JSON.stringify(
      [block.agentIds[0], block.namespace, org, block.workspaceId, block.ownerId, block.scope, scopeId])).digest("hex");
  return managed.every((tag) => scopeIds.some((id) => tag === tagFor(orgId, id) || tag === tagFor(undefined, id)));
}

// A block with no owner is shared: under unboundBlockEdits every user who sees it can edit it, so its
// text mixes their words and its log names each editor. The guide cannot pick one user's words out of
// it, so it refuses before it erases anything and names the blocks for the operator.
export async function refuseSharedBlockEdits(store: MemoryStore, userId: string) {
  if (!isMemoryConnector(store)) return;
  const owned = new Set((await store.listBlocks()).filter((block) => block.ownerId === userId).map(({ id }) => id));
  const edited = new Set((await store.listOperations()).flatMap((op) =>
    op.blockId !== undefined && op.actorUserId === userId && !owned.has(op.blockId) ? [op.blockId] : [])); // (1)
  if (edited.size > 0) {
    throw new Error(`Refusing to erase: the user edited blocks with no owner (${[...edited].join(", ")}), ` +
      "and their text cannot be told apart from other users' text. Replace each block, then erase again.");
  }
}

// Prepare the replacement while the original still exists. Review and save only this input.
export async function prepareSharedBlockReplacement(
  store: MemoryConnector, blockId: string, kept: string
): Promise<MemoryBlockCreateInput> {
  const block = (await store.listBlocks({ ids: [blockId] })).find(({ id }) => id === blockId);
  if (!block || block.ownerId !== undefined) throw new Error("Expected an existing ownerless block.");
  const { label, scope, namespace, workspaceId, agentIds, tags, readOnly, limit } = block;
  return { // (2)
    label, content: kept, scope, agentIds, tags, readOnly,
    ...(namespace !== undefined && { namespace }), ...(workspaceId !== undefined && { workspaceId }),
    ...(limit !== undefined && { limit })
  };
}

// Use the saved input rather than reading the original: an incomplete attempt may have deleted it.
export async function replaceSharedBlock(
  store: MemoryConnector, blockId: string, input: MemoryBlockCreateInput, log: string
) {
  const receipt = await verifiablyEraseMemoryBlock(store, blockId, {
    reason: "GDPR Art. 17 request REQ-88", requestedBy: "dpo@shop.example"
  });
  if (!receipt.verified) throw new Error(`Erasure of block ${blockId} is incomplete.`); // (3)
  await appendFile(log, `${JSON.stringify(receipt)}\n`);
  return store.createBlock(input); // (4)
}

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-"));
  const file = join(dir, "memory.json");
  await seedShop(new FileMemoryStore(file, { writeGate: { redactPii: false } }));

  const store = new FileMemoryStore(file, { writeGate: { redactPii: false } });
  const log = join(dir, "erasures.jsonl");
  const threadStore = new FileThreadStore({ directory: join(dir, "threads") });
  const registry = [{ orgId: "shop", userId: "alice", sessionId: "shop/alice/private" }];
  await threadStore.append("shop/alice/private", [{ role: "user", content: PHONE }]);
  const { mentions, skippedSharedTranscripts } = await eraseUser(store, "alice", "Alice Martins", log, "shop",
    { registry, threadStore });
  for (const record of mentions) console.log(`review by hand: ${record.content}`);
  for (const id of skippedSharedTranscripts) console.log(`shared transcript, review by hand: ${id}`);

  const left = await store.list();
  const onDisk = async (path: string) => (await readStoreText(path)).includes(PHONE); // (1)
  console.log(`records left: ${left.length}, owned by alice: ` +
    `${left.filter((record) => record.ownerId === "alice").length}`);
  console.log(`phone number in memory.json: ${await onDisk(file)}, ` +
    `in erasures.jsonl: ${await onDisk(log)}`);
  return { dir, file, log, left };
}

if (process.argv[1] === import.meta.filename) await main();


/** The text of a store file; a sealed store is opened with the keyfile beside it, other files read as is. */
export async function readStoreText(file: string): Promise<string> {
  const raw = await readFile(file, "utf8");
  let envelope: { omegaMemoryEncrypted?: unknown; iv?: string; tag?: string; data?: string };
  try { envelope = JSON.parse(raw); } catch { return raw; }
  if (envelope === null || typeof envelope !== "object" || envelope.omegaMemoryEncrypted !== 1) return raw;
  const key = Buffer.from((await readFile(`${file}.key`, "utf8")).trim(), "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv ?? "", "base64"), { authTagLength: 16 });
  decipher.setAAD(Buffer.from("omega-memory-file/v1", "utf8"));
  decipher.setAuthTag(Buffer.from(envelope.tag ?? "", "base64"));
  return Buffer.concat([decipher.update(Buffer.from(envelope.data ?? "", "base64")), decipher.final()]).toString("utf8");
}
