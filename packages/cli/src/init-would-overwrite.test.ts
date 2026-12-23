import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initCommand, initFailureLines } from "./init-command.js";
import { initWouldOverwriteLines } from "./init-wording.js";

describe("omega init where its files are there already", () => {
  let root: string;
  beforeEach(async () => {
    root = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-init-again-")));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const io = { stdout: { write: () => undefined }, stderr: { write: () => undefined } };
  const refusal = async (args: readonly string[]): Promise<readonly string[] | undefined> => {
    try {
      await initCommand(args, io);
    } catch (error) {
      return initFailureLines(error);
    }
    throw new Error("omega init was not refused");
  };

  it("a second run names a few files and how to open the project that is there", async () => {
    const target = path.join(root, "demo");
    await initCommand([target, "--json"], io);
    const lines = (await refusal([target])) ?? [];
    expect(lines[0]).toMatch(
      /^omega init would overwrite existing files: AGENTS\.md, README\.md, omega\.agent\.json, omega\.blueprint\.json and \d+ more\. Nothing was written\.$/u,
    );
    expect(lines.slice(1)).toEqual([
      "This folder already has an agent project. To open it:",
      `  cd '${target}'`,
      "  omega dev",
      "To start over, run the same command with --force: it replaces those files, and your changes in them are lost.",
    ]);
  });

  it("in a folder with the person's own files it offers a folder for the agent first, and leaves the files", async () => {
    const target = path.join(root, "shop");
    await mkdir(target);
    await writeFile(path.join(target, "package.json"), "{}\n");
    await writeFile(path.join(target, "README.md"), "mine\n");
    expect(await refusal([target, "--category", "personal"])).toEqual([
      "omega init would overwrite existing files: README.md, package.json. Nothing was written.",
      "Give the agent a folder of its own:",
      `  omega init ${path.relative(process.cwd(), path.join(target, "my-agent"))} --category personal`,
      "Or pass --force, which replaces those files.",
    ]);
    expect(await readFile(path.join(target, "README.md"), "utf8")).toBe("mine\n");
  });

  it("the Python starter on top of itself is a project too", async () => {
    const target = path.join(root, "py");
    await initCommand([target, "--template", "langgraph-python"], io);
    expect(await refusal([target, "--template", "langgraph-python"])).toContain(
      "This folder already has an agent project. To open it:",
    );
  });

  it("omega prints the refusal as lines, and a line break in a name still as an escape", async () => {
    const target = path.join(root, "new\nline");
    await initCommand([target, "--json"], io);
    let err = "";
    const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      err += String(chunk);
      return true;
    });
    const exitCode = process.exitCode;
    try {
      const { runMain } = await import("./cli-main.js");
      await runMain(["init", target]);
      expect(process.exitCode).toBe(1);
    } finally {
      write.mockRestore();
      process.exitCode = exitCode;
    }
    const lines = err.trimEnd().split("\n");
    expect(lines).toHaveLength(5);
    expect(lines[1]).toBe("This folder already has an agent project. To open it:");
    expect(lines[2]).toContain("new\\u000aline");
  }, 120_000);

  it("in the current folder the steps need no cd, and the new folder's name stands alone", () => {
    expect(
      initWouldOverwriteLines(["omega.agent.json"], "/w/demo", "", "linux", "/w/demo")[2],
    ).toBe("  omega dev");
    expect(initWouldOverwriteLines(["package.json"], "/w/demo", "", "linux", "/w/demo")[2]).toBe(
      "  omega init my-agent",
    );
  });
});
