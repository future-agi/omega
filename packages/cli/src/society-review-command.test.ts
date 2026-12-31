// `omega society review` after a real member-copies run: the members write files in their own copies, nobody approves
// the change card, and the review then decides member by member. Only the plan and the members are scripted.
import {
  existsSync,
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
  createMockDecompositionProvider,
  EchoModelProvider,
  type SocietyReview,
} from "@omega/core";
import { createMockEmergenceProvider } from "@omega/core/testing";
import { runSociety } from "./society/run-society.js";
import { societyCommand } from "./society-command.js";
import {
  runSocietyReviewSubcommand,
  type SocietyReviewScreenInput,
} from "./society-review-command.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Three members at once: `good` and `loose` each write a file, `broken` writes one and fails. */
async function deniedRun(copiesDirectory?: string) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "society-review-cli-")));
  folders.push(workspace);
  writeFileSync(join(workspace, "good.txt"), "before\n");
  const parts = ["good", "loose", "broken"];
  const result = await runSociety(
    { text: "write the notes" },
    {
      provider: new EchoModelProvider(),
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: createMockDecompositionProvider(
        parts.map((id) => ({
          id,
          objective: `do ${id}`,
          role: "researcher",
          dependsOn: [],
          successCriterion: "done",
        })),
      ),
      depth: 0,
      roles: ["researcher", "implementer"],
      maxWallClockMs: 60_000,
      maxConcurrentSubtasks: 3,
      workerExecutor: async ({ subtaskId, context }) => {
        writeFileSync(join(context.workDirectory!, `${subtaskId}.txt`), `${subtaskId}\n`);
        if (subtaskId === "broken") throw new Error("the tests fail");
        return "done";
      },
      memberCopies: true,
      workspaceRoot: workspace,
      memberCopiesRunId: "run-1",
      ...(copiesDirectory === undefined ? {} : { memberCopiesDirectory: copiesDirectory }),
      confirmMemberCopies: async () => false,
    },
    () => {},
  );
  const out: string[] = [];
  const err: string[] = [];
  const command = (...args: string[]) => {
    out.length = 0;
    err.length = 0;
    return societyCommand(["review", ...args], {
      stdout: { write: (text: string) => out.push(text) > 0 },
      stderr: { write: (text: string) => err.push(text) > 0 },
      workspaceRoot: workspace,
      isTty: false,
    });
  };
  const read = (name: string): string | undefined =>
    existsSync(join(workspace, name)) ? readFileSync(join(workspace, name), "utf8") : undefined;
  return { workspace, status: result.memberCopies!.status, command, read, out, err };
}

describe("omega society review", { timeout: 60_000 }, () => {
  it("lists what the denied run left, failed results first, and the run says how to open it", async () => {
    const run = await deniedRun();
    expect(run.status).toContain("the change card was not approved");
    expect(run.status).toMatch(/omega society review run-1$/u);
    expect(await run.command("--json")).toBe(0);
    const { review } = JSON.parse(run.out.join("")) as { review: SocietyReview };
    expect(review.entries[0]).toMatchObject({ verdict: "failed" });
    expect(review.entries[0]!.id).toMatch(/\/broken$/u);
    expect(
      review.entries
        .slice(1)
        .map((entry) => [entry.id.split("/").at(-1), entry.verdict, entry.changes]),
    ).toEqual([
      ["good", "unverified", [{ path: "good.txt", change: "changed" }]],
      ["loose", "unverified", [{ path: "loose.txt", change: "added" }]],
    ]);
    expect(await run.command()).toBe(0);
    expect(run.out.join("")).toContain("~ good.txt");
  });

  it("applies the accepted member's file and never the rejected one's", async () => {
    const run = await deniedRun();
    await run.command("--json");
    const { review } = JSON.parse(run.out.join("")) as { review: SocietyReview };
    const id = (part: string): string =>
      review.entries.find((entry) => entry.id.endsWith(`/${part}`))!.id;
    expect(await run.command("--accept", id("good"), "--reject", id("loose"))).toBe(0);
    expect([run.read("good.txt"), run.read("loose.txt"), run.read("broken.txt")]).toEqual([
      "good\n",
      undefined,
      undefined,
    ]);
    expect(run.out.join("")).toContain("Applied 1 file");
    expect(await run.command("run-1", "--accept", id("loose"))).toBe(2);
    expect(run.err.join("")).toContain("already rejected");
    expect(run.read("loose.txt")).toBeUndefined();
  });

  it("takes no unverified or failed result with --accept-verified", async () => {
    const run = await deniedRun();
    expect(await run.command("--accept-verified")).toBe(0);
    expect(run.out.join("")).toContain("Applied 0 files");
    expect([run.read("good.txt"), run.read("loose.txt")]).toEqual(["before\n", undefined]);
  });

  it("finds a run whose copies are in another folder, which the run's status line names", async () => {
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "society-review-copies-")));
    folders.push(elsewhere);
    const run = await deniedRun(elsewhere);
    expect(run.status).toContain(`omega society review run-1 --copies-dir ${elsewhere}`);
    expect(await run.command()).toBe(0);
    expect(run.out.join("")).toContain("No society run waits");
    expect(await run.command("run-1", "--copies-dir", elsewhere)).toBe(0);
    expect(run.out.join("")).toContain("Review of society run run-1");
  });

  it("opens the queue at a terminal, and its decision reaches the files", async () => {
    const run = await deniedRun();
    const code = await runSocietyReviewSubcommand([], {
      stdout: { write: () => true },
      stderr: { write: () => true },
      workspaceRoot: run.workspace,
      isTty: true,
      open: async ({ review, decide }: SocietyReviewScreenInput) => {
        const good = review.entries.find((entry) => entry.id.endsWith("/good"))!;
        expect((await decide([good.id], [])).applied).toEqual(["good.txt"]);
      },
    });
    expect(code).toBe(0);
    expect(run.read("good.txt")).toBe("good\n");
  });

  it("refuses an unknown run and an unknown flag", async () => {
    const run = await deniedRun();
    expect(await run.command("run-2", "--accept-verified")).toBe(2);
    expect(await run.command("--accept-all")).toBe(2);
    expect(run.err.join("")).toContain("unknown option --accept-all");
  });
});
