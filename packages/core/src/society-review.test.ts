// The review of a finished society's changes on real temporary folders: what each decision applies to the workspace.
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
import { createSocietyReviewRecorder } from "./society-review-recorder.js";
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
  const start = (await snapshotSocietyWorkDirectory(workspaceRoot, options)).entries;
  const left = (await snapshotSocietyWorkDirectory(join(runDirectory, "root"), options)).entries;
  // Members that worked side by side: each made the version the run left of its own paths.
  const steps = entries.flatMap((entry) =>
    entry.changes.map(({ path }) => ({
      by: [entry.id],
      path,
      before: start.get(path) ?? null,
      after: left.get(path) ?? null,
    })),
  );
  const review = writeSocietyReview({
    runDirectory,
    runId: RUN,
    entries,
    recorded: { steps, unfinished: [] },
    before: start,
    after: left,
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
    const own = readFileSync(file, "utf8");
    for (const path of ["../a.txt", "/a.txt", "x/../../a.txt", "x//a.txt", "./a.txt", ""]) {
      writeFileSync(file, own.replaceAll('"a.txt"', JSON.stringify(path)));
      await expect(run.decide({ accept: ["a"] }), path).rejects.toMatchObject({
        code: "not_found",
      });
      expect(await listSocietyReviews(run)).toEqual([]);
    }
  });
});

describe("a path that some systems take for one that git or Omega trusts", () => {
  it("is shown as refused and never applied, and the others are", async () => {
    const run = await reviewed({}, { "a.txt": "A", "b.txt": "B" }, [
      result("a", "verified", ["a.txt"]),
      result("b", "verified", ["b.txt"]),
    ]);
    const file = join(run.runDirectory, "review.json");
    const own = readFileSync(file, "utf8");
    const closed = [
      ".git/hooks/pre-commit",
      "sub/.git/config",
      ".GIT/hooks/pre-commit",
      ".git./hooks/pre-commit",
      ".git . /hooks/pre-commit",
      "GIT~1/hooks/pre-commit",
      "git~2/hooks/pre-commit",
      "sub/Git~12/config",
      "GI7EBA~1/config",
      ".g\u200cit/hooks/pre-commit",
      ".git::$INDEX_ALLOCATION/hooks",
      ".omega/society-copies/x",
      ".Omega /x",
      "omega~1/config",
      "sub/OMEGA~34/config",
      "OM1A2B~1/config",
      "docs/a\\b.md",
    ];
    for (const path of closed) {
      writeFileSync(file, own.replaceAll('"a.txt"', JSON.stringify(path)));
      const [review] = await listSocietyReviews(run);
      expect(review!.entries[0]!.changes, path).toEqual([
        { path, change: "added", refused: expect.any(String) as string },
      ]);
      expect(await run.decide({ accept: ["a"] }), path).toMatchObject({
        applied: [],
        notApplied: [{ path }],
        kept: true,
      });
      expect(readdirSync(run.workspaceRoot), path).toEqual([".omega"]);
    }
    expect((await run.decide({ accept: ["b"] })).applied).toEqual(["b.txt"]);
    expect(run.read("b.txt")).toBe("B");
    for (const path of [".github/workflows/ci.yml", ".gitignore", "omega/x", "git~x", "gitea~1"]) {
      writeFileSync(file, own.replaceAll('"a.txt"', JSON.stringify(path)));
      const [review] = await listSocietyReviews(run);
      expect(review!.entries[0]!.changes, path).toEqual([{ path, change: "added" }]);
    }
  });
});

type Edit = Readonly<Record<string, string | null>>;
interface Turn {
  readonly id: string;
  /** What the member writes; null deletes. */
  readonly edit: Edit;
  /** Works in its own copy, beside the other members of the turn. */
  readonly copy?: true;
  /** What it did in its copy is saved beside the staged folder, and not brought into it. */
  readonly conflict?: true;
  readonly fails?: true;
}

/**
 * A run as the society runtime makes one: each turn is one member alone in the staged folder, or several at once in
 * copies whose changes are then brought into it. The recorder is the real one.
 */
async function played(
  before: Files,
  turns: readonly (Turn | readonly Turn[])[],
  after: Edit = {},
  /** Members whose record is lost, and whether every kept version is. */
  lose: { readonly members?: readonly string[]; readonly versions?: true } = {},
) {
  const workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), "society-review-")));
  folders.push(workspaceRoot);
  write(workspaceRoot, before);
  const runDirectory = join(workspaceRoot, ".omega/society-copies", RUN);
  const staged = join(runDirectory, "root");
  mkdirSync(staged, { recursive: true });
  write(staged, before);
  const options = resolveSocietyMemberWorkDirectoryOptions({
    parentDirectory: runDirectory,
    ignoreNames: [".omega", ".git"],
  });
  const recorder = createSocietyReviewRecorder({ runDirectory, options });
  const change = (root: string, edit: Edit): void => {
    for (const [path, text] of Object.entries(edit))
      if (text === null) rmSync(join(root, path), { recursive: true });
      else write(root, { [path]: text });
  };
  const start = (await snapshotSocietyWorkDirectory(staged, options)).entries;
  const all = turns.flat();
  for (const turn of turns) {
    const beside = [turn].flat();
    await Promise.all(
      beside.map(async ({ id, edit, copy, fails }) => {
        const directory = copy === true ? join(runDirectory, "members", id) : staged;
        if (copy === true) cpSync(staged, directory, { recursive: true });
        await recorder
          .member({ id, directory, copy: copy === true }, async () => {
            change(directory, edit);
            if (fails === true) throw new Error("the tests fail");
          })
          .catch(() => undefined);
      }),
    );
    for (const { edit, copy, conflict } of beside)
      if (copy === true && conflict !== true) change(staged, edit);
  }
  change(staged, after);
  const failed = new Set(all.filter((turn) => turn.fails).map((turn) => turn.id));
  const recorded = await recorder.finish();
  const lost = new Set(lose.members);
  if (lose.versions === true) rmSync(join(runDirectory, "versions"), { recursive: true });
  const review = writeSocietyReview({
    runDirectory,
    runId: RUN,
    entries: [...new Map(all.map((turn) => [turn.id, turn])).values()].map(
      ({ id, copy, conflict, edit }) =>
        result(
          id,
          failed.has(id) ? "failed" : "unverified",
          copy === true && conflict !== true ? Object.keys(edit) : [],
        ),
    ),
    recorded: {
      steps: recorded.steps.filter((step) => !step.by.some((id) => lost.has(id))),
      unfinished: [...recorded.unfinished, ...lost],
    },
    before: start,
    after: (await snapshotSocietyWorkDirectory(staged, options)).entries,
    options,
  });
  return {
    workspaceRoot,
    runDirectory,
    review,
    read: (path: string): string | undefined =>
      existsSync(join(workspaceRoot, path))
        ? readFileSync(join(workspaceRoot, path), "utf8")
        : undefined,
    changesOf: (id: string) => review?.entries.find((entry) => entry.id === id)?.changes,
    decide: (decisions: Parameters<typeof decideSocietyReview>[2]) =>
      decideSocietyReview({ workspaceRoot }, RUN, decisions),
  };
}

describe("a member that works alone after two that worked side by side", () => {
  const before = { "auth.ts": "original", "b.ts": "original" };
  const plan = (fails?: true): (Turn | readonly Turn[])[] => [
    [
      { id: "a", copy: true, edit: { "auth.ts": "A's version" } },
      { id: "b", copy: true, edit: { "b.ts": "B's version" } },
    ],
    {
      id: "c",
      edit: { "auth.ts": "C's version", "c.ts": "new" },
      ...(fails === undefined ? {} : { fails }),
    },
  ];

  it.each([[undefined], [true as const]])(
    "leaves the first member's version when it is rejected (failed: %s)",
    async (fails) => {
      const run = await played(before, plan(fails));
      expect(run.changesOf("c")).toEqual([
        { path: "auth.ts", change: "changed" },
        { path: "c.ts", change: "added" },
      ]);
      const outcome = await run.decide({ reject: ["c"], accept: ["a"] });
      expect(outcome).toMatchObject({ applied: ["auth.ts"], withheld: [], notApplied: [] });
      expect([run.read("auth.ts"), run.read("b.ts"), run.read("c.ts")]).toEqual([
        "A's version",
        "original",
        undefined,
      ]);
      await run.decide({ accept: ["b"] });
      expect([run.read("auth.ts"), run.read("b.ts"), run.read("c.ts")]).toEqual([
        "A's version",
        "B's version",
        undefined,
      ]);
    },
  );

  it("gives its own version when both are accepted, and waits until it is decided", async () => {
    const run = await played(before, plan());
    expect(await run.decide({ accept: ["a"] })).toMatchObject({
      applied: [],
      waiting: ["auth.ts"],
    });
    expect(run.read("auth.ts")).toBe("original");
    expect((await run.decide({ accept: ["c"] })).applied).toEqual(["auth.ts", "c.ts"]);
    expect(run.read("auth.ts")).toBe("C's version");
  });

  it("holds back its version when the member it built on is rejected", async () => {
    const run = await played(before, plan());
    const outcome = await run.decide({ reject: ["a"], accept: ["c"] });
    expect(outcome).toMatchObject({ applied: ["c.ts"], withheld: ["auth.ts"] });
    expect(run.read("auth.ts")).toBe("original");
  });

  it("brings back a file that it deleted, with the folder, when it is rejected", async () => {
    const run = await played({ "x.txt": "x" }, [
      { id: "a", edit: { "new/deep/a.txt": "A" } },
      { id: "c", edit: { new: null, "x.txt": null } },
    ]);
    expect((await run.decide({ accept: ["a"], reject: ["c"] })).applied).toEqual([
      "new",
      "new/deep",
      "new/deep/a.txt",
    ]);
    expect([run.read("new/deep/a.txt"), run.read("x.txt")]).toEqual(["A", "x"]);
  });

  it("never brings back bytes of a rejected member between two accepted ones", async () => {
    const run = await played(before, [
      { id: "a", edit: { "auth.ts": "1" } },
      { id: "b", edit: { "auth.ts": "12" } },
      { id: "c", edit: { "auth.ts": "123" } },
    ]);
    const outcome = await run.decide({ accept: ["a", "c"], reject: ["b"] });
    expect(outcome).toMatchObject({ applied: ["auth.ts"], withheld: ["auth.ts"] });
    expect(run.read("auth.ts")).toBe("1");
  });
});

describe("changes that the members' versions do not explain", () => {
  it("gives the joining step's change over a member's file to nobody but the team", async () => {
    const run = await played({ "a.txt": "0" }, [{ id: "a", edit: { "a.txt": "A" } }], {
      "a.txt": "joined",
    });
    expect(run.changesOf(SOCIETY_REVIEW_SHARED_ENTRY)).toEqual([
      { path: "a.txt", change: "changed" },
    ]);
    await run.decide({ accept: ["a"], reject: [SOCIETY_REVIEW_SHARED_ENTRY] });
    expect(run.read("a.txt")).toBe("A");
  });

  it("asks for both members when they wrote into one folder at the same time", async () => {
    const run = await played({ "a.txt": "0" }, [
      [
        { id: "a", edit: { "a.txt": "A" } },
        { id: "c", edit: { "c.txt": "C" } },
      ],
    ]);
    await run.decide({ accept: ["a"], reject: ["c"] });
    expect([run.read("a.txt"), run.read("c.txt")]).toEqual(["0", undefined]);
  });

  it("holds back what a member that still works when the run ends may have written", async () => {
    const workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), "society-review-")));
    folders.push(workspaceRoot);
    write(workspaceRoot, { "a.txt": "0" });
    const runDirectory = join(workspaceRoot, ".omega/society-copies", RUN);
    const staged = join(runDirectory, "root");
    write(staged, { "a.txt": "0" });
    const options = resolveSocietyMemberWorkDirectoryOptions({
      parentDirectory: runDirectory,
      ignoreNames: [".omega"],
    });
    const recorder = createSocietyReviewRecorder({ runDirectory, options });
    const start = (await snapshotSocietyWorkDirectory(staged, options)).entries;
    await recorder.member({ id: "a", directory: staged, copy: false }, async () =>
      write(staged, { "a.txt": "A" }),
    );
    let began = (): void => undefined;
    let stop = (): void => undefined;
    const working = new Promise<void>((resolve) => {
      began = resolve;
    });
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
    });
    const late = recorder.member({ id: "c", directory: staged, copy: false }, () => {
      began();
      return stopped;
    });
    await working;
    write(staged, { "a.txt": "C's half" });
    const recorded = await recorder.finish();
    expect(recorded.unfinished).toEqual(["c"]);
    writeSocietyReview({
      runDirectory,
      runId: RUN,
      entries: [result("a", "unverified", []), result("c", "failed", [])],
      recorded,
      before: start,
      after: (await snapshotSocietyWorkDirectory(staged, options)).entries,
      options,
    });
    stop();
    await late;
    await decideSocietyReview({ workspaceRoot }, RUN, { accept: ["a"], reject: ["c"] });
    expect(readFileSync(join(workspaceRoot, "a.txt"), "utf8")).toBe("A");
  });
});

describe("content that is at another path later", () => {
  it("still belongs to its maker when the maker's record is missing", async () => {
    const run = await played(
      { "auth.ts": "original" },
      [
        { id: "c", edit: { "auth.ts": "C" } },
        { id: "d", edit: { "auth.ts": null, "src/auth.ts": "C", "d.ts": "D" } },
      ],
      {},
      { members: ["c"] },
    );
    const outcome = await run.decide({ reject: ["c"], accept: ["d"] });
    expect(outcome.withheld).toContain("src/auth.ts");
    expect([run.read("auth.ts"), run.read("src/auth.ts"), run.read("d.ts")]).toEqual([
      "original",
      undefined,
      "D",
    ]);
  });

  it("belongs to the later member alone when the run started with it, or when it is empty", async () => {
    const run = await played({ "old.ts": "mine" }, [
      { id: "c", edit: { "copy.ts": "mine", "empty.ts": "" } },
      { id: "d", edit: { "old.ts": null, "new.ts": "mine", "none.ts": "" } },
    ]);
    const outcome = await run.decide({ reject: ["c"], accept: ["d"] });
    expect(outcome).toMatchObject({ applied: ["new.ts", "none.ts", "old.ts"], withheld: [] });
    expect(run.read("new.ts")).toBe("mine");
  });

  it("belongs to who made it first, so rejecting a copy does not lose the accepted file", async () => {
    const run = await played({ "p.ts": "original" }, [
      { id: "a", edit: { "p.ts": "A" } },
      { id: "c", edit: { "copy.ts": "A" } },
      { id: "d", edit: { "p.ts": null, "q.ts": "A" } },
    ]);
    await run.decide({ reject: ["c"], accept: ["a", "d"] });
    expect([run.read("p.ts"), run.read("q.ts"), run.read("copy.ts")]).toEqual([
      undefined,
      "A",
      undefined,
    ]);
  });

  it("belongs to everybody who made the same change side by side", async () => {
    const run = await played({}, [
      [
        { id: "a", copy: true, edit: { "x.ts": "same" } },
        { id: "b", copy: true, edit: { "x.ts": "same" } },
      ],
      { id: "d", edit: { "x.ts": null, "y.ts": "same" } },
    ]);
    await run.decide({ reject: ["b"], accept: ["a", "d"] });
    expect([run.read("x.ts"), run.read("y.ts")]).toEqual([undefined, undefined]);
  });
});

describe("content of a version that never reached the staged copy", () => {
  /** A and C change `auth.ts` differently at once, so neither version is merged. Then D takes C's. */
  const settled = (edit: Record<string, string | null>) =>
    played({ "auth.ts": "original" }, [
      [
        { id: "a", copy: true, conflict: true, edit: { "auth.ts": "A" } },
        { id: "c", copy: true, conflict: true, edit: { "auth.ts": "C" } },
      ],
      { id: "d", edit },
    ]);

  it("still belongs to its maker when a later member settles the conflict with it", async () => {
    const run = await settled({ "auth.ts": "C", "d.ts": "D" });
    const outcome = await run.decide({ reject: ["c"], accept: ["a", "d"] });
    expect(outcome.withheld).toContain("auth.ts");
    expect([run.read("auth.ts"), run.read("d.ts")]).toEqual(["original", "D"]);
  });

  it("still belongs to its maker at a new path", async () => {
    const run = await settled({ "src/auth.ts": "C" });
    const outcome = await run.decide({ reject: ["c"], accept: ["a", "d"] });
    expect(outcome.withheld).toContain("src/auth.ts");
    expect(run.read("src/auth.ts")).toBeUndefined();
  });

  it("still belongs to its maker when the record of the member that moved it is missing", async () => {
    const run = await played(
      { "auth.ts": "original" },
      [
        { id: "c", edit: { "auth.ts": "C" } },
        { id: "d", edit: { "auth.ts": null, "src/auth.ts": "C" } },
      ],
      {},
      { members: ["d"] },
    );
    const outcome = await run.decide({
      reject: ["c"],
      accept: ["d", SOCIETY_REVIEW_SHARED_ENTRY],
    });
    expect(outcome.withheld).toContain("src/auth.ts");
    expect(run.read("src/auth.ts")).toBeUndefined();
  });

  it("belongs to everybody who made it side by side", async () => {
    const sides = ["a", "b", "c"].map(
      (id): Turn => ({
        id,
        copy: true,
        conflict: true,
        edit: { "x.ts": id === "b" ? "B" : "same" },
      }),
    );
    const run = await played({}, [sides, { id: "d", edit: { "y.ts": "same" } }]);
    for (const id of ["a", "c"])
      expect(run.changesOf(id)?.map((change) => change.path)).toEqual(["y.ts"]);
  });

  it("does not hold back the other side of the conflict", async () => {
    const run = await settled({ "auth.ts": "A" });
    await run.decide({ reject: ["c"], accept: ["a", "d"] });
    expect(run.read("auth.ts")).toBe("A");
  });
});

describe("a member whose record is not whole", () => {
  const before = { "auth.ts": "original", "d.ts": "original" };
  const turns: Turn[] = [
    { id: "a", edit: { "auth.ts": "A" } },
    { id: "c", edit: { "auth.ts": "C", "c.ts": "C" } },
    { id: "d", edit: { "auth.ts": "C +D", "d.ts": "D" } },
  ];

  it("is named on a file that a later member built on, so rejecting it holds its bytes back", async () => {
    const run = await played(before, turns, {}, { members: ["c"] });
    expect(run.changesOf("c")?.map((change) => change.path)).toEqual(["auth.ts", "c.ts"]);
    const outcome = await run.decide({ reject: ["c"], accept: ["a", "d"] });
    expect(outcome.applied).toEqual(["auth.ts", "d.ts"]);
    expect(outcome.withheld).toContain("auth.ts");
    expect([run.read("auth.ts"), run.read("c.ts"), run.read("d.ts")]).toEqual([
      "A",
      undefined,
      "D",
    ]);
  });

  it("is named too when it was the first to write the file", async () => {
    const run = await played(before, turns.slice(1), {}, { members: ["c"] });
    const outcome = await run.decide({ reject: ["c"], accept: ["d"] });
    expect(outcome.applied).toEqual(["d.ts"]);
    expect(outcome.withheld).toContain("auth.ts");
    expect(run.read("auth.ts")).toBe("original");
  });

  it("gives a file that changed between two turns to the team as well, when nobody's record is missing", async () => {
    const run = await played(before, turns, {}, { members: ["c"] });
    const file = join(run.runDirectory, "review.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      paths: expect.arrayContaining([
        expect.objectContaining({
          path: "auth.ts",
          versions: [
            expect.objectContaining({ by: ["a"] }),
            expect.objectContaining({ by: ["d", "c", SOCIETY_REVIEW_SHARED_ENTRY] }),
          ],
        }),
      ]) as unknown,
    });
    await run.decide({ accept: ["a", "c", "d"] });
    expect(run.read("auth.ts")).toBe("original");
    await run.decide({ accept: [SOCIETY_REVIEW_SHARED_ENTRY] });
    expect(run.read("auth.ts")).toBe("C +D");
  });

  it("holds back only the version whose bytes are gone", async () => {
    const run = await played(before, turns, {}, { versions: true });
    const outcome = await run.decide({ reject: ["c"], accept: ["a", "d"] });
    expect(outcome).toMatchObject({ applied: ["d.ts"], notApplied: [{ path: "auth.ts" }] });
    expect([run.read("auth.ts"), run.read("d.ts")]).toEqual(["original", "D"]);
  });

  it("does not come from files that change, come and go while they are recorded", async () => {
    const runDirectory = realpathSync(mkdtempSync(join(tmpdir(), "society-review-")));
    folders.push(runDirectory);
    const staged = join(runDirectory, "root");
    write(staged, { "auth.ts": "original" });
    const options = resolveSocietyMemberWorkDirectoryOptions({ parentDirectory: runDirectory });
    const recorder = createSocietyReviewRecorder({ runDirectory, options });
    let line = 0;
    const churn = (): void => {
      line += 1;
      write(staged, { "app/a.log": `line ${line}`, [`app/tmp-${line}`]: "" });
      rmSync(join(staged, `app/tmp-${line - 1}`), { force: true });
    };
    let timer: NodeJS.Timeout | undefined;
    await recorder.member({ id: "c", directory: staged, copy: false }, async () => {
      write(staged, { "auth.ts": "C" });
      write(
        staged,
        Object.fromEntries(
          Array.from({ length: 300 }, (_, index) => [`app/f${index}`, `${index}`]),
        ),
      );
      churn();
      timer = setInterval(churn, 1);
    });
    clearInterval(timer);
    expect(line).toBeGreaterThan(2);
    const { steps, unfinished } = await recorder.finish();
    expect(unfinished).toEqual([]);
    const paths = steps.map((step) => step.path);
    expect(paths).toEqual(expect.arrayContaining(["auth.ts", "app/a.log", "app/f299"]));
    // Each version is kept under the hash of its own bytes.
    for (const { path, after } of steps)
      if (after?.kind === "file")
        expect(
          createHash("sha256")
            .update(readFileSync(join(runDirectory, "versions", after.sha256)))
            .digest("hex"),
          path,
        ).toBe(after.sha256);
  });
});

describe("a decision that breaks off", () => {
  it("stands once it is stored, and the same one again applies what is missing", async () => {
    const run = await played({ "a.txt": "0", "b.txt": "0" }, [
      { id: "a", edit: { "a.txt": "A" } },
      { id: "b", edit: { "b.txt": "B" } },
    ]);
    // Stored and not applied: what a process leaves that ended between the two.
    const file = join(run.runDirectory, "review.json");
    const record = JSON.parse(readFileSync(file, "utf8")) as {
      entries: { id: string; decision: string }[];
    };
    record.entries.find((entry) => entry.id === "a")!.decision = "accepted";
    writeFileSync(file, JSON.stringify(record));
    await expect(run.decide({ reject: ["a"] })).rejects.toMatchObject({ code: "already_decided" });
    expect((await run.decide({ accept: ["a"] })).applied).toEqual(["a.txt"]);
    expect(run.read("a.txt")).toBe("A");
  });
});
