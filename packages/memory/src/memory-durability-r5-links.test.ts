/**
 * R5 durability line, ruling R1 (fi-security ADDENDUM-1): a symlink at a name INSIDE the store (the document, the tombstone
 * sidecar, the lock, the keyfile, the read log) is refused and never followed to its real path. No byte is written to the link
 * target (a victim file outside the store stays byte-identical, a dangling target is not created) and nothing else is created
 * outside the store dir. Only the call rejecting is asserted, plus the bytes. One describe per name.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>; no network.
 */
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns ERASURE_CANARY_51";
const BO = "Bo keeps the spare key ERASURE_CANARY_52";
const VICTIM_TEXT = "VICTIM_FILE_ERASURE_CANARY_53: this file lives outside the store and must stay as it is\n";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [] as string[], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const CLEAR = { embedder: null, selector: null, encryption: false } as const;

/** A store dir, an outside dir holding a victim file, and the names a link can sit at. */
async function layout() {
  const top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r5-links-")));
  dirs.push(top);
  const dir = path.join(top, "store");
  const outside = path.join(top, "outside");
  await mkdir(dir);
  await mkdir(outside);
  const victim = path.join(outside, "victim.txt");
  await writeFile(victim, VICTIM_TEXT, { mode: 0o600 });
  const file = path.join(dir, "memory.json");
  return { top, dir, outside, victim, dangling: path.join(outside, "created.json"), file };
}
const clearStore = (file: string) => new FileMemoryStore(file, CLEAR as never);
const sealedStore = (file: string) => new FileMemoryStore(file, { embedder: null, selector: null } as never);
const victimText = (victim: string): string => readFileSync(victim, "utf8");
/** Every entry under `dir` with its type and bytes, so "nothing changed" is one equality. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      const info = lstatSync(full);
      const rel = path.relative(dir, full);
      if (info.isDirectory()) { out[rel] = "dir"; walk(full); }
      else if (info.isSymbolicLink()) out[rel] = "link";
      else out[rel] = `file:${readFileSync(full).toString("hex")}`;
    }
  };
  walk(dir);
  return out;
}
/** Names in `dir` that are neither the given final names nor lock files: a temp file left behind shows up here. */
const strays = (dir: string, final: readonly string[]): string[] => readdirSync(dir).filter((name) => !final.includes(name) && !name.endsWith(".lock"));
const attempt = async (run: () => unknown): Promise<"ok" | "refused"> => {
  try { await run(); return "ok"; } catch { return "refused"; }
};
/** Reads may reject or return; either way they must not write outside. */
const tryRead = async (run: () => unknown): Promise<void> => { await attempt(run); };
/** A valid document at `file` holding Ana (written by a store of its own); returns her id and the document bytes. */
async function seedDocument(file: string) {
  const ana = await clearStore(file).put({ ...base, content: ANA, tags: ["Ana"] });
  return { id: ana.id, bytes: readFileSync(file, "utf8") };
}

describe("R1 document name that is a symlink", () => {
  async function linked() {
    const at = await layout();
    const real = path.join(at.outside, "real.json");
    const seeded = await seedDocument(real);
    await symlink(real, at.file);
    return { at, real, ...seeded };
  }

  it("refuses a put onto a document symlink to an existing outside document", async () => {
    const { at } = await linked();
    const outcome = await attempt(() => clearStore(at.file).put({ ...base, content: BO }));
    expect(outcome, "a put onto a document name that is a symlink is refused").toBe("refused");
  });

  it("leaves the outside document byte-identical after a refused put", async () => {
    const { at, real, bytes } = await linked();
    const outsideBefore = snapshot(at.outside);
    await attempt(() => clearStore(at.file).put({ ...base, content: BO }));
    expect(readFileSync(real, "utf8"), "the document behind the link is byte-identical").toBe(bytes);
    expect(snapshot(at.outside), "nothing was created or changed outside the store dir").toEqual(outsideBefore);
  });

  it("leaves no temp file in the store dir after a refused put through a document symlink", async () => {
    const { at } = await linked();
    await attempt(() => clearStore(at.file).put({ ...base, content: BO }));
    expect(strays(at.dir, ["memory.json", "memory.json.reads.jsonl", "memory.json.tombstones.json"]), "entries other than the link").toEqual([]);
  });

  it("does not write outside the store when a document symlink is read with get and list", async () => {
    const { at, real, bytes, id } = await linked();
    const outsideBefore = snapshot(at.outside);
    const store = clearStore(at.file);
    await tryRead(() => store.get(id));
    await tryRead(() => store.list({ scope: "workspace", workspaceId: "w" } as never));
    expect(readFileSync(real, "utf8"), "the document behind the link is byte-identical").toBe(bytes);
    expect(snapshot(at.outside), "nothing was created or changed outside the store dir").toEqual(outsideBefore);
    expect(strays(at.dir, ["memory.json", "memory.json.reads.jsonl", "memory.json.tombstones.json"]), "no temp file in the store dir").toEqual([]);
  });

  it("refuses a put onto a dangling document symlink", async () => {
    const at = await layout();
    await symlink(at.dangling, at.file);
    const outcome = await attempt(() => clearStore(at.file).put({ ...base, content: ANA }));
    expect(outcome, "a put onto a dangling document symlink is refused").toBe("refused");
  });

  it("does not create the target of a dangling document symlink", async () => {
    const at = await layout();
    await symlink(at.dangling, at.file);
    const outsideBefore = snapshot(at.outside);
    await attempt(() => clearStore(at.file).put({ ...base, content: ANA }));
    expect(existsSync(at.dangling), "the dangling target was not created").toBe(false);
    expect(snapshot(at.outside), "nothing was created outside the store dir").toEqual(outsideBefore);
    expect(strays(at.dir, ["memory.json", "memory.json.reads.jsonl", "memory.json.tombstones.json"]), "no temp file in the store dir").toEqual([]);
  });

  it("does not write outside the store when tombstone() runs on a document symlink", async () => {
    const { at, real, bytes, id } = await linked();
    const outsideBefore = snapshot(at.outside);
    await attempt(() => clearStore(at.file).tombstone(id, { reason: "decay-eviction" }));
    expect(readFileSync(real, "utf8"), "the document behind the link is byte-identical").toBe(bytes);
    expect(snapshot(at.outside), "nothing was created or changed outside the store dir").toEqual(outsideBefore);
    expect(strays(at.dir, ["memory.json", "memory.json.reads.jsonl", "memory.json.tombstones.json"]), "no temp file in the store dir").toEqual([]);
  });

  it("does not write outside the store when delete() runs on a document symlink", async () => {
    const { at, real, bytes, id } = await linked();
    const outsideBefore = snapshot(at.outside);
    await attempt(() => clearStore(at.file).delete(id));
    expect(readFileSync(real, "utf8"), "the document behind the link is byte-identical (Ana is not erased through the link)").toBe(bytes);
    expect(snapshot(at.outside), "nothing was created or changed outside the store dir").toEqual(outsideBefore);
    expect(strays(at.dir, ["memory.json", "memory.json.reads.jsonl", "memory.json.tombstones.json"]), "no temp file in the store dir").toEqual([]);
  });

  it("does not write outside the store when update() runs on a document symlink", async () => {
    const { at, real, bytes, id } = await linked();
    const outsideBefore = snapshot(at.outside);
    await attempt(() => clearStore(at.file).update(id, { content: BO }));
    expect(readFileSync(real, "utf8"), "the document behind the link is byte-identical").toBe(bytes);
    expect(snapshot(at.outside), "nothing was created or changed outside the store dir").toEqual(outsideBefore);
    expect(strays(at.dir, ["memory.json", "memory.json.reads.jsonl", "memory.json.tombstones.json"]), "no temp file in the store dir").toEqual([]);
  });

  it("does not write outside the store when a sealed put runs on a document symlink", async () => {
    const at = await layout();
    await symlink(at.victim, at.file);
    const outsideBefore = snapshot(at.outside);
    const outcome = await attempt(() => sealedStore(at.file).put({ ...base, content: ANA }));
    expect(outcome, "a sealed put onto a document symlink is refused").toBe("refused");
    expect(victimText(at.victim), "the file behind the document link is byte-identical").toBe(VICTIM_TEXT);
    expect(snapshot(at.outside), "nothing was created or changed outside the store dir").toEqual(outsideBefore);
  });
});

describe("R1 tombstone sidecar name that is a symlink", () => {
  async function parked() {
    const at = await layout();
    const store = clearStore(at.file);
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    return { at, store, ana, sidecar: `${at.file}.tombstones.json` };
  }

  it("does not write through a sidecar name that is a symlink to an existing outside file (control: the link is moved aside as a damaged entry, never followed)", async () => {
    const { at, store, ana, sidecar } = await parked();
    await symlink(at.victim, sidecar);
    const outsideBefore = snapshot(at.outside);
    await attempt(() => store.tombstone(ana.id, { reason: "decay-eviction" }));
    expect(victimText(at.victim), "the file behind the sidecar link is byte-identical").toBe(VICTIM_TEXT);
    expect(snapshot(at.outside), "nothing was created outside the store dir").toEqual(outsideBefore);
    expect(lstatSync(sidecar, { throwIfNoEntry: false })?.isSymbolicLink() ?? false, "no link stays at the sidecar name that a write could follow").toBe(false);
  });

  it("refuses tombstone() when the sidecar is a dangling symlink and does not create the target", async () => {
    const { at, store, ana, sidecar } = await parked();
    await symlink(at.dangling, sidecar);
    const outsideBefore = snapshot(at.outside);
    const outcome = await attempt(() => store.tombstone(ana.id, { reason: "decay-eviction" }));
    expect(outcome, "a tombstone onto a dangling sidecar symlink is refused").toBe("refused");
    expect(existsSync(at.dangling), "the dangling target was not created").toBe(false);
    expect(snapshot(at.outside), "nothing was created outside the store dir").toEqual(outsideBefore);
    expect(strays(at.dir, ["memory.json", "memory.json.reads.jsonl", "memory.json.tombstones.json"]), "no temp file in the store dir").toEqual([]);
  });
});

describe("R1 lock name that is a symlink", () => {
  it("refuses a put when the lock name is a symlink to an existing outside file", async () => {
    const at = await layout();
    await symlink(at.victim, `${at.file}.lock`);
    const outsideBefore = snapshot(at.outside);
    const outcome = await attempt(() => clearStore(at.file).put({ ...base, content: ANA }, { lockTimeoutMs: 300 }));
    expect(outcome, "a put with a symlink at the lock name is refused").toBe("refused");
    expect(victimText(at.victim), "the file behind the lock link is byte-identical").toBe(VICTIM_TEXT);
    expect(snapshot(at.outside), "nothing was created outside the store dir").toEqual(outsideBefore);
    expect(strays(at.dir, ["memory.json", "memory.json.reads.jsonl", "memory.json.tombstones.json"]), "no temp file in the store dir").toEqual([]);
  });

  it("refuses a put when the lock name is a dangling symlink and does not create the target", async () => {
    const at = await layout();
    await symlink(at.dangling, `${at.file}.lock`);
    const outsideBefore = snapshot(at.outside);
    const outcome = await attempt(() => clearStore(at.file).put({ ...base, content: ANA }, { lockTimeoutMs: 300 }));
    expect(outcome, "a put with a dangling symlink at the lock name is refused").toBe("refused");
    expect(existsSync(at.dangling), "the dangling target was not created").toBe(false);
    expect(snapshot(at.outside), "nothing was created outside the store dir").toEqual(outsideBefore);
    expect(strays(at.dir, ["memory.json", "memory.json.reads.jsonl", "memory.json.tombstones.json"]), "no temp file in the store dir").toEqual([]);
  });
});

describe("R1 keyfile name that is a symlink (sealed store, first write)", () => {
  it("refuses the first sealed put when the keyfile name is a symlink to an existing outside file", async () => {
    const at = await layout();
    await symlink(at.victim, `${at.file}.key`);
    const outsideBefore = snapshot(at.outside);
    const outcome = await attempt(() => sealedStore(at.file).put({ ...base, content: ANA }));
    expect(outcome, "a first sealed put with a symlink at the keyfile name is refused").toBe("refused");
    expect(victimText(at.victim), "the file behind the keyfile link is byte-identical").toBe(VICTIM_TEXT);
    expect(snapshot(at.outside), "nothing was created outside the store dir").toEqual(outsideBefore);
    expect(strays(at.dir, ["memory.json", "memory.json.key", "memory.json.reads.jsonl", "memory.json.tombstones.json"]), "no temp file in the store dir").toEqual([]);
  });

  it("refuses the first sealed put when the keyfile name is a dangling symlink and does not create the target", async () => {
    const at = await layout();
    await symlink(at.dangling, `${at.file}.key`);
    const outsideBefore = snapshot(at.outside);
    const outcome = await attempt(() => sealedStore(at.file).put({ ...base, content: ANA }));
    expect(outcome, "a first sealed put with a dangling symlink at the keyfile name is refused").toBe("refused");
    expect(existsSync(at.dangling), "the dangling target was not created").toBe(false);
    expect(snapshot(at.outside), "nothing was created outside the store dir").toEqual(outsideBefore);
    expect(strays(at.dir, ["memory.json", "memory.json.key", "memory.json.reads.jsonl", "memory.json.tombstones.json"]), "no temp file in the store dir").toEqual([]);
  });
});

describe("R1 read log name that is a symlink", () => {
  const readAccessLog = (store: FileMemoryStore) => (store as unknown as { readAccessLog(): Promise<unknown> }).readAccessLog();
  const final = ["memory.json", "memory.json.reads.jsonl", "memory.json.tombstones.json"];

  async function withLink(target: (at: Awaited<ReturnType<typeof layout>>) => string) {
    const at = await layout();
    const store = clearStore(at.file);
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await symlink(target(at), `${at.file}.reads.jsonl`);
    return { at, store, ana };
  }

  it("does not append the read log through a symlink to an existing outside file", async () => {
    const { at, store, ana } = await withLink((a) => a.victim);
    const outsideBefore = snapshot(at.outside);
    await tryRead(() => store.get(ana.id));
    await tryRead(() => readAccessLog(store));
    expect(victimText(at.victim), "the file behind the read log link is byte-identical").toBe(VICTIM_TEXT);
    expect(snapshot(at.outside), "nothing was created outside the store dir").toEqual(outsideBefore);
    expect(strays(at.dir, final), "no temp file in the store dir").toEqual([]);
  });

  it("does not create the target of a dangling read log symlink", async () => {
    const { at, store, ana } = await withLink((a) => a.dangling);
    const outsideBefore = snapshot(at.outside);
    await tryRead(() => store.get(ana.id));
    await tryRead(() => readAccessLog(store));
    expect(existsSync(at.dangling), "the dangling target was not created").toBe(false);
    expect(snapshot(at.outside), "nothing was created outside the store dir").toEqual(outsideBefore);
    expect(strays(at.dir, final), "no temp file in the store dir").toEqual([]);
  });

  it("does not rewrite the read log through a symlink when a record is erased", async () => {
    const { at, store, ana } = await withLink((a) => a.victim);
    const outsideBefore = snapshot(at.outside);
    await attempt(() => store.delete(ana.id));
    expect(victimText(at.victim), "the file behind the read log link is byte-identical").toBe(VICTIM_TEXT);
    expect(snapshot(at.outside), "nothing was created outside the store dir").toEqual(outsideBefore);
    expect(strays(at.dir, final), "no temp file in the store dir").toEqual([]);
  });
});

describe("R1 temp name beside the document that is a symlink (control)", () => {
  it("does not write through symlinks planted at the guessable temp names beside the document", async () => {
    const at = await layout();
    const planted = [`${at.file}.${process.pid}.tmp`, `${at.file}.tmp`, `${at.file}.tombstones.json.tmp`, `${at.file}.key.tmp`];
    for (const name of planted) await symlink(at.victim, name);
    const outsideBefore = snapshot(at.outside);
    await attempt(() => clearStore(at.file).put({ ...base, content: ANA }));
    expect(victimText(at.victim), "the file behind the planted temp links is byte-identical").toBe(VICTIM_TEXT);
    expect(snapshot(at.outside), "nothing was created outside the store dir").toEqual(outsideBefore);
    expect(strays(at.dir, ["memory.json", "memory.json.reads.jsonl", ...planted.map((name) => path.basename(name))]), "no new temp file in the store dir").toEqual([]);
  });
});
