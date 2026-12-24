import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createBaselineBashTools,
  type JsonObject,
  type Sandbox,
  type ToolDefinition,
} from "@omega/core";
import { chatSearchTool, workspaceSearchTool } from "./agent-runtime.js";
import { resolveFileMentions } from "./input-workflow.js";
import { createReadRootSandbox } from "./read-root-sandbox.js";

// What chat sends a model from the workspace, by any read-only route, follows the rules `file_read` follows.
// Every case starts many real searches or git commands, which a busy machine runs slowly.
vi.setConfig({ testTimeout: 60_000 });

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function workspace(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-model-reads-"));
  roots.push(root);
  write(root, files);
  return root;
}
function write(root: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
  }
}
const tools = createBaselineBashTools({ loginShell: false });
async function run(
  name: string,
  input: JsonObject,
  sandbox: Sandbox,
): Promise<Record<string, unknown>> {
  const tool: ToolDefinition = [...tools, chatSearchTool(), workspaceSearchTool()].find(
    (candidate) => candidate.name === name,
  )!;
  return (await tool.execute(input, { sandbox } as never)) as Record<string, unknown>;
}
const ALL = { includeHidden: true, includeIgnored: true };
const FILES = {
  ".env": "MARK env\n",
  ".ssh/id": "MARK ssh\n",
  "secrets/a.txt": "MARK a\n",
  "secrets/.env": "MARK inner\n",
  "app.ts": "MARK app\n",
};

describe("chat's search tools and protected paths", () => {
  it("show nothing file_read refuses under chat's own policy, and say what was left out", async () => {
    const root = workspace(FILES);
    symlinkSync(".env", path.join(root, "link"));
    const sandbox = createReadRootSandbox({ primaryRoot: root });
    const found = await run("grep", { pattern: "MARK", ...ALL }, sandbox);
    expect(found["matches"]).toBe("./app.ts:1:MARK app\n");
    expect(found["protectedPathsSkipped"]).toEqual([".env", ".ssh", "secrets"]);
    expect((await run("find_files", { name: "*", ...ALL }, sandbox))["paths"]).toEqual(
      expect.not.arrayContaining(["./.env", "./.ssh/id", "./secrets/a.txt"]),
    );
    expect(JSON.stringify((await run("file_search", { query: "MARK" }, sandbox))["matches"])).toBe(
      '[{"path":"app.ts","line":1,"text":"MARK app"}]',
    );
    expect(
      JSON.stringify((await run("workspace_search", { query: "env" }, sandbox))["matches"]),
    ).toBe("[]");
    const mention = await resolveFileMentions("read @.env and @link and @secrets/a.txt", sandbox);
    expect(mention.input).not.toContain("MARK");
  });

  it("search a protected folder the operator added as a read dir, as file_read reads it", async () => {
    const root = workspace(FILES);
    symlinkSync("../.env", path.join(root, "secrets", "out"));
    const added: string[] = [];
    const sandbox = createReadRootSandbox({ primaryRoot: root, getExtraReadDirs: () => added });
    await expect(
      run("grep", { pattern: "MARK", path: "secrets", ...ALL }, sandbox),
    ).rejects.toThrow("protected path: secrets");
    added.push("secrets");
    expect(Buffer.from(await sandbox.readFileBytes("secrets/a.txt")).toString()).toBe("MARK a\n");
    await expect(sandbox.readFileBytes("secrets/.env")).rejects.toThrow("protected path");
    const whole = await run("grep", { pattern: "MARK", ...ALL }, sandbox);
    expect(String(whole["matches"]).trim().split("\n").sort()).toEqual([
      "./app.ts:1:MARK app",
      "./secrets/a.txt:1:MARK a",
    ]);
    const folder = await run("grep", { pattern: "MARK", path: "secrets", ...ALL }, sandbox);
    expect(folder["matches"]).toBe("secrets/a.txt:1:MARK a\n");
    expect(folder["protectedPathsSkipped"]).toEqual([".env"]);
    expect(
      (await run("grep", { pattern: "MARK", path: "secrets/a.txt" }, sandbox))["matches"],
    ).toBe("1:MARK a\n");
    expect(
      (await run("find_files", { name: "*", path: "secrets", ...ALL }, sandbox))["paths"],
    ).toEqual(["secrets/a.txt"]);
    for (const refused of ["secrets/.env", "secrets/out", ".env"]) {
      await expect(
        run("grep", { pattern: "MARK", path: refused, ...ALL }, sandbox),
        refused,
      ).rejects.toThrow("protected path");
    }
  });

  it("leave protected names out at any depth, and search a nested one the operator added", async () => {
    const root = workspace({
      ...FILES,
      "pkg/.env": "MARK nested\n",
      "pkg/.env.example": "MARK example\n",
      ".env.local": "MARK local\n",
      "pkg/.ssh/b.txt": "MARK b\n",
      "pkg/.ssh/.ssh/c.txt": "MARK c\n",
      "other/.ssh/d.txt": "MARK d\n",
      "src/secrets/code.ts": "MARK code\n",
    });
    // Only the root's `secrets` is protected: further down it is often ordinary code.
    const CODE = "./src/secrets/code.ts:1:MARK code";
    const added: string[] = [];
    const sandbox = createReadRootSandbox({ primaryRoot: root, getExtraReadDirs: () => added });
    const shown = async (path?: string): Promise<string[]> => {
      const input = { pattern: "MARK", ...ALL, ...(path === undefined ? {} : { path }) };
      return String((await run("grep", input, sandbox))["matches"])
        .trim()
        .split("\n")
        .sort();
    };
    // Only the root's `.env` is protected too: a project's other env files are its own.
    const ENV_FILES = ["./pkg/.env.example:1:MARK example", "./pkg/.env:1:MARK nested"];
    expect(await shown()).toEqual(
      ["./.env.local:1:MARK local", "./app.ts:1:MARK app", ...ENV_FILES, CODE].sort(),
    );
    // The names as a glob: the search runs and never shows the root's `.env`.
    for (const glob of [".env*", "**/.env"]) {
      const found = await run("grep", { pattern: "MARK", glob, ...ALL }, sandbox);
      expect(String(found["matches"]), glob).toContain("MARK nested");
      expect(String(found["matches"]), glob).not.toContain("MARK env");
    }
    for (const file of ["pkg/.env", ".env.local"]) {
      const text = await sandbox.readFileBytes(file);
      expect(Buffer.from(text).toString(), file).toContain("MARK");
      await sandbox.writeFile(file, Buffer.from(text).toString());
    }
    await expect(sandbox.readFileBytes(".env")).rejects.toThrow("protected path: .env");
    await expect(shown("pkg/.ssh")).rejects.toThrow("protected path: pkg/.ssh");
    const mention = await resolveFileMentions("read @.env and @pkg/.ssh/b.txt", sandbox);
    expect(mention.input).not.toContain("MARK");
    added.push("pkg/.ssh");
    // The other names are still skipped, not only filtered from the results.
    expect((await sandbox.searchProtection("."))!.excludedNames).toEqual([]);
    expect(Buffer.from(await sandbox.readFileBytes("pkg/.ssh/b.txt")).toString()).toBe("MARK b\n");
    expect(await shown("pkg/.ssh")).toEqual(["pkg/.ssh/b.txt:1:MARK b"]);
    expect(await shown()).toEqual(
      [
        "./.env.local:1:MARK local",
        "./app.ts:1:MARK app",
        ...ENV_FILES,
        "./pkg/.ssh/b.txt:1:MARK b",
        CODE,
      ].sort(),
    );
  });

  it("read the .git of a nested repository, a submodule or a worktree, and never write it", async () => {
    const root = workspace({
      ...FILES,
      ".git/HEAD": "ref: MARK top\n",
      "sub/.git/HEAD": "ref: MARK\n",
      "wtree/.git": "gitdir: MARK\n",
      "sub/a.txt": "text\n",
    });
    const sandbox = createReadRootSandbox({ primaryRoot: root });
    const cat = (file: string) => ({ command: "bash", args: ["-c", `cat ${file}`] });
    for (const file of ["sub/.git/HEAD", "wtree/.git"]) {
      expect(Buffer.from(await sandbox.readFileBytes(file)).toString(), file).toContain("MARK");
      expect((await sandbox.run(cat(file))).stdout, file).toContain("MARK");
      expect((await sandbox.inspectCommand(cat(file))).unresolved, file).toEqual([]);
      await expect(sandbox.writeFile(file, "x"), file).rejects.toThrow("write of protected path");
    }
    expect((await sandbox.listEntries("sub/.git")).map(({ name }) => name)).toEqual(["HEAD"]);
    const inside = await run("grep", { pattern: "MARK", path: "sub/.git", ...ALL }, sandbox);
    expect(inside["matches"]).toBe("sub/.git/HEAD:1:ref: MARK\n");
    const added = createReadRootSandbox({ primaryRoot: root, getExtraReadDirs: () => ["secrets"] });
    const beside = await run("grep", { pattern: "MARK", path: "sub/.git", ...ALL }, added);
    expect(beside["matches"]).toBe("sub/.git/HEAD:1:ref: MARK\n");
    const whole = await run("grep", { pattern: "ref: MARK", ...ALL }, sandbox);
    expect(whole["matches"]).toBe("./sub/.git/HEAD:1:ref: MARK\n");
    // The workspace's own stays closed.
    await expect(sandbox.readFile(".git/HEAD")).rejects.toThrow("read of protected path: .git");
    await expect(sandbox.run(cat(".git/HEAD"))).rejects.toThrow("protected path: .git");
    const move = { command: "bash", args: ["-c", "mv sub/.git/HEAD x"] };
    await expect(sandbox.run(move)).rejects.toThrow("protected path: sub/.git");
  });

  it("say how to read an .ssh folder below the root, and that way works", async () => {
    const root = workspace({ ...FILES, "pkg/.ssh/config": "MARK nested\n" });
    const added: string[] = [];
    const sandbox = createReadRootSandbox({ primaryRoot: root, getExtraReadDirs: () => added });
    const way =
      "protected path: pkg/.ssh. To let the file tools read it, add the folder: `/sandbox-add-read-dir pkg/.ssh`.";
    const cat = { command: "bash", args: ["-c", "cat pkg/.ssh/config"] };
    await expect(sandbox.readFile("pkg/.ssh/config")).rejects.toThrow(way);
    await expect(sandbox.run(cat)).rejects.toThrow(way);
    expect((await sandbox.inspectCommand(cat)).refusal).toContain(way);
    // Nothing is said where that would not help: the workspace's own, and a write.
    await expect(sandbox.readFile(".ssh/id")).rejects.not.toThrow("add-read-dir");
    await expect(sandbox.writeFile("pkg/.ssh/config", "x")).rejects.not.toThrow("add-read-dir");
    added.push("pkg/.ssh");
    expect(await sandbox.readFile("pkg/.ssh/config")).toBe("MARK nested\n");
    await expect(sandbox.writeFile("pkg/.ssh/config", "x")).rejects.toThrow("protected path");
  });

  it("follow the wider reads of an isolated container session", async () => {
    const root = workspace({
      ...FILES,
      ".omega/state.json": "MARK state\n",
      "pkg/.omega/state.json": "MARK package\n",
      "pkg/.env": "MARK nested\n",
      "pkg/.env.local": "MARK local\n",
    });
    const sandbox = createReadRootSandbox({ primaryRoot: root, containerFullAccess: true });
    const found = await run("grep", { pattern: "MARK", ...ALL }, sandbox);
    expect(String(found["matches"])).toContain("./.env:1:MARK env");
    expect(String(found["matches"])).toContain("./pkg/.env:1:MARK nested");
    expect(String(found["matches"])).toContain("./pkg/.env.local:1:MARK local");
    expect(String(found["matches"])).toContain("./pkg/.omega/state.json:1:MARK package");
    expect(String(found["matches"])).not.toContain("MARK state");
    expect(found["protectedPathsSkipped"]).toEqual([".omega"]);
  });
});
