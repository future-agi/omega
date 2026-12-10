// Record-store writes are screened by default (L08-11 of the 2026-10-22 framework audit, decision D4 (a)).
//
// At e32fc3759 a `put` stored content as given: a `ghp_` token went in and `search` returned it verbatim
// (verify case V11). Now every store's `put` runs the memory write gate unless the store was built with
// `writeGate: false`: a secret refuses the write, personal data is stored masked. Ingestion screens by
// default too, with its own `writeGate: false`. One case per property.

import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { bindPayload, type PgVectorQueryClient } from "./backends/memory-pgvector-client.js";
import { PgVectorMemoryStore } from "./backends/memory-pgvector.js";
import { ingestMemoryDocument } from "./ingest/pipeline.js";
import { createMemoryRecord, FileMemoryStore, InMemoryMemoryStore, MemoryWriteBlockedError, memoryStoreWriteGate } from "./stores/memory.js";

const TOKEN = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
const EMAIL = "ada.lovelace@example.com";
const NOTE = { scope: "workspace" as const, workspaceId: "acme", tags: [], importance: 0.5 };

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-write-gate-"));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("InMemoryMemoryStore.put screens by default", () => {
  it("V11: a GitHub token refuses the write, and search cannot return it", async () => {
    const store = new InMemoryMemoryStore();
    await expect(store.put({ ...NOTE, content: `deploy token is ${TOKEN}` })).rejects.toBeInstanceOf(MemoryWriteBlockedError);
    expect(await store.list()).toEqual([]);
    const hits = await store.search({ text: "deploy token", scopes: ["workspace"], workspaceId: "acme" });
    expect(JSON.stringify(hits)).not.toContain(TOKEN);
  });

  it("the refusal names the detector and carries a stable code", async () => {
    const store = new InMemoryMemoryStore();
    const error = await store.put({ ...NOTE, content: `deploy token is ${TOKEN}` }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "MEMORY_WRITE_BLOCKED", blockedBy: ["secret.github-token"] });
  });

  it("personal data is stored masked, with the gate's findings in metadata", async () => {
    const store = new InMemoryMemoryStore();
    const saved = await store.put({ ...NOTE, content: `escalations go to ${EMAIL}` });
    expect(saved.content).not.toContain(EMAIL);
    expect(saved.content).toContain("[REDACTED:");
    expect(saved.metadata?.memoryGuard).toBeDefined();
  });

  it("writeGate: false stores content as given", async () => {
    const store = new InMemoryMemoryStore({ writeGate: false });
    const saved = await store.put({ ...NOTE, content: `deploy token is ${TOKEN}, escalations go to ${EMAIL}` });
    expect(saved.content).toBe(`deploy token is ${TOKEN}, escalations go to ${EMAIL}`);
  });

  it("writeGate options change the policy: secrets masked instead of refused", async () => {
    const store = new InMemoryMemoryStore({ writeGate: { blockOn: { secrets: false } } });
    const saved = await store.put({ ...NOTE, content: `deploy token is ${TOKEN}` });
    expect(saved.content).not.toContain(TOKEN);
  });
});

describe("other stores share the default", () => {
  it("FileMemoryStore.put refuses a token and the file never holds it", async () => {
    const file = join(scratch(), "memory.json");
    const store = new FileMemoryStore(file);
    await store.put({ ...NOTE, content: "first, clean note" });
    await expect(store.put({ ...NOTE, content: `deploy token is ${TOKEN}` })).rejects.toBeInstanceOf(MemoryWriteBlockedError);
    expect(readFileSync(file, "utf8")).not.toContain(TOKEN);
  });

  it("a backend's put (pgvector) refuses a token before any SQL is sent, and honours writeGate: false", async () => {
    const statements: string[] = [];
    const client: PgVectorQueryClient = {
      async query(sql: string, payload?: unknown): Promise<unknown> {
        statements.push(bindPayload(sql, payload));
        return undefined;
      }
    };
    const store = await PgVectorMemoryStore.open({ client, embedder: null });
    await expect(store.put({ ...NOTE, content: `deploy token is ${TOKEN}` })).rejects.toBeInstanceOf(MemoryWriteBlockedError);
    expect(statements.some((statement) => statement.includes(TOKEN))).toBe(false);
    const open = await PgVectorMemoryStore.open({ client, embedder: null, writeGate: false });
    await open.put({ ...NOTE, content: `deploy token is ${TOKEN}` });
    expect(statements.some((statement) => statement.includes("INSERT") && statement.includes(TOKEN))).toBe(true);
  });

  it("a pgvector store declares the gate it was built with", async () => {
    const client: PgVectorQueryClient = { async query(): Promise<unknown> { return undefined; } };
    const keep = await PgVectorMemoryStore.open({ client, embedder: null, writeGate: { redactPii: false } });
    const gate = memoryStoreWriteGate(keep);
    expect(gate).not.toBeUndefined();
    expect(gate).not.toBe(false);
    expect(gate === false ? undefined : gate?.screen({ scope: { protocol: "omega.memory.scope-ref.v1", scope: "global", id: "x" }, content: { text: EMAIL } }).content.text).toBe(EMAIL);
    expect(memoryStoreWriteGate(await PgVectorMemoryStore.open({ client, embedder: null, writeGate: false }))).toBe(false);
    expect(memoryStoreWriteGate(await PgVectorMemoryStore.open({ client, embedder: null }))).not.toBeUndefined();
  });

  it("every record-store backend with a writeGate option declares its gate in its constructor", () => {
    const dir = join(import.meta.dirname, "backends");
    const missing = readdirSync(dir).filter((file) => /^memory-[a-z0-9-]+\.ts$/.test(file) && !/(test|fake|client|frames|packstream|bson|sigv4|candidates|scan|supabase)/.test(file)).filter((file) => {
      const text = readFileSync(join(dir, file), "utf8");
      return /implements MemoryStore\b/.test(text) && !text.includes("declareMemoryStoreWriteGate(");
    });
    expect(missing).toEqual([]);
  });

  it("createMemoryRecord without a store's options does not screen (a record built for review, not stored)", () => {
    expect(createMemoryRecord({ ...NOTE, content: `deploy token is ${TOKEN}` }).content).toContain(TOKEN);
  });
});

describe("ingestion screens by default", () => {
  const binding = { scope: "workspace" as const, workspaceId: "acme" };
  const provenance = { sourceUri: "file:///runbook.md", channel: "upload", actor: "user:ana" };

  it("a document holding a token is refused whole, and the store is unchanged", async () => {
    const store = new InMemoryMemoryStore({ writeGate: false });
    await expect(
      ingestMemoryDocument({ id: "runbook", text: `Deploy with ${TOKEN} on Fridays.`, binding, provenance }, { store })
    ).rejects.toMatchObject({ code: "MEMING_WRITE_BLOCKED" });
    expect(await store.list()).toEqual([]);
  });

  it("personal data in a document is stored masked", async () => {
    const store = new InMemoryMemoryStore({ writeGate: false });
    await ingestMemoryDocument({ id: "contacts", text: `Escalations go to ${EMAIL} on weekdays.`, binding, provenance }, { store });
    const stored = JSON.stringify(await store.list());
    expect(stored).not.toContain(EMAIL);
    expect(stored).toContain("[REDACTED:");
  });

  it("writeGate: false on the ingest, with a store built the same way, stores the document as given", async () => {
    const store = new InMemoryMemoryStore({ writeGate: false });
    await ingestMemoryDocument({ id: "contacts", text: `Escalations go to ${EMAIL} on weekdays.`, binding, provenance }, { store, writeGate: false });
    expect(JSON.stringify(await store.list())).toContain(EMAIL);
  });
});

describe("memoryStoreWriteGate exposes the gate a store was built with", () => {
  it("returns the default gate, a configured gate, or false, for the built-in stores", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-store-gate-"));
    try {
      const fromDefault = memoryStoreWriteGate(new InMemoryMemoryStore());
      expect(typeof (fromDefault as { screen?: unknown }).screen).toBe("function");
      const configured = memoryStoreWriteGate(new InMemoryMemoryStore({ writeGate: { redactPii: false } }));
      expect(configured).not.toBe(false);
      expect(configured).not.toBe(fromDefault);
      expect(memoryStoreWriteGate(new InMemoryMemoryStore({ writeGate: false }))).toBe(false);
      const file = new FileMemoryStore(join(dir, "m.json"), { writeGate: { redactPii: false } });
      expect(memoryStoreWriteGate(file)).not.toBe(false);
      expect(memoryStoreWriteGate(new FileMemoryStore(join(dir, "n.json"), { writeGate: false }))).toBe(false);
      expect(Object.keys(file)).not.toContain("omega.memory.store-write-gate");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns undefined for a store without the property and never calls a getter", () => {
    let called = false;
    const trap = {
      get [Symbol.for("omega.memory.store-write-gate")]() {
        called = true;
        return false;
      }
    };
    expect(memoryStoreWriteGate({})).toBeUndefined();
    expect(memoryStoreWriteGate(trap)).toBeUndefined();
    expect(memoryStoreWriteGate(null)).toBeUndefined();
    expect(called).toBe(false);
  });
});
