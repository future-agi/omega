/**
 * A record store keeps to the directory it was opened in, also after another store was opened at the same path once that directory had been replaced:
 * the pin of a path is the one of the store opened last, and a store opened before it must not follow it. Synthetic values only.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DreamingEngine, InMemoryDreamReceiptStore } from "./dreaming/engine.js";
import { treeOf } from "./pinned-stores.test-support.js";
import { FileMemoryStore } from "./stores/memory.js";

const REFUSED = expect.objectContaining({ code: "MEM_STORE_FILE_REFUSED" }) as never;
const ERASURE_COUNTS = Symbol.for("omega.memory.erasureCounts");
const ALL = { allTenants: true, actor: { agentId: "test" } } as const;
const record = (id: string): never =>
  ({
    id,
    kind: "semantic",
    scope: "agent",
    orgId: "acme",
    agentId: "a",
    content: `note ${id}`,
    tags: [],
    importance: 0.5,
    metadata: {},
  }) as never;

let top = "";
let ana = "";
let bo = "";
let away = "";
beforeEach(() => {
  top = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-opened-again-")));
  [ana, bo, away] = ["ana", "bo", "away"].map((name) => path.join(top, name)) as [
    string,
    string,
    string,
  ];
  mkdirSync(ana);
  mkdirSync(bo);
});
afterEach(() => rmSync(top, { recursive: true, force: true }));

const open = (directory: string, encryption = false): FileMemoryStore =>
  new FileMemoryStore(path.join(directory, "memory.json"), {
    embedder: null,
    selector: null,
    encryption,
    readLog: false,
  } as never);
const contents = async (store: FileMemoryStore): Promise<string> =>
  JSON.stringify((await store.list(undefined, ALL)).map((each) => each.content).sort());
/** Ana's directory is moved away and Bo's is moved to its path. */
const boTakesThePath = (): void => {
  renameSync(ana, away);
  renameSync(bo, ana);
};

for (const encryption of [false, true])
  describe(`a record store (${encryption ? "sealed" : "clear text"}) after another one was opened over a replaced directory`, () => {
    for (const used of [true, false])
      it(`neither reads nor changes the new directory's records when it was ${used ? "in use" : "only opened"}`, async () => {
        await open(ana, encryption).put(record("ana-1"));
        await open(bo, encryption).put(record("bo-1"));
        const own = open(ana, encryption);
        if (used) expect(await contents(own)).toContain("ana-1");
        const kept = treeOf(ana);
        boTakesThePath();
        const again = open(ana, encryption);
        const held = (await again.list(undefined, ALL))[0]!;
        const bos = treeOf(ana);

        const calls: Record<string, () => Promise<unknown>> = {
          list: () => own.list(undefined, ALL),
          get: () => own.get(held.id),
          search: () =>
            own.search({
              text: "note",
              scopes: ["agent"],
              orgId: "acme",
              agentId: "a",
              limit: 5,
            } as never),
          export: () => own.exportSnapshot(),
          put: () => own.put(record("ana-2")),
          delete: () => own.delete(held.id, ALL),
          erase: () => own.delete(held.id, { redactContent: true, ...ALL }),
          ...(encryption ? { key: () => own.exportEncryptionKey() } : {}),
        };
        for (const [name, call] of Object.entries(calls))
          await expect(call(), name).rejects.toEqual(REFUSED);
        expect(treeOf(ana)).toEqual(bos);
        expect(treeOf(away)).toEqual(kept);

        await again.put(record("bo-2"));
        expect(await contents(open(ana, encryption))).toBe('["note bo-1","note bo-2"]');
      });
  });

describe("a record store", () => {
  it("does not save into a directory that took the path while the save waited for its turn", async () => {
    const own = open(ana);
    await own.put(record("ana-1"));
    const snapshot = await own.exportSnapshot();
    await open(bo).put(record("bo-1"));
    for (const save of [() => own.put(record("ana-2")), () => own.restoreSnapshot(snapshot)]) {
      const turn = "memory.json.selection-dispatch.lock";
      symlinkSync("somebody-else", path.join(ana, turn));
      const saving = save().then(
        () => "saved",
        (error: { readonly code?: string }) => error.code,
      );
      await sleep(60);
      boTakesThePath();
      open(ana);
      const bos = treeOf(ana);
      unlinkSync(path.join(away, turn));
      expect(await saving).toBe("MEM_STORE_FILE_REFUSED");
      expect(treeOf(ana)).toEqual(bos);
      renameSync(ana, bo);
      renameSync(away, ana);
      open(ana);
    }
  });

  it("works again once its own directory is back at the path and opened there", async () => {
    const own = open(ana);
    await own.put(record("ana-1"));
    boTakesThePath();
    open(ana);
    await expect(own.put(record("ana-2"))).rejects.toEqual(REFUSED);
    renameSync(ana, bo);
    renameSync(away, ana);
    const again = open(ana);
    await own.put(record("ana-3"));
    expect(await contents(again)).toBe('["note ana-1","note ana-3"]');
    expect(await contents(own)).toBe('["note ana-1","note ana-3"]');
  });

  it("shares its directory with every other store opened there, also through a link and before the directory was made", async () => {
    const later = path.join(top, "later");
    const link = path.join(top, "link");
    const stores = [open(later), open(later)];
    await stores[0]!.put(record("one"));
    symlinkSync(later, link);
    stores.push(open(link), open(later));
    for (const [index, store] of stores.entries()) await store.put(record(`from ${index}`));
    for (const store of stores)
      expect(await contents(store)).toBe(
        '["note from 0","note from 1","note from 2","note from 3","note one"]',
      );
  });
});

describe("the rollback of a dream", () => {
  it("writes the file it had before only in the directory it started in", async () => {
    for (const openedAgain of [false, true]) {
      const file = path.join(ana, "memory.json");
      const inner = new FileMemoryStore(file, { encryption: false, readLog: false } as never);
      const start = Date.now();
      const lesson = (content: string, importance: number): never =>
        ({
          scope: "workspace",
          workspaceId: "ws",
          kind: "episodic",
          content,
          tags: ["ci"],
          importance,
          sessionId: "s",
        }) as never;
      await inner.put(
        lesson("Always run strict typecheck before publishing workspace packages", 0.75),
      );
      await inner.put(
        lesson("Always run strict typecheck and unit tests before publishing packages", 0.8),
      );
      await open(bo).put(record("bo-1"));
      let bos: Record<string, string> | undefined;
      let restored = false;
      // A store without the locked rollback of `FileMemoryStore`; another directory takes the path right after the engine's last read of it.
      const shape = Object.create(FileMemoryStore.prototype, {
        restoreChecksExpectedState: { value: true, configurable: true },
      }) as FileMemoryStore;
      const store = new Proxy(shape, {
        get(_, name) {
          const target = inner;
          if (name === Symbol.for("omega.memory.wholeStoreDreamRollback")) return undefined;
          const value: unknown = Reflect.get(target, name, target);
          if (name === "restoreSnapshot")
            return async (...given: Parameters<FileMemoryStore["restoreSnapshot"]>) => {
              const done = await target.restoreSnapshot(...given);
              restored = true;
              return done;
            };
          if (name === ERASURE_COUNTS && restored && bos === undefined)
            return async () => {
              const counts = await (value as () => unknown).call(target);
              boTakesThePath();
              if (openedAgain) open(ana);
              bos = treeOf(ana);
              return counts;
            };
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const engine = new DreamingEngine({
        store,
        receiptStore: new InMemoryDreamReceiptStore(),
        storeFilePath: file,
      });
      const { dreamId } = await engine.runDreamCycle({
        now: () => new Date(start + 60 * 86_400_000).toISOString(),
        decayConfig: { maxUnusedDays: 14 },
      });
      await expect(
        engine.rollbackDreamCycle(dreamId),
        `opened again: ${openedAgain}`,
      ).rejects.toEqual(REFUSED);
      expect(bos).toBeDefined();
      expect(treeOf(ana)["memory.json"]).toBe(bos!["memory.json"]);
      expect(existsSync(path.join(away, "memory.json"))).toBe(true);
      for (const directory of [ana, away]) rmSync(directory, { recursive: true });
      mkdirSync(ana);
      mkdirSync(bo);
    }
  });
});
