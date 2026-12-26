import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, type MemoryRecord } from "@omega/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

// S8: `omega memory erase` re-checks a verified=false receipt ONCE in the same command, after the whole set is erased,
// and its header line says what the matched records are, by kind. Evidence class: deterministic fixtures through the public CLI
// entry (memoryCommand) on the default sealed FileMemoryStore (its data key, so the verify compares keyed digests). The records
// carry the fields `omega chat` writes (memory-tools.ts remember, turn-checkpoint.ts, the runtime's automatic turn writes).
// No network, no live provider. Synthetic data only.

const FACT = "Dana ZZ1160_RECHECK_SYNTH: the parcel locker code is synthetic";
const TURN = `please remember this. ${FACT}`;
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

async function scratch(): Promise<{ readonly file: string; readonly receipts: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1160-recheck-")); dirs.push(dir);
  return { file: path.join(dir, "memory.json"), receipts: path.join(dir, "receipts") };
}

interface Run { readonly code: number; readonly stdout: string; readonly stderr: string; readonly error?: Error }

async function run(args: readonly string[]): Promise<Run> {
  const out: string[] = [];
  let stderr = "";
  const io: MemoryCommandIo = { stdout: { write: (chunk: string) => out.push(chunk) }, stdin: (async function* () {})() };
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((stderr += String(chunk)), true));
  try {
    return { code: await memoryCommand([...args], io), stdout: out.join(""), stderr };
  } catch (error) {
    return { code: 1, stdout: out.join(""), stderr, error: error as Error };
  } finally {
    spy.mockRestore();
  }
}

async function put(store: FileMemoryStore, fields: Partial<MemoryRecord> & { readonly content: string }): Promise<string> {
  const record = await store.put({ scope: "session", tags: [], importance: 0.5, metadata: {}, ...fields } as Parameters<FileMemoryStore["put"]>[0]);
  return record.id;
}

/** A `remember` write of `omega chat --project <workspace> --session <session>` (memory-tools.ts). */
const remembered = (workspaceId: string, sessionId: string, content: string) => ({
  scope: "workspace" as const, agentId: "omega-chat", workspaceId, content, tags: ["user-fact", "conversation"], importance: 0.9,
  metadata: { origin: "assistant-remember-tool", sessionId }
});
/** A turn checkpoint of the same chat (turn-checkpoint.ts): the turn's text at workspace scope. */
const checkpoint = (workspaceId: string, sessionId: string, content: string) => ({
  scope: "workspace" as const, agentId: "omega-chat", workspaceId, content, tags: ["conversation", "project"], importance: 0.4,
  metadata: { runId: `run-${sessionId}`, sessionId, projectId: workspaceId, checkpointSource: "omega-chat/turn-checkpoint" }
});
/** The runtime's automatic turn write (runtime.ts): session scope, the run's workspace, `metadata.turnRole`. */
const turn = (workspaceId: string, sessionId: string, role: "user" | "assistant", content: string) => ({
  scope: "session" as const, agentId: "omega-chat", workspaceId, sessionId, content, tags: ["conversation"], importance: 0.5,
  metadata: { runId: `run-${sessionId}`, turnRole: role }
});

async function readReceipt(dir: string, id: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path.join(dir, `${id}.json`), "utf8")) as Record<string, unknown>;
}

describe("S8 omega memory erase: one re-check of a verified=false receipt after the set, and the records by kind", () => {
  it("(a) the copy is inside the set, in a longer text: both receipts verify with the set, with no re-check line, exit 0", { timeout: 60_000 }, async () => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    // The l4gl1 shape: the chat remembered the fact in session dana-1, and session dana-2 stored the turn that holds it.
    const fact = await put(store, remembered("dana", "dana-1", FACT));
    const held = await put(store, checkpoint("dana", "dana-2", TURN));
    const result = await run(["erase", "--store", file, "--workspace-id", "dana", "--receipt-dir", receipts]);
    expect(result.error?.message).toBeUndefined();
    expect(result.code, "every receipt verifies").toBe(0);
    expect(result.stdout).not.toContain("re-checked");
    expect(result.stdout).toContain("2 erased, 2 verified");
    expect(result.stdout).not.toContain("read verified=false");
    const receipt = await readReceipt(receipts, fact);
    expect(receipt, "the set erase verified the fact again").toMatchObject({ recordId: fact, verified: true, setErase: true });
    for (const id of [fact, held]) expect((await readReceipt(receipts, id))["recheck"]).toBeUndefined();
    expect(await new FileMemoryStore(file).list()).toEqual([]);
    expect(result.stdout, "no record text on stdout").not.toContain("ZZ1160");
    const json = await scratch();
    const jsonStore = new FileMemoryStore(json.file);
    await put(jsonStore, remembered("dana", "dana-1", FACT));
    await put(jsonStore, checkpoint("dana", "dana-2", TURN));
    const body = JSON.parse((await run(["erase", "--store", json.file, "--workspace-id", "dana", "--receipt-dir", json.receipts, "--json"])).stdout) as Record<string, unknown>;
    expect(body).toMatchObject({ matched: 2, erased: 2, verified: 2 });
    expect(body["recheck"]).toBeUndefined();
  });

  it("(b) the copy is outside the selection and still stored: the re-check reads verified=false, exit 3, the holding record is named, nothing is marked verified", { timeout: 60_000 }, async () => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    const fact = await put(store, remembered("dana", "dana-1", FACT));
    const outside = await put(store, remembered("ezra", "ezra-1", FACT));
    const result = await run(["erase", "--store", file, "--workspace-id", "dana", "--receipt-dir", receipts]);
    expect(result.error?.message).toBeUndefined();
    expect(result.code, "a copy is still stored").toBe(3);
    // RED at BASE: no re-check line and no line naming the record that holds the copy.
    expect(result.stdout).toContain("re-checked 1 receipt(s) after the set: 0 verified");
    expect(result.stdout).toContain(`  memory ${fact}: a copy is still held by record ${outside}`);
    expect(result.stdout).toContain("1 erased, 0 verified");
    expect(result.stdout).toContain("1 receipt(s) read verified=false: another record outside this request holds the same text; erase it too, then re-check with omega memory delete <id> --erase");
    const receipt = await readReceipt(receipts, fact);
    expect(receipt["verified"], "nothing marked verified").toBe(false);
    expect(receipt["recheck"], "the first receipt is kept").toBeUndefined();
    expect((await new FileMemoryStore(file).list()).map((record) => record.id), "the copy outside the request is left").toEqual([outside]);
    expect(result.stdout, "no record text on stdout").not.toContain("ZZ1160");
    const body = JSON.parse((await run(["erase", "--store", file, "--workspace-id", "ezra", "--dry-run", "--json"])).stdout) as Record<string, unknown>;
    expect(body["recheck"], "a dry run re-checks nothing").toBeUndefined();
  });

  it("(c) the header names the records by kind from their fields, with no record text; a store of unknown kinds keeps the plain header", { timeout: 60_000 }, async () => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    await put(store, turn("dana", "dana-1", "user", "Dana ZZ1160_KIND_SYNTH turn one"));
    await put(store, turn("dana", "dana-1", "assistant", "Dana ZZ1160_KIND_SYNTH reply one"));
    await put(store, turn("dana", "dana-2", "user", "Dana ZZ1160_KIND_SYNTH turn two"));
    await put(store, checkpoint("dana", "dana-2", "Dana ZZ1160_KIND_SYNTH turn two, checkpointed"));
    await put(store, remembered("dana", "dana-1", "Dana ZZ1160_KIND_SYNTH fact one"));
    await put(store, remembered("dana", "dana-2", "Dana ZZ1160_KIND_SYNTH fact two"));
    await put(store, { scope: "workspace", workspaceId: "dana", content: "Dana ZZ1160_KIND_SYNTH project summary", tags: ["project", "init", "structure"], metadata: { projectId: "dana", kind: "project-init" } });
    await put(store, { scope: "workspace", workspaceId: "dana", content: "Dana ZZ1160_KIND_SYNTH loose note" });
    const header = "erase: 8 records match (workspace dana) in memory.json: 4 chat turns, 2 remembered facts, 1 summary, 1 other";
    const dry = await run(["erase", "--store", file, "--workspace-id", "dana", "--receipt-dir", receipts, "--dry-run"]);
    // RED at BASE: the header stops at the store name.
    expect(dry.stdout.split("\n")[0]).toBe(header);
    const result = await run(["erase", "--store", file, "--workspace-id", "dana", "--receipt-dir", receipts]);
    expect(result.code).toBe(0);
    expect(result.stdout.split("\n")[0]).toBe(header);
    expect(result.stdout).not.toContain("ZZ1160");
    const one = await scratch();
    const oneStore = new FileMemoryStore(one.file);
    await put(oneStore, remembered("dana", "dana-1", "Dana ZZ1160_KIND_SYNTH fact one"));
    await put(oneStore, turn("dana", "dana-1", "user", "Dana ZZ1160_KIND_SYNTH turn one"));
    expect((await run(["erase", "--store", one.file, "--workspace-id", "dana", "--dry-run"])).stdout.split("\n")[0]).toBe("erase: 2 records match (workspace dana) in memory.json: 1 chat turn, 1 remembered fact");
    const plain = await scratch();
    const plainStore = new FileMemoryStore(plain.file);
    await put(plainStore, { ownerId: "dana", sessionId: "s1", content: "Dana ZZ1160_KIND_SYNTH plain" });
    expect((await run(["erase", "--store", plain.file, "--user", "dana", "--dry-run"])).stdout.split("\n")[0], "only unknown kinds: the plain header").toBe("erase: 1 record match (owner dana) in memory.json");
    expect(await readdir(receipts)).toHaveLength(8);
  });

  it("(d) a tag copy outside the selection is not turned green: the re-check reads verified=false, exit 3, the tag's record is named", { timeout: 60_000 }, async () => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    const TAG = "ZZ1160-tag-copy-synth";
    const fact = await put(store, { scope: "workspace", workspaceId: "ws", ownerId: "dana", content: TAG });
    const tagged = await put(store, { scope: "workspace", workspaceId: "ws", content: "Ezra ZZ1160_TAG_HOLDER_SYNTH note", tags: [TAG] });
    const result = await run(["erase", "--store", file, "--user", "dana", "--receipt-dir", receipts]);
    expect(result.error?.message).toBeUndefined();
    // RED before the fix: the re-check of an id that is gone has no text to compare with the tag, so it read verified and exited 0.
    expect(result.code, "the tag still holds the erased text").toBe(3);
    expect(result.stdout).toContain("re-checked 1 receipt(s) after the set: 0 verified");
    expect(result.stdout).toContain(`  memory ${fact}: a copy is still held by record ${tagged}`);
    const receipt = await readReceipt(receipts, fact);
    expect({ verified: receipt["verified"], recheck: receipt["recheck"] }, "nothing marked verified").toEqual({ verified: false, recheck: undefined });
    expect(result.stdout).not.toContain("ZZ1160");
  });

  // One copy is in the set, so the set erase verifies the fact again after the whole set; another one is still there afterwards.
  it.each([
    ["live, of the same owner", { ownerId: "dana" }, false],
    ["parked, of the same owner", { ownerId: "dana" }, true],
    ["live, of another owner, and made from the other erased record", { ownerId: "lee" }, false]
  ])("(f) a copy inside the set and one outside it (%s): the receipt reads verified=false, exit 3", { timeout: 60_000 }, async (_, owner, parked) => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    const fact = await put(store, { ...remembered("dana", "dana-1", FACT), ownerId: "dana" });
    const held = await put(store, { ...checkpoint("dana", "dana-2", TURN), ownerId: "dana" });
    const own = owner.ownerId === "dana", outsideText = own ? `noted: ${FACT}` : FACT;
    const made = remembered("other", "other-1", outsideText);
    const outside = await put(store, { ...made, ...owner, metadata: { ...made.metadata, ...(own ? {} : { consolidatedFrom: [held] }) } });
    if (parked) expect(await store.tombstone(outside, { reason: "evict", allTenants: true, actor: { userId: "fixture-administrator" } })).toBeDefined();
    const result = await run(["erase", "--store", file, "--workspace-id", "dana", "--receipt-dir", receipts]);
    expect(result.error?.message).toBeUndefined();
    expect(result.code, "a copy is still stored").toBe(3);
    expect(result.stdout.includes(`  memory ${fact}: a copy is still held by record ${outside}`), "only a record in reach is named").toBe(own && !parked);
    expect(result.stdout.includes(`  memory ${fact}: a copy may be held by parked record ${outside};`)).toBe(parked);
    const receipt = await readReceipt(receipts, fact);
    expect(receipt["verified"]).toBe(false);
    expect(receipt["setErase"]).toBeUndefined();
    expect(result.stdout).not.toContain("ZZ1160");
  });

  it("(g) a parked record only may hold a copy, because its text is not read: here it holds something else", { timeout: 60_000 }, async () => {
    const make = async (alsoLive: boolean) => {
      const { file, receipts } = await scratch();
      const store = new FileMemoryStore(file);
      const fact = await put(store, { ...remembered("dana", "dana-1", FACT), ownerId: "dana" });
      await put(store, { ...checkpoint("dana", "dana-2", TURN), ownerId: "dana" });
      const other = await put(store, { ...remembered("other", "other-1", "the weather is fine"), ownerId: "dana" });
      const live = alsoLive ? await put(store, { ...remembered("other", "other-2", `noted: ${FACT}`), ownerId: "dana" }) : undefined;
      expect(await store.tombstone(other, { reason: "evict", allTenants: true, actor: { userId: "fixture-administrator" } })).toBeDefined();
      return { fact, other, live, receipts, args: ["erase", "--store", file, "--workspace-id", "dana", "--receipt-dir", receipts] };
    };
    const alone = await make(false), said = await run(alone.args);
    expect(said.code, "not confirmed").toBe(3);
    expect(said.stdout).toContain(`  memory ${alone.fact}: a copy may be held by parked record ${alone.other}; the text of a parked record is not read here`);
    expect(said.stdout).toContain("1 receipt(s) read verified=false: a parked record outside this request may hold the same text, and its text is not read here");
    expect(said.stdout).not.toMatch(/still held|holds the same text/u);
    expect((await readReceipt(alone.receipts, alone.fact))["auditVerificationReason"]).toMatch(/^Erasure is not confirmed: a parked record .* may still hold/u);

    const both = await make(true), body = JSON.parse((await run([...both.args, "--json"])).stdout) as { readonly recheck: Record<string, unknown> };
    expect(body.recheck).toMatchObject({ heldBy: { [both.fact]: [both.live, both.other] }, parked: [both.other] });

    const mixed = await make(true);
    expect((await run(mixed.args)).stdout).toContain(`  memory ${mixed.fact}: a copy is still held by record ${mixed.live}; a copy may be held by parked record ${mixed.other} too\n`);

    // A certain cause is not hidden behind the parked record: another owner's record made from an erased one holds the text.
    const sure = await scratch(), store = new FileMemoryStore(sure.file);
    const fact = await put(store, { ...remembered("dana", "dana-1", FACT), ownerId: "dana" });
    const turnOf = await put(store, { ...checkpoint("dana", "dana-2", TURN), ownerId: "dana" });
    const parkedToo = await put(store, { ...remembered("other", "other-1", "the weather is fine"), ownerId: "dana" });
    const made = remembered("other", "other-3", FACT);
    await put(store, { ...made, ownerId: "lee", metadata: { ...made.metadata, consolidatedFrom: [turnOf] } });
    await store.tombstone(parkedToo, { reason: "evict", allTenants: true, actor: { userId: "fixture-administrator" } });
    const told = await run(["erase", "--store", sure.file, "--workspace-id", "dana", "--receipt-dir", sure.receipts]);
    expect(told.code).toBe(3);
    expect(told.stdout).toContain(`  memory ${fact}: verified=false after the re-check: a record derived from the erased record still holds its text; a copy may be held by parked record ${parkedToo} too`);
    expect(told.stdout).toContain("receipt(s) read verified=false: a record derived from the erased record still holds its text");
  });

  it.each([
    ["a live record of another owner", false],
    ["the parked record itself", true]
  ])("(h) a copy in a tag of %s is a certain cause: the line does not say that a parked record only may hold one", { timeout: 60_000 }, async (_, onParked) => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    const fact = await put(store, { ...remembered("dana", "dana-1", FACT), ownerId: "dana" });
    if (!onParked) await put(store, { scope: "workspace", workspaceId: "dana", ownerId: "lee", content: "a note", tags: [FACT] });
    const parked = await put(store, { scope: "workspace", workspaceId: "dana", content: "the weather is fine", tags: onParked ? [FACT] : [] });
    expect(await store.tombstone(parked, { reason: "evict", allTenants: true, actor: { userId: "fixture-administrator" } })).toBeDefined();
    const result = await run(["erase", "--store", file, "--user", "dana", "--receipt-dir", receipts]);
    expect(result.code).toBe(3);
    expect(result.stdout).toContain(`its receipt names the cause; a copy may be held by parked record ${parked} too`);
    expect(result.stdout).toContain("1 receipt(s) read verified=false: each receipt names its cause");
    expect(result.stdout).not.toContain("a parked record outside this request may hold");
    expect((await readReceipt(receipts, fact))["auditVerificationReason"]).toMatch(/tag/u);
  });

  it("(e) a turn the runtime wrote with echo demotion off (no turnRole: the run id and the conversation tag) counts as a chat turn", { timeout: 60_000 }, async () => {
    const { file } = await scratch();
    const store = new FileMemoryStore(file);
    await put(store, { scope: "session", agentId: "omega-chat", workspaceId: "dana", sessionId: "dana-1", content: "Dana ZZ1160_KIND_SYNTH turn", tags: ["conversation"], metadata: { runId: "run-dana-1" } });
    await put(store, remembered("dana", "dana-1", "Dana ZZ1160_KIND_SYNTH fact"));
    const dry = await run(["erase", "--store", file, "--workspace-id", "dana", "--dry-run"]);
    // RED before the fix: the turn read as other.
    expect(dry.stdout.split("\n")[0]).toBe("erase: 2 records match (workspace dana) in memory.json: 1 chat turn, 1 remembered fact");
  });
});
