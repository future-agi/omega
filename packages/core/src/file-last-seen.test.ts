/** A model reads a file, another chat changes it, and the model writes the whole file: the write goes through and says so. */
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { createCorePersonalTools } from "./personal-tools.js";
import { LocalSandbox } from "./sandbox.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-last-seen-")));
  roots.push(root);
  return root;
}

describe("a whole-file write over a version the writer never saw", () => {
  const tools = [...createCorePersonalTools(), ...createBaselineBashTools()];
  const run = async (sandbox: LocalSandbox, name: string, input: JsonObject): Promise<JsonObject> =>
    (await tools
      .find((tool) => tool.name === name)!
      .execute(input, { sandbox } as unknown as ToolExecutionContext)) as JsonObject;

  it("tells the model, with the lines it removed", async () => {
    const root = await fixture();
    const sandbox = new LocalSandbox({ root });
    const file = path.join(root, "notes.txt");
    await writeFile(file, "one\ntwo\n");
    await run(sandbox, "file_read", { path: "notes.txt" });
    await writeFile(file, "one\ntwo\nfrom the other chat\n");
    const result = await run(sandbox, "file_write", { path: "./notes.txt", content: "one\nTWO\n" });
    expect(result).toMatchObject({
      changedSinceRead: true,
      replaced: true,
      warning: expect.stringContaining("changed by something else"),
    });
    expect(result.replacedDiff).toContain("-from the other chat");
    expect(await readFile(file, "utf8")).toBe("one\nTWO\n");
    // Said once: the next write replaces this one's own version.
    expect(
      await run(sandbox, "file_write", { path: "notes.txt", content: "three\n" }),
    ).not.toHaveProperty("changedSinceRead");
  });

  it("tells the model when a base64 write replaced a change, and speaks of no lines", async () => {
    const root = await fixture();
    const sandbox = new LocalSandbox({ root });
    const write = (bytes: string) =>
      run(sandbox, "file_write", {
        path: "logo.bin",
        content: Buffer.from(bytes).toString("base64"),
        encoding: "base64",
      });
    expect(await write("one")).not.toHaveProperty("changedSinceRead");
    expect(await write("two")).not.toHaveProperty("changedSinceRead");
    await writeFile(path.join(root, "logo.bin"), "from the other chat");
    const result = await write("three");
    expect(result).toMatchObject({ changedSinceRead: true, bytes: 5, encoding: "base64" });
    expect(result).not.toHaveProperty("replacedDiff");
    expect(result.warning).toMatch(/this write replaced that version\. Tell the user\.$/u);
  });

  it("cuts a long list of removed lines between two lines", async () => {
    const root = await fixture();
    const sandbox = new LocalSandbox({ root });
    const file = path.join(root, "notes.txt");
    await writeFile(file, "one\n");
    await run(sandbox, "file_read", { path: "notes.txt" });
    const line = "x".repeat(97);
    await writeFile(file, `${line}\n`.repeat(100));
    const result = await run(sandbox, "file_write", {
      path: "notes.txt",
      content: "two\n",
      overwrite: true,
    });
    const shown = String(result.replacedDiff).split("\n");
    expect(shown.at(-1)).toBe("… (cut)");
    expect(shown.length).toBeGreaterThan(30);
    expect(String(result.replacedDiff).length).toBeLessThanOrEqual(4_010);
    expect(shown.filter((entry) => entry.startsWith("-x") && entry !== `-${line}`)).toEqual([]);
  });

  it("says nothing for a file it knows, never read, only edited, or that already holds the new text", async () => {
    const root = await fixture();
    const sandbox = new LocalSandbox({ root });
    const file = path.join(root, "notes.txt");
    await writeFile(file, "one\n");
    expect(
      await run(sandbox, "file_write", { path: "notes.txt", content: "two\n" }),
    ).not.toHaveProperty("changedSinceRead");
    await run(sandbox, "edit_file", { path: "notes.txt", oldString: "two", newString: "three" });
    expect(
      await run(sandbox, "file_write", { path: "notes.txt", content: "four\n" }),
    ).not.toHaveProperty("changedSinceRead");
    await run(sandbox, "file_write", { path: "notes.txt", content: "five\n", mode: "append" });
    expect(
      await run(sandbox, "file_write", { path: "notes.txt", content: "six\n" }),
    ).not.toHaveProperty("changedSinceRead");
    await writeFile(file, "seven\n");
    expect(
      await run(sandbox, "file_write", { path: "notes.txt", content: "seven\n" }),
    ).not.toHaveProperty("changedSinceRead");
    await run(sandbox, "file_write", { path: "other.txt", content: "eight\n" });
    await run(sandbox, "file_move", { from: "other.txt", to: "notes.txt", overwrite: true });
    expect(
      await run(sandbox, "file_write", { path: "notes.txt", content: "nine\n" }),
    ).not.toHaveProperty("changedSinceRead");
  });

  it("says nothing after the formatter of its own edit changed the file", async () => {
    const root = await fixture();
    const sandbox = new LocalSandbox({ root });
    const formatter = {
      command: "sh",
      args: (file: string) => ["-c", `printf 'formatted\\n' > '${file}'`],
      authorize: async () => true as const,
    };
    const edit = createBaselineBashTools({ editFormatter: formatter }).find(
      (tool) => tool.name === "edit_file",
    )!;
    await writeFile(path.join(root, "notes.txt"), "one\n");
    await edit.execute({ path: "notes.txt", oldString: "one", newString: "two" }, {
      sandbox,
    } as unknown as ToolExecutionContext);
    expect(await readFile(path.join(root, "notes.txt"), "utf8")).toBe("formatted\n");
    expect(
      await run(sandbox, "file_write", { path: "notes.txt", content: "three\n" }),
    ).not.toHaveProperty("changedSinceRead");
  });

  it("an edit or an append of its own does not make it forget the change it never saw", async () => {
    const root = await fixture();
    const sandbox = new LocalSandbox({ root });
    const file = path.join(root, "notes.txt");
    for (const change of [
      { name: "edit_file", input: { path: "notes.txt", oldString: "one", newString: "ONE" } },
      { name: "file_write", input: { path: "notes.txt", content: "last\n", mode: "append" } },
    ]) {
      await writeFile(file, "one\n");
      await run(sandbox, "file_read", { path: "notes.txt" });
      await writeFile(file, "one\nfrom the other chat\n");
      await run(sandbox, change.name, change.input);
      const result = await run(sandbox, "file_write", { path: "notes.txt", content: "one\n" });
      expect(result, change.name).toMatchObject({ changedSinceRead: true });
      expect(result.replacedDiff, change.name).toContain("-from the other chat");
    }
  });
});
