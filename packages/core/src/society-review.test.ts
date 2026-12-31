// The review of a finished society's changes on real temporary folders: what each decision applies to the workspace.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  decideSocietyReview,
  listSocietyReviews,
  orderSocietyReviewEntries,
  readSocietyReview,
  SOCIETY_REVIEW_SHARED_ENTRY,
  verifiedSocietyReviewIds,
  writeSocietyReview,
  type SocietyReviewEntry,
  type SocietyReviewVerdict,
} from "./society-review.js";
import {
  resolveSocietyMemberWorkDirectoryOptions,
  snapshotSocietyWorkDirectory,
} from "./society-work-directory.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const RUN = "society-1";
const result = (
  id: string,
  verdict: SocietyReviewVerdict,
  paths: readonly string[],
): SocietyReviewEntry => ({
  id,
  memberId: `member-${id}`,
  verdict,
  decision: "pending",
  rollup: id,
  changes: paths.map((path) => ({ path, change: "changed" })),
});

type Files = Readonly<Record<string, string>>;
function write(root: string, files: Files): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** A workspace with `before`, a run whose staged copy holds `after`, and the review of `entries`. */
async function reviewed(
  before: Files,
  after: Files,
  entries: readonly SocietyReviewEntry[],
  holdsMore = false,
) {
  const workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), "society-review-")));
  folders.push(workspaceRoot);
  write(workspaceRoot, before);
  const runDirectory = join(workspaceRoot, ".omega/society-copies", RUN);
  mkdirSync(join(runDirectory, "root"), { recursive: true });
  write(join(runDirectory, "root"), after);
  const options = resolveSocietyMemberWorkDirectoryOptions({
    parentDirectory: runDirectory,
    ignoreNames: [".omega", ".git"],
  });
  const review = writeSocietyReview({
    runDirectory,
    runId: RUN,
    entries,
    before: (await snapshotSocietyWorkDirectory(workspaceRoot, options)).entries,
    after: (await snapshotSocietyWorkDirectory(join(runDirectory, "root"), options)).entries,
    options,
    holdsMore,
  });
  const read = (path: string): string | undefined =>
    existsSync(join(workspaceRoot, path))
      ? readFileSync(join(workspaceRoot, path), "utf8")
      : undefined;
  return {
    workspaceRoot,
    runDirectory,
    review,
    read,
    decide: (decisions: Parameters<typeof decideSocietyReview>[2]) =>
      decideSocietyReview({ workspaceRoot }, RUN, decisions),
  };
}

describe("the order of a review", () => {
  it("puts failed results first, then unverified, then verified, and keeps the order of equal ones", () => {
    const entries = [
      result("v1", "verified", []),
      result("u1", "unverified", []),
      result("f1", "failed", []),
      result("v2", "verified", []),
      result("f2", "failed", []),
    ];
    expect(orderSocietyReviewEntries(entries).map((entry) => entry.id)).toEqual([
      "f1",
      "f2",
      "u1",
      "v1",
      "v2",
    ]);
    expect(verifiedSocietyReviewIds({ entries })).toEqual(["v1", "v2"]);
  });
});

describe("a decision about a member's result", () => {
  const before = { "a.txt": "a", "b.txt": "b", "c.txt": "c" };
  const after = { "a.txt": "A", "b.txt": "B", "c.txt": "C" };

  it("applies an accepted result and never a rejected one", async () => {
    const run = await reviewed(before, after, [
      result("a", "verified", ["a.txt"]),
      result("b", "unverified", ["b.txt"]),
      result("c", "failed", ["c.txt"]),
    ]);
    const first = await run.decide({ accept: ["a"], reject: ["b"] });
    expect(first.applied).toEqual(["a.txt"]);
    expect([run.read("a.txt"), run.read("b.txt"), run.read("c.txt")]).toEqual(["A", "b", "c"]);

    const last = await run.decide({ accept: ["c"] });
    expect(last).toMatchObject({ applied: ["c.txt"], kept: true });
    expect([run.read("a.txt"), run.read("b.txt"), run.read("c.txt")]).toEqual(["A", "b", "C"]);
    await expect(run.decide({ accept: ["b"] })).rejects.toMatchObject({ code: "already_decided" });
    expect(run.read("b.txt")).toBe("b");
    expect(await listSocietyReviews(run)).toEqual([]);
  });

  it("accepts verified results together and nothing else", async () => {
    const run = await reviewed(before, after, [
      result("a", "verified", ["a.txt"]),
      result("b", "unverified", ["b.txt"]),
      result("c", "failed", ["c.txt"]),
    ]);
    const outcome = await run.decide({ acceptVerified: true });
    expect(outcome.applied).toEqual(["a.txt"]);
    expect(outcome.review.entries.map((entry) => [entry.id, entry.decision])).toEqual([
      ["c", "pending"],
      ["b", "pending"],
      ["a", "accepted"],
    ]);
    expect([run.read("b.txt"), run.read("c.txt")]).toEqual(["b", "c"]);
  });

  it("lets a file that two members changed wait for both, and withholds it when one is rejected", async () => {
    const entries = [
      result("a", "verified", ["a.txt", "b.txt"]),
      result("b", "verified", ["b.txt", "c.txt"]),
    ];
    const run = await reviewed(before, after, entries);
    expect(await run.decide({ accept: ["a"] })).toMatchObject({
      applied: ["a.txt"],
      waiting: ["b.txt"],
    });
    expect(await run.decide({ reject: ["b"] })).toMatchObject({ applied: [], withheld: ["b.txt"] });
    expect([run.read("a.txt"), run.read("b.txt"), run.read("c.txt")]).toEqual(["A", "b", "c"]);

    const both = await reviewed(before, after, entries);
    await both.decide({ accept: ["a"] });
    expect((await both.decide({ accept: ["b"] })).applied).toEqual(["b.txt", "c.txt"]);
  });

  it("applies new and deleted files, with the folder a new file needs", async () => {
    const run = await reviewed(
      { "old/x.txt": "x", "old/y.txt": "y" },
      { "new/deep/z.txt": "z", "old/y.txt": "y2" },
      [
        result("maker", "verified", ["new", "new/deep"]),
        result("writer", "verified", ["new/deep/z.txt", "old/x.txt"]),
        result("other", "unverified", ["old/y.txt"]),
      ],
    );
    const outcome = await run.decide({ accept: ["writer"] });
    expect(outcome.applied).toEqual(["new", "new/deep", "new/deep/z.txt", "old/x.txt"]);
    expect([run.read("new/deep/z.txt"), run.read("old/x.txt"), run.read("old/y.txt")]).toEqual([
      "z",
      undefined,
      "y",
    ]);
  });

  it("keeps a file that changed in the workspace since the run, and says so", async () => {
    const run = await reviewed(before, after, [result("a", "verified", ["a.txt", "b.txt"])]);
    writeFileSync(join(run.workspaceRoot, "a.txt"), "mine");
    const outcome = await run.decide({ accept: ["a"] });
    expect(outcome.applied).toEqual(["b.txt"]);
    expect(outcome.notApplied).toEqual([
      { path: "a.txt", reason: "it changed in your workspace since the run started" },
    ]);
    expect(run.read("a.txt")).toBe("mine");
    expect(existsSync(run.runDirectory)).toBe(true);
  });

  it("removes the run's folder once everything is applied, and keeps it when it holds more", async () => {
    const entries = [result("a", "verified", ["a.txt", "b.txt", "c.txt"])];
    const run = await reviewed(before, after, entries);
    expect((await run.decide({ acceptVerified: true })).kept).toBe(false);
    expect(existsSync(run.runDirectory)).toBe(false);
    const conflicted = await reviewed(before, after, entries, true);
    expect((await conflicted.decide({ acceptVerified: true })).kept).toBe(true);
    expect(existsSync(conflicted.runDirectory)).toBe(true);
  });

  it("gives a change that no member's copy accounts for its own unverified result", async () => {
    const run = await reviewed(before, after, [result("a", "verified", ["a.txt"])]);
    const shared = run.review?.entries.find((entry) => entry.id === SOCIETY_REVIEW_SHARED_ENTRY);
    expect(shared).toMatchObject({
      verdict: "unverified",
      changes: [{ path: "b.txt" }, { path: "c.txt" }],
    });
    await run.decide({ acceptVerified: true });
    expect([run.read("a.txt"), run.read("b.txt")]).toEqual(["A", "b"]);
  });

  it("takes two decisions at the same moment one after the other", async () => {
    const run = await reviewed(before, after, [
      result("a", "verified", ["a.txt"]),
      result("b", "verified", ["b.txt"]),
      result("c", "verified", ["c.txt"]),
    ]);
    await Promise.all([
      run.decide({ accept: ["a"] }),
      run.decide({ accept: ["b"] }),
      run.decide({ reject: ["c"] }),
    ]);
    const review = await readSocietyReview(run, RUN);
    expect(review.applied).toEqual(["a.txt", "b.txt"]);
    expect(review.entries.map((entry) => entry.decision)).toEqual([
      "accepted",
      "accepted",
      "rejected",
    ]);
  });
});

describe("a decision that is refused applies nothing", () => {
  it("for an unknown result, one both accepted and rejected, and an unknown run", async () => {
    const run = await reviewed({ "a.txt": "a" }, { "a.txt": "A" }, [
      result("a", "verified", ["a.txt"]),
    ]);
    await expect(run.decide({ accept: ["a", "nobody"] })).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(run.decide({ accept: ["a"], reject: ["a"] })).rejects.toMatchObject({
      code: "invalid_request",
    });
    for (const id of ["society-2", "../society-1", ""])
      await expect(decideSocietyReview(run, id, { acceptVerified: true })).rejects.toMatchObject({
        code: "not_found",
      });
    expect(run.read("a.txt")).toBe("a");
  });

  it("when the staged copy changed after the run", async () => {
    const run = await reviewed({ "a.txt": "a" }, { "a.txt": "A" }, [
      result("a", "verified", ["a.txt"]),
    ]);
    writeFileSync(join(run.runDirectory, "root/a.txt"), "swapped");
    await expect(run.decide({ accept: ["a"] })).rejects.toMatchObject({
      code: "staged_copy_changed",
    });
    expect(run.read("a.txt")).toBe("a");
    expect((await readSocietyReview(run, RUN)).entries[0]?.decision).toBe("pending");
  });

  it("when the record names a path outside the workspace", async () => {
    const run = await reviewed({ "a.txt": "a" }, { "a.txt": "A" }, [
      result("a", "verified", ["a.txt"]),
    ]);
    const file = join(run.runDirectory, "review.json");
    writeFileSync(file, readFileSync(file, "utf8").replaceAll('"a.txt"', '"../a.txt"'));
    await expect(run.decide({ accept: ["a"] })).rejects.toMatchObject({ code: "not_found" });
    expect(await listSocietyReviews(run)).toEqual([]);
  });
});
