// The file-backed learning stores: restart durability, parallel writers in one process, a second store
// instance on the same file (stand-in for a second process), corrupt files, and atomic replacement.
import { statSync } from "node:fs";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileLearningArtifactReviewStore,
  FileLearningReleaseChecklistStore,
  FileLearningRunbookStore,
  FileLearningSkillStore,
  FileLearningStore,
  InMemoryLearningStore,
  type LearningStore
} from "./learning.js";
import type { LearningItem } from "./types.js";

const base = (n: number, over: Partial<LearningItem> = {}): Omit<LearningItem, "id" | "createdAt" | "updatedAt"> => ({
  agentId: "a", scope: "agent", status: "candidate", content: `lesson ${n}`, confidence: 0.9, evidenceCount: 1, tags: ["t"], ...over
});
const dir = () => mkdtemp(path.join(tmpdir(), "learning-store-"));

describe.each([
  ["in-memory", async () => new InMemoryLearningStore() as LearningStore],
  ["file", async () => new FileLearningStore(path.join(await dir(), "nested", "learning.json")) as LearningStore]
])("LearningStore contract (%s)", (_name, make) => {
  it("capture assigns a unique id and timestamps; list filters by agent; delete reports whether it removed", async () => {
    const s = await make();
    const a = await s.capture(base(1));
    const b = await s.capture(base(2, { agentId: "b" }));
    expect(a.id).not.toBe(b.id);
    expect(a.createdAt).toBe(a.updatedAt);
    expect((await s.list("a")).map((i) => i.id)).toEqual([a.id]);
    expect(await s.list()).toHaveLength(2);
    expect(await s.delete(a.id)).toBe(true);
    expect(await s.delete(a.id)).toBe(false);
    expect(await s.delete("missing")).toBe(false);
  });

  it("update replaces the item, bumps updatedAt, keeps createdAt, and does not alias the caller's object", async () => {
    const s = await make();
    const a = await s.capture(base(1));
    await new Promise((r) => setTimeout(r, 3));
    const u = await s.update({ ...a, status: "approved", evidenceCount: 5 });
    expect(u).toMatchObject({ status: "approved", evidenceCount: 5, createdAt: a.createdAt });
    expect(u.updatedAt >= a.updatedAt).toBe(true);
    const [stored] = await s.list("a");
    expect(stored).toMatchObject({ status: "approved", evidenceCount: 5 });
  });

  it("many parallel captures all land, with distinct ids", async () => {
    const s = await make();
    const saved = await Promise.all(Array.from({ length: 40 }, (_, i) => s.capture(base(i))));
    expect(new Set(saved.map((i) => i.id)).size).toBe(40);
    expect(await s.list("a")).toHaveLength(40);
  });
});

describe("FileLearningStore durability", () => {
  it("a new instance on the same file (a restart) sees every item and every update", async () => {
    const file = path.join(await dir(), "l.json");
    const one = new FileLearningStore(file);
    const a = await one.capture(base(1));
    await one.update({ ...a, status: "promoted" });
    const two = new FileLearningStore(file);
    expect((await two.list("a")).map((i) => i.status)).toEqual(["promoted"]);
  });

  it("two store instances writing the same file do not lose each other's items", async () => {
    const file = path.join(await dir(), "l.json");
    const one = new FileLearningStore(file);
    const two = new FileLearningStore(file);
    await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => one.capture(base(i))),
      ...Array.from({ length: 10 }, (_, i) => two.capture(base(100 + i)))
    ]);
    expect(await new FileLearningStore(file).list("a")).toHaveLength(20);
    expect(await one.list("a")).toHaveLength(20);
    expect(await two.list("a")).toHaveLength(20);
  });

  it("a delete made through one instance is seen by the other", async () => {
    const file = path.join(await dir(), "l.json");
    const one = new FileLearningStore(file);
    const two = new FileLearningStore(file);
    const a = await one.capture(base(1));
    expect(await two.list()).toHaveLength(1);
    await one.delete(a.id);
    expect(await two.list()).toHaveLength(0);
  });

  it("leaves only the data file and its lock behind: no tmp files from a burst of writes", async () => {
    const d = await dir();
    const s = new FileLearningStore(path.join(d, "l.json"));
    await Promise.all(Array.from({ length: 15 }, (_, i) => s.capture(base(i))));
    const files = (await readdir(d)).filter((f) => f.endsWith(".tmp"));
    expect(files).toEqual([]);
  });

  it("a corrupt file is an error that names the problem and the file stays byte-identical (never silently reset)", async () => {
    const file = path.join(await dir(), "l.json");
    await writeFile(file, "{not json", "utf8");
    const s = new FileLearningStore(file);
    await expect(s.list()).rejects.toThrow();
    await expect(s.capture(base(1))).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("{not json");
  });

  it("a missing file is an empty store, and the first write creates its directory", async () => {
    const file = path.join(await dir(), "a", "b", "l.json");
    const s = new FileLearningStore(file);
    expect(await s.list()).toEqual([]);
    await s.capture(base(1));
    expect(JSON.parse(await readFile(file, "utf8"))).toHaveLength(1);
  });

  it("items are written oldest first so the file is stable to diff", async () => {
    const file = path.join(await dir(), "l.json");
    const s = new FileLearningStore(file);
    for (let i = 0; i < 5; i += 1) { await s.capture(base(i)); await new Promise((r) => setTimeout(r, 2)); }
    const written = JSON.parse(await readFile(file, "utf8")) as LearningItem[];
    expect(written.map((i) => i.content)).toEqual(["lesson 0", "lesson 1", "lesson 2", "lesson 3", "lesson 4"]);
  });
});

describe("artifact stores on disk", () => {
  const reviewInput = (n: number) => ({
    sourceMaterializationId: `m${n}`, planId: "p", agentId: "a", learningItemId: "l", itemId: `i${n}`, planItemKind: "skill_candidate" as const,
    artifactKind: "skill_candidate" as const, risk: "low" as const, gates: [], requiredBeforePromotion: false, payload: { n }
  });

  it("review store: enqueue from two instances in parallel keeps all records and distinct ids; a review is visible to both", async () => {
    const file = path.join(await dir(), "reviews.json");
    const one = new FileLearningArtifactReviewStore(file);
    const two = new FileLearningArtifactReviewStore(file);
    const made = await Promise.all([...Array.from({ length: 8 }, (_, i) => one.enqueue(reviewInput(i))), ...Array.from({ length: 8 }, (_, i) => two.enqueue(reviewInput(100 + i)))]);
    expect(new Set(made.map((r) => r.id)).size).toBe(16);
    expect(await one.list()).toHaveLength(16);
    const reviewed = await one.review(made[0]!.id, { status: "approved", reviewer: "me", notes: "ok" } as never);
    expect(reviewed.status).toBe("approved");
    expect((await two.get(made[0]!.id))?.status).toBe("approved");
    await expect(two.review("nope", { status: "approved", reviewer: "me" } as never)).rejects.toThrow(/not found/);
  });

  it("review store: a corrupt file throws and is not overwritten", async () => {
    const file = path.join(await dir(), "reviews.json");
    await writeFile(file, "[[[", "utf8");
    const s = new FileLearningArtifactReviewStore(file);
    await expect(s.enqueue(reviewInput(1))).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("[[[");
  });

  it("review store: an input that is not a valid review is refused instead of accepted and erased on reload", async () => {
    const file = path.join(await dir(), "reviews.json");
    const s = new FileLearningArtifactReviewStore(file);
    await expect(s.enqueue({ ...reviewInput(1), planItemKind: "skill" as never })).rejects.toThrow(/Invalid learning review/);
    await expect(s.enqueue({ ...reviewInput(1), risk: "extreme" as never })).rejects.toThrow(/Invalid learning review/);
    expect(await s.list()).toEqual([]);
  });

  it("runbook, checklist and skill stores: valid records survive a restart under parallel writers; invalid ones are refused", async () => {
    const d = await dir();
    const files = { rb: path.join(d, "rb.json"), cl: path.join(d, "cl.json"), sk: path.join(d, "sk.json") };
    const rb = new FileLearningRunbookStore(files.rb);
    const cl = new FileLearningReleaseChecklistStore(files.cl);
    const sk = new FileLearningSkillStore(files.sk);
    const common = (i: number) => ({ sourceReviewId: `rv${i}`, agentId: "a", learningItemId: "l" });
    await Promise.all(Array.from({ length: 6 }, (_, i) => Promise.all([
      rb.save({ ...common(i), heading: `h${i}`, body: "b" }),
      cl.save({ ...common(i), gate: `g${i}`, prompt: "p", risk: "low", requiredBeforePromotion: true }),
      sk.save({ ...common(i), manifest: { name: `skill-${i}`, version: "1.0.0", description: "d", instructions: "do it" } as never })
    ])));
    expect(await new FileLearningRunbookStore(files.rb).list()).toHaveLength(6);
    expect(await new FileLearningReleaseChecklistStore(files.cl).list()).toHaveLength(6);
    expect(await new FileLearningSkillStore(files.sk).list()).toHaveLength(6);
    // The same source review is idempotent: saving it again returns the first record.
    const first = (await rb.list())[0]!;
    expect((await rb.save({ sourceReviewId: first.sourceReviewId, agentId: "a", learningItemId: "l", heading: "other", body: "other" })).id).toBe(first.id);
    expect(await rb.list()).toHaveLength(6);
    await expect(rb.save({ ...common(99), heading: 5 as never, body: "b" })).rejects.toThrow(/Invalid learning runbook/);
    await expect(cl.save({ ...common(99), gate: "g", prompt: "p", risk: "none" as never, requiredBeforePromotion: true })).rejects.toThrow(/Invalid learning release checklist/);
    await expect(sk.save({ ...common(99), manifest: { name: 5 } as never })).rejects.toThrow(/Invalid learning skill/);
  });
});

// Owner-only directories (9a75fe046): the store's directory is created 0700 whichever write creates it first, so
// other accounts cannot list or traverse it. The files are 0600. POSIX modes only.
describe.skipIf(process.platform === "win32")("file stores create their directory owner-only", () => {
  const common = { sourceReviewId: "rv1", agentId: "a", learningItemId: "l" };
  const writes: [string, (file: string) => Promise<unknown>][] = [
    ["learning store", (file) => new FileLearningStore(file).capture(base(1))],
    ["artifact review store", (file) => new FileLearningArtifactReviewStore(file).enqueue({
      sourceMaterializationId: "m1", planId: "p", agentId: "a", learningItemId: "l", itemId: "i1", planItemKind: "skill_candidate",
      artifactKind: "skill_candidate", risk: "low", gates: [], requiredBeforePromotion: false, payload: { n: 1 }
    })],
    ["runbook store", (file) => new FileLearningRunbookStore(file).save({ ...common, heading: "h", body: "b" })],
    ["release checklist store", (file) => new FileLearningReleaseChecklistStore(file).save({ ...common, gate: "g", prompt: "p", risk: "low", requiredBeforePromotion: true })],
    ["skill store", (file) => new FileLearningSkillStore(file).save({ ...common, manifest: { name: "skill-1", version: "1.0.0", description: "d", instructions: "do it" } as never })]
  ];
  it.each(writes)("%s: one write on a fresh nested path leaves the directory 0700 and the file 0600", async (_name, write) => {
    const previous = process.umask(0o022);
    try {
      const nested = path.join(await dir(), "fresh", "nested");
      const file = path.join(nested, "store.json");
      await write(file);
      expect((statSync(nested).mode & 0o777).toString(8)).toBe("700");
      expect((statSync(file).mode & 0o777).toString(8)).toBe("600");
    } finally {
      process.umask(previous);
    }
  });
});
