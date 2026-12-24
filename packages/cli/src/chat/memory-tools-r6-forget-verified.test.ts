/**
 * R6 durability line, F-G: the model `forget` tool says "verified absent" only when the deletion receipt of every forgotten id is verified. A receipt
 * that is not verified (a file residual, an audit residual) gives a note that says the facts were erased and not verified absent, with a value-free
 * cause and no path, id or text. Synthetic fixtures; canaries FORGET_CANARY_<n>.
 */
import { linkSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "@omega/core";
import { createChatMemoryTools } from "./memory-tools.js";

const WS = "proj-x";
const AGENT = "omega-chat";
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

interface ForgetOut { readonly ok: boolean; readonly forgotten: number; readonly proof: readonly { readonly hash: string; readonly verified: boolean }[]; readonly note: string }

async function rememberThenForget(memory: InMemoryMemoryStore | FileMemoryStore, facts: readonly string[], query: string): Promise<ForgetOut> {
  const tools = createChatMemoryTools({ memory, workspaceId: WS, agentId: AGENT });
  const remember = tools.find((t) => t.name === "remember")!;
  const forget = tools.find((t) => t.name === "forget")!;
  for (const fact of facts) await remember.execute({ fact }, {} as never);
  return (await forget.execute({ query }, {} as never)) as unknown as ForgetOut;
}

/** The note does not claim verified absence, says the facts were erased and not verified, and holds none of `hidden`. */
function expectNotVerifiedNote(out: ForgetOut, cause: string, hidden: readonly string[]): void {
  expect(out.forgotten, "the delete removed the fact").toBeGreaterThan(0);
  expect(out.proof.some((item) => !item.verified), "at least one receipt is not verified").toBe(true);
  expect(out.note, "the note does not claim verified absence").not.toBe("erased + verified absent");
  expect(out.note, "the note says the erase is not verified absent").toMatch(/not verified absent/i);
  expect(out.note, "the note names the value-free cause").toContain(cause);
  for (const secret of [...hidden, "FORGET_CANARY", tmpdir()]) expect(out.note, `the note holds no ${secret}`).not.toContain(secret);
}

describe("R6 F-G: the model forget tool says verified absent only over verified receipts", () => {
  it("a store that reports a physical residual gives 'not verified absent' with a file residual cause", async () => {
    class Residual extends InMemoryMemoryStore {
      physicalErasureResidual(): boolean { return true; }
    }
    const out = await rememberThenForget(new Residual(), ["The user's locker code is FORGET_CANARY_701"], "The user's locker code is FORGET_CANARY_701");
    expectNotVerifiedNote(out, "file residual", []);
    expect(out.proof[0]!.verified, "the proof says unverified").toBe(false);
  });

  it("a store that cannot redact its audit log gives 'not verified absent' with an audit residual cause", async () => {
    const memory = new InMemoryMemoryStore();
    (memory as unknown as { redactMemoryOperations?: unknown }).redactMemoryOperations = undefined;
    const out = await rememberThenForget(memory, ["The user's bike lock is FORGET_CANARY_702"], "The user's bike lock is FORGET_CANARY_702");
    expectNotVerifiedNote(out, "audit residual", []);
  });

  it("one verified receipt and one unverified receipt: the note does not say verified absent", async () => {
    let deletes = 0;
    class SecondLeaves extends InMemoryMemoryStore {
      override async delete(...args: Parameters<InMemoryMemoryStore["delete"]>): Promise<boolean> { deletes += 1; return await super.delete(...args); }
      physicalErasureResidual(): boolean { return deletes >= 2; }
    }
    const memory = new SecondLeaves(), tools = createChatMemoryTools({ memory, workspaceId: WS, agentId: AGENT });
    for (const fact of ["The garden gate code is FORGET_CANARY_703 alpha", "The garden gate code is FORGET_CANARY_703 beta"]) await tools.find((t) => t.name === "remember")!.execute({ fact }, {} as never);
    const forget = tools.find((t) => t.name === "forget")!;
    const { closest } = (await forget.execute({ query: "garden gate code FORGET_CANARY_703" }, {} as never)) as { closest: { id: string }[] };
    const out = (await forget.execute({ ids: closest.map((row) => row.id) }, {} as never)) as unknown as ForgetOut;
    expect(out.forgotten, "both facts were erased").toBe(2);
    expect(out.proof.map((item) => item.verified), "the first receipt verifies, the second does not").toEqual([true, false]);
    expectNotVerifiedNote(out, "file residual", []);
  });

  it("a file store whose document has a second hard link gives 'not verified absent' with no path in the note", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-r6-fg-"));
    dirs.push(root);
    const dir = path.join(root, "store");
    const outside = path.join(root, "outside");
    await mkdir(dir);
    await mkdir(outside);
    const file = path.join(dir, "memory.json");
    const memory = new FileMemoryStore(file, { embedder: null, encryption: false } as never);
    const tools = createChatMemoryTools({ memory, workspaceId: WS, agentId: AGENT });
    await tools.find((t) => t.name === "remember")!.execute({ fact: "The user's spare key is under FORGET_CANARY_704" }, {} as never);
    linkSync(file, path.join(outside, "backup.json"));
    expect(statSync(file).nlink, "the document has a second name").toBe(2);
    const out = (await tools.find((t) => t.name === "forget")!.execute({ query: "The user's spare key is under FORGET_CANARY_704" }, {} as never)) as unknown as ForgetOut;
    expectNotVerifiedNote(out, "file residual", [dir, outside, "memory.json", "backup.json"]);
  });

  it("every receipt verified: the note says erased + verified absent", async () => {
    const out = await rememberThenForget(new InMemoryMemoryStore(), ["The user's favourite tea is FORGET_CANARY_705"], "The user's favourite tea is FORGET_CANARY_705");
    expect(out.proof.every((item) => item.verified), "every receipt verifies").toBe(true);
    expect(out.note).toBe("erased + verified absent");
  });
});
