import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCorePersonalTools } from "./personal-tools.js";
import { LocalSandbox } from "./sandbox.js";
import type { ToolExecutionContext } from "./types.js";

const tools = createCorePersonalTools();
const move = tools.find((tool) => tool.name === "file_move")!;
const write = tools.find((tool) => tool.name === "file_write")!;
const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "omega-move-locks-"));
  roots.push(root);
  const sandbox = new LocalSandbox(root);
  await sandbox.writeFile("a.txt", "alpha");
  const context: ToolExecutionContext = {
    runId: "move-locks-run",
    traceId: "move-locks-trace",
    sessionId: "move-locks-session",
    agent: {
      id: "move-locks-agent",
      name: "Move locks test",
      instructions: "Test file mutations.",
      model: "test",
      sandbox: { mode: "local" }
    },
    sandbox,
    remember: async (record) => ({
      ...record,
      id: "move-locks-memory",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }),
    learn: async () => undefined
  };
  return { root, sandbox, context };
}

// Bound deadlocks at the public tool body, not at a registry timeout that leaves locks stuck.
async function withinDeadline<T>(work: Promise<T> | T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("File mutation did not settle")), 2_000);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const sameFileCases = [false, true].flatMap((copy) =>
  [false, true].flatMap((overwrite) =>
    ["a.txt", "./a.txt"].map((from) => ({ copy, overwrite, from }))
  )
);

describe("file_move mutation locks (W5-B07-1)", () => {
  it.each(sameFileCases)(
    "refuses $from onto a.txt with copy=$copy overwrite=$overwrite and permits the next write",
    async ({ from, copy, overwrite }) => {
      const { sandbox, context } = await fixture();
      const moveSpy = vi.spyOn(sandbox, "moveFile");
      const copySpy = vi.spyOn(sandbox, "copyFile");
      const result = await withinDeadline(move.execute({ from, to: "a.txt", copy, overwrite }, context));
      expect(result).toMatchObject({
        ok: false,
        error: "Source and destination are the same file. Choose a different destination.",
        evidence: { from, to: "a.txt" }
      });
      expect(moveSpy).not.toHaveBeenCalled();
      expect(copySpy).not.toHaveBeenCalled();
      expect(await sandbox.readFile("a.txt")).toBe("alpha");
      await withinDeadline(write.execute({ path: "a.txt", content: "after refusal" }, context));
      expect(await sandbox.readFile("a.txt")).toBe("after refusal");
    }
  );

  it.each([false, true])("settles concurrent reverse operations with copy=%s", async (copy) => {
    const { root, sandbox, context } = await fixture();
    await sandbox.writeFile("b.txt", "beta");
    // Stable, immediately resolved identities force the old implementation to take both
    // opposite outer locks before either nested lock can run. No filesystem timing race.
    vi.spyOn(sandbox, "realPath").mockImplementation(async (file) => path.resolve(root, file));
    const results = await withinDeadline(Promise.all([
      move.execute({ from: "a.txt", to: "b.txt", overwrite: true, copy }, context),
      move.execute({ from: "b.txt", to: "a.txt", overwrite: true, copy }, context)
    ]));
    expect(results).toEqual([
      { from: "a.txt", to: "b.txt", moved: !copy, copied: copy, evidence: { from: "a.txt", to: "b.txt" } },
      { from: "b.txt", to: "a.txt", moved: !copy, copied: copy, evidence: { from: "b.txt", to: "a.txt" } }
    ]);
    const remaining = await readdir(root);
    expect(remaining).toHaveLength(copy ? 2 : 1);
    for (const file of remaining) {
      expect(["alpha", "beta"]).toContain(await sandbox.readFile(file));
    }
    if (copy) expect(await sandbox.readFile("a.txt")).toBe(await sandbox.readFile("b.txt"));
    // Both queues must drain, including the endpoint removed by a move.
    for (const file of ["a.txt", "b.txt"]) {
      await withinDeadline(write.execute({ path: file, content: "after reverse operations" }, context));
      expect(await sandbox.readFile(file)).toBe("after reverse operations");
    }
  });

  it.each([false, true])("releases both locks after a sandbox refusal with copy=%s", async (copy) => {
    const { sandbox, context } = await fixture();
    await sandbox.writeFile("b.txt", "beta");
    await expect(withinDeadline(move.execute({ from: "a.txt", to: "b.txt", copy }, context)))
      .rejects.toThrow("Sandbox destination already exists");
    expect(await sandbox.readFile("a.txt")).toBe("alpha");
    expect(await sandbox.readFile("b.txt")).toBe("beta");
    for (const file of ["a.txt", "b.txt"]) {
      await withinDeadline(write.execute({ path: file, content: "after sandbox refusal" }, context));
      expect(await sandbox.readFile(file)).toBe("after sandbox refusal");
    }
    // Keep normal moves/copies to an absent destination working, with original result fields.
    const result = await withinDeadline(move.execute({ from: "a.txt", to: "new/c.txt", copy }, context));
    expect(result).toMatchObject({ from: "a.txt", to: "new/c.txt", moved: !copy, copied: copy });
    expect(await sandbox.readFile("new/c.txt")).toBe("after sandbox refusal");
    if (copy) expect(await sandbox.readFile("a.txt")).toBe("after sandbox refusal");
    else await expect(sandbox.readFile("a.txt")).rejects.toThrow();
  });
});
