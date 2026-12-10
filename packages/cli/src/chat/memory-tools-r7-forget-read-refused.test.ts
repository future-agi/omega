/**
 * R7 MEM-R6-1: the model `forget` tool over a store whose read is refused (a hard-linked document, `target_is_hardlinked`, MEM_STORE_FILE_REFUSED)
 * returns ok:false with the fixed value-free note "could not read memory; nothing was forgotten": no "nothing matched", no path, no error text, and
 * the facts stay in the document. A plain empty store keeps ok:true with "nothing matched". Synthetic fixtures; canaries FORGET_CANARY_<n>.
 */
import { copyFileSync, linkSync, readFileSync, renameSync, statSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "@omega/core";
import { createChatMemoryTools } from "./memory-tools.js";

const WS = "proj-x";
const AGENT = "omega-chat";
const REFUSED_NOTE = "could not read memory; nothing was forgotten";
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

interface ForgetOut { readonly ok: boolean; readonly note: string; readonly forgotten?: number }

type ToolCtx = Parameters<ReturnType<typeof createChatMemoryTools>[number]["execute"]>[1];
const CTX = {} as unknown as ToolCtx;
const toolsOf = (memory: MemoryStore) => createChatMemoryTools({ memory, workspaceId: WS, agentId: AGENT });
const forgetWith = async (memory: MemoryStore, query: string): Promise<ForgetOut> =>
  (await toolsOf(memory).find((t) => t.name === "forget")!.execute({ query }, CTX)) as unknown as ForgetOut;

/** The refused result: ok:false, the exact fixed note, and none of `hidden` anywhere in its JSON. */
function expectRefused(out: ForgetOut, hidden: readonly string[]): void {
  expect(out.ok, "a refused read is not a successful forget").toBe(false);
  expect(out.note, "the note is the fixed value-free text").toBe(REFUSED_NOTE);
  const json = JSON.stringify(out);
  expect(json, "the result does not say nothing matched").not.toContain("nothing matched");
  for (const secret of [...hidden, "FORGET_CANARY", "refused", "hardlinked", "MEM_STORE_FILE_REFUSED", tmpdir()]) {
    expect(json, `the result holds no ${secret}`).not.toContain(secret);
  }
}

describe("R7 MEM-R6-1: forget over a store whose read is refused", () => {
  it("a file store whose document is a hard-linked inode this process did not publish: ok:false, the fixed note, the facts remain", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r7-forget-refused-")));
    dirs.push(root);
    const dir = path.join(root, "store");
    const outside = path.join(root, "outside");
    await mkdir(dir);
    await mkdir(outside);
    const file = path.join(dir, "memory.json");
    const open = () => new FileMemoryStore(file, { embedder: null, encryption: false } as unknown as ConstructorParameters<typeof FileMemoryStore>[1]);
    await toolsOf(open()).find((t) => t.name === "remember")!.execute({ fact: "The user's safe code is FORGET_CANARY_801" }, CTX);
    // Give the document a fresh inode this process did not publish, then a second name: the store refuses to read it.
    copyFileSync(file, `${file}.copy`);
    renameSync(`${file}.copy`, file);
    linkSync(file, path.join(outside, "backup.json"));
    expect(statSync(file).nlink, "the document has a second name").toBe(2);
    const memory = open();
    await expect(memory.list(), "the store refuses the read").rejects.toMatchObject({ code: "MEM_STORE_FILE_REFUSED", reason: "target_is_hardlinked" });

    const out = await forgetWith(memory, "safe code FORGET_CANARY_801");
    expectRefused(out, [dir, outside, "memory.json", "backup.json"]);
    expect(readFileSync(file, "utf8"), "the fact is still in the document").toContain("FORGET_CANARY_801");
  });

  it("a store whose search rejects with a MEM_STORE_FILE_REFUSED error: ok:false, the fixed note, nothing deleted", async () => {
    const leaky = "A read in the memory store directory was refused: target is hardlinked. /tmp/secret/memory.json";
    let deletes = 0;
    class Refusing extends InMemoryMemoryStore {
      override async search(): ReturnType<InMemoryMemoryStore["search"]> { throw Object.assign(new Error(leaky), { code: "MEM_STORE_FILE_REFUSED", reason: "target_is_hardlinked" }); }
      override async delete(...args: Parameters<InMemoryMemoryStore["delete"]>): Promise<boolean> { deletes += 1; return await super.delete(...args); }
    }
    const memory = new Refusing();
    await toolsOf(memory).find((t) => t.name === "remember")!.execute({ fact: "The user's alarm code is FORGET_CANARY_802" }, CTX);
    const out = await forgetWith(memory, "alarm code FORGET_CANARY_802");
    expectRefused(out, [leaky, "/tmp/secret"]);
    expect(deletes, "nothing was deleted").toBe(0);
    expect((await memory.list()).map((record) => record.content).join("\n"), "the fact remains").toContain("FORGET_CANARY_802");
  });

  it("a plain empty store: ok:true, nothing matched", async () => {
    const out = await forgetWith(new InMemoryMemoryStore(), "anything FORGET_CANARY_803");
    expect(out.ok).toBe(true);
    expect(out.note).toBe("nothing matched");
  });
});
