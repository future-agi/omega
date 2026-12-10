import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DECLINED_WRITE_NEXT_STEP, DECLINED_WRITE_REFUSAL_PREFIX, approvalWriteTargets, createDeclinedWriteLedger, declineReasonForModel,
  declinedWriteRefusalReason, liftDeclinedWritesForNewUserTurn
} from "./declined-write-ledger.js";

/** The declined-write ledger: spelling, links, directories, turn lifting, messages, and a loop of links. */
let dirs: string[] = [];
const root = (): string => { const d = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-dw-"))); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs = []; });

describe("ledger matching", () => {
  it("one path in many spellings (relative, ./, nested .., absolute, trailing parts) is the same decline", () => {
    const r = root();
    const ledger = createDeclinedWriteLedger([], r);
    ledger.decline(["a/b.txt"]);
    for (const spelling of ["a/b.txt", "./a/b.txt", "a/../a/b.txt", path.join(r, "a", "b.txt"), "a//b.txt", "x/../a/./b.txt"]) {
      expect(ledger.isDeclined(spelling), spelling).toBe(true);
    }
    for (const other of ["a/b.txt.bak", "a/B.txt", "b.txt", "aa/b.txt"]) expect(ledger.isDeclined(other), other).toBe(false);
  });

  it("declining twice records once; allowing clears it; allowing something else clears nothing; an empty list is a no-op", () => {
    const r = root();
    const backing: string[] = [];
    const ledger = createDeclinedWriteLedger(backing, r);
    ledger.decline(["f.txt"]); ledger.decline(["./f.txt", "f.txt"]);
    expect(backing).toHaveLength(1);
    ledger.allow(["g.txt"]); ledger.allow([]); ledger.decline([]);
    expect(ledger.isDeclined("f.txt")).toBe(true);
    ledger.allow(["sub/../f.txt"]);
    expect(ledger.isDeclined("f.txt")).toBe(false);
    expect(ledger.declined()).toEqual([]);
  });

  it("declined() is a copy: editing it cannot change the ledger", () => {
    const ledger = createDeclinedWriteLedger([], root());
    ledger.decline(["f.txt"]);
    (ledger.declined() as string[]).length = 0;
    expect(ledger.isDeclined("f.txt")).toBe(true);
  });

  it("replacing a declined file's directory is closed too; a sibling directory is not", () => {
    const r = root();
    const ledger = createDeclinedWriteLedger([], r);
    ledger.decline(["pkg/src/main.ts"]);
    expect(ledger.isDeclined("pkg/src")).toBe(true);
    expect(ledger.isDeclined("pkg")).toBe(true);
    expect(ledger.isDeclined("pkg/src2")).toBe(false);
    expect(ledger.isDeclined("pkg/tests")).toBe(false);
  });

  it("a symlink to a declined file, a symlinked directory holding it, and a hard link are all the same decline", () => {
    const r = root();
    mkdirSync(path.join(r, "real"));
    writeFileSync(path.join(r, "real", "f.txt"), "x");
    symlinkSync("real", path.join(r, "dirlink"));
    symlinkSync("real/f.txt", path.join(r, "filelink"));
    const ledger = createDeclinedWriteLedger([], r);
    ledger.decline(["real/f.txt"]);
    expect(ledger.isDeclined("dirlink/f.txt")).toBe(true);
    expect(ledger.isDeclined("filelink")).toBe(true);
    const declinedViaLink = createDeclinedWriteLedger([], r);
    declinedViaLink.decline(["dirlink/f.txt"]);
    expect(declinedViaLink.isDeclined("real/f.txt")).toBe(true);
  });

  it("a dangling symlink resolves to where it would land; a loop of links is an error, never silently 'not declined'", () => {
    const r = root();
    symlinkSync("target-not-yet-created.txt", path.join(r, "dangling"));
    const ledger = createDeclinedWriteLedger([], r);
    ledger.decline(["target-not-yet-created.txt"]);
    expect(ledger.isDeclined("dangling")).toBe(true);
    symlinkSync("l2", path.join(r, "l1"));
    symlinkSync("l1", path.join(r, "l2"));
    expect(() => ledger.isDeclined("l1")).toThrow();
  });

  it("a ledger shares one backing array: every ledger over it sees every decline, and lifting empties them all", () => {
    const r = root();
    const backing: string[] = [];
    const a = createDeclinedWriteLedger(backing, r);
    const b = createDeclinedWriteLedger(backing, r);
    a.decline(["one.txt"]);
    expect(b.isDeclined("one.txt")).toBe(true);
    b.decline(["two.txt"]);
    const lifted = liftDeclinedWritesForNewUserTurn(backing);
    expect(lifted.map((p) => path.basename(p)).sort()).toEqual(["one.txt", "two.txt"]);
    expect(a.isDeclined("one.txt")).toBe(false);
    expect(b.isDeclined("two.txt")).toBe(false);
    expect(liftDeclinedWritesForNewUserTurn(backing)).toEqual([]);
  });
});

describe("approvalWriteTargets and messages", () => {
  const req = (toolName: string, args: Record<string, unknown>) => ({ toolName, arguments: args, toolCallId: "c", runId: "r", reason: "x" } as never);
  it("reads the path argument of each file-writing tool, and nothing for a read, a missing or non-string path", () => {
    expect(approvalWriteTargets(req("file_write", { path: "a.txt", content: "x" }))).toEqual(["a.txt"]);
    expect(approvalWriteTargets(req("edit_file", { path: "b.txt" }))).toEqual(["b.txt"]);
    expect(approvalWriteTargets(req("file_delete", { path: "c.txt" }))).toEqual(["c.txt"]);
    for (const args of [{}, { path: 5 }, { path: "" }, { path: null }]) expect(approvalWriteTargets(req("file_write", args))).toEqual([]);
    expect(approvalWriteTargets(req("file_read", { path: "a.txt" }))).toEqual([]);
    expect(approvalWriteTargets(req("web_search", { query: "q" }))).toEqual([]);
  });

  it("the refusal names up to three paths relative to the root, then counts the rest, and carries the stable prefix and next step", () => {
    const r = "/work/proj";
    const few = declinedWriteRefusalReason(["/work/proj/a.txt", "/work/proj/b/c.txt"], r);
    expect(few.startsWith(DECLINED_WRITE_REFUSAL_PREFIX)).toBe(true);
    expect(few).toContain("a.txt, b/c.txt");
    expect(few).toContain(DECLINED_WRITE_NEXT_STEP);
    const many = declinedWriteRefusalReason(["/work/proj/1", "/work/proj/2", "/work/proj/3", "/work/proj/4", "/work/proj/5"], r);
    expect(many).toContain("1, 2, 3 and 2 more");
    expect(declinedWriteRefusalReason(["/elsewhere/x"], r)).toContain("/elsewhere/x");
    expect(declinedWriteRefusalReason(["/work/proj/../outside"], r)).not.toContain("proj/../outside, ..");
  });

  it("declineReasonForModel keeps the gate's reason, adds the constraint once, and does not double a prefix or a full stop", () => {
    const paths = ["/work/proj/a.txt"];
    expect(declineReasonForModel(undefined, paths, "/work/proj")).toMatch(/^Declined: the operator did not confirm this action\. The write to a\.txt did not happen/);
    expect(declineReasonForModel("Declined: no.", paths, "/work/proj")).toMatch(/^Declined: no\. The write/);
    expect(declineReasonForModel("not now", paths, "/work/proj")).toMatch(/^Declined: not now\. The write/);
    expect(declineReasonForModel("  ", paths, "/work/proj")).toMatch(/^Declined: {1,2}\.|^Declined:/);
    expect(declineReasonForModel("why?", paths, "/work/proj")).toMatch(/^Declined: why\? The write/);
    expect(declineReasonForModel("no", paths, "/work/proj").split(DECLINED_WRITE_NEXT_STEP)).toHaveLength(2);
  });
});
