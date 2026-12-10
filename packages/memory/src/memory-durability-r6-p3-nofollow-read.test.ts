/**
 * R6, R5-P3-a: a store read that checks a name with `lstat` and then reads it by path follows a link planted between the two calls.
 * Each case below plants the link right after the check returned (a hook on the check, keyed to the calling function), then expects
 * the read to be refused with StoreFileRefusedError (MEM_STORE_FILE_REFUSED, no path in the message) and the bytes outside the store
 * not to be served. Sites: the document read (`readDocumentJson`, stores/memory.ts), the sealed-document read of the key export
 * (`exportKey`, stores/memory-file-encryption.ts) and the default key file read (`readKeyFile`, same file).
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { StoreFileRefusedError } from "./store-file-write.js";
import { FileMemoryStore } from "./stores/memory.js";

const hook = vi.hoisted(() => ({
  /** The path whose check plants the link, the function name that must be on the stack, and the planter (runs once). */
  file: "", caller: "", plant: undefined as (() => void) | undefined
}));

function fire(file: unknown): void {
  if (hook.plant === undefined || String(file) !== hook.file) return;
  if (!String(new Error().stack).includes(hook.caller)) return;
  const plant = hook.plant;
  hook.plant = undefined;
  plant();
}

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
      let result: unknown, failure: unknown, failed = false;
      try { result = actual.lstatSync(...args); } catch (error) { failed = true; failure = error; }
      fire(args[0]);
      if (failed) throw failure;
      return result;
    }) as typeof actual.lstatSync
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: (async (...args: Parameters<typeof actual.lstat>) => {
      let result: unknown, failure: unknown, failed = false;
      try { result = await actual.lstat(...args); } catch (error) { failed = true; failure = error; }
      fire(args[0]);
      if (failed) throw failure;
      return result;
    }) as typeof actual.lstat
  };
});

const dirs: string[] = [];
afterEach(() => { hook.plant = undefined; hook.file = ""; hook.caller = ""; });
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, tags: [] as string[], metadata: {} };
const CLEAR = { embedder: null, selector: null, encryption: false } as never;

function fixture() {
  const top = mkdtempSync(path.join(tmpdir(), "omega-r6-p3-nofollow-read-"));
  dirs.push(top);
  const root = path.join(top, "root"), outside = path.join(top, "outside");
  mkdirSync(root); mkdirSync(outside);
  return { root, outside, document: path.join(root, "memory.json"), victim: path.join(outside, "memory.json") };
}

function swapToLink(name: string, target: string): () => void {
  return () => { unlinkSync(name); symlinkSync(target, name); };
}

describe("R6 R5-P3-a: a store read opens the checked name without following a link", () => {
  it("the document read refuses a link planted after its lstat check and serves nothing from the outside document", async () => {
    const at = fixture();
    const bo = await new FileMemoryStore(at.victim, CLEAR).put({ ...base, content: "Bo keeps the outside ledger ERASURE_CANARY_71" });
    const ana = await new FileMemoryStore(at.document, CLEAR).put({ ...base, content: "Ana waters the ferns ERASURE_CANARY_72" });
    const store = new FileMemoryStore(at.document, CLEAR);
    Object.assign(hook, { file: at.document, caller: "refuseLinkedDocument", plant: swapToLink(at.document, at.victim) });
    const outcome = await store.get(bo.id).then((record) => ({ record }), (error: unknown) => ({ error }));
    expect(hook.plant, "the link was planted after the check").toBeUndefined();
    expect("record" in outcome ? outcome.record?.content : undefined, "nothing from the outside document is served").toBeUndefined();
    expect("error" in outcome ? outcome.error : undefined, "the read is refused").toBeInstanceOf(StoreFileRefusedError);
    expect(String((outcome as { error?: Error }).error?.message)).not.toContain(at.root);
    expect(ana.id).not.toBe(bo.id);
  });

  it("the key export refuses a link planted at the document name after its check", async () => {
    const at = fixture();
    await new FileMemoryStore(at.document).put({ ...base, content: "Ana waters the ferns ERASURE_CANARY_73" });
    writeFileSync(at.victim, "{}", { mode: 0o600 });
    const store = new FileMemoryStore(at.document);
    Object.assign(hook, { file: at.document, caller: "resolveStoreTarget", plant: swapToLink(at.document, at.victim) });
    const failure = await store.exportEncryptionKey().then(() => undefined, (error: unknown) => error);
    expect(hook.plant, "the link was planted after the check").toBeUndefined();
    expect(failure, "the export is refused as a link, not read through it").toBeInstanceOf(StoreFileRefusedError);
  });

  it("the default key file read refuses a link planted after its lstat check and does not use the outside key", async () => {
    const at = fixture();
    await new FileMemoryStore(at.document).put({ ...base, content: "Ana waters the ferns ERASURE_CANARY_74" });
    const keyFile = `${at.document}.key`;
    const outsideKey = path.join(at.outside, "other.key");
    writeFileSync(outsideKey, randomBytes(32).toString("base64"), { mode: 0o600 });
    const held = readFileSync(outsideKey, "utf8");
    const store = new FileMemoryStore(at.document);
    Object.assign(hook, { file: keyFile, caller: "refuseLinkedDocument", plant: swapToLink(keyFile, outsideKey) });
    const failure = await store.exportEncryptionKey().then(() => undefined, (error: unknown) => error);
    expect(hook.plant, "the link was planted after the check").toBeUndefined();
    expect(failure, "the key read is refused as a link").toBeInstanceOf(StoreFileRefusedError);
    expect(readFileSync(outsideKey, "utf8"), "the outside key is byte-identical").toBe(held);
  });

  it("CONTROL without a planted link the document and the key read as before", async () => {
    const at = fixture();
    const ana = await new FileMemoryStore(at.document).put({ ...base, content: "Ana waters the ferns ERASURE_CANARY_75" });
    const store = new FileMemoryStore(at.document);
    expect((await store.get(ana.id))?.content).toBe("Ana waters the ferns ERASURE_CANARY_75");
    expect(Buffer.from(await store.exportEncryptionKey(), "base64")).toHaveLength(32);
  });
});
