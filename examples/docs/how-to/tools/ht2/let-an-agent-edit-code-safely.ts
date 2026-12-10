// How-to: let a coding agent edit a project, but only where you allow, and check the change with
// the project's own tests. Each `### Step` on the page includes one range of this file, in order.
import { realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join, posix, relative, resolve, sep } from "node:path";
import {
  createCoreAgentToolkit,
  LocalSandbox,
  runAgent,
  type ToolApprovalHandler
} from "@omega/core";

// Step 1: read the project, but write only inside its real src directory.
export function projectSandbox(project: string): LocalSandbox {
  const root = realpathSync(project);
  const src = join(root, "src");
  const antiLeak = { readOnlyPaths: ["test.mjs", "test", "tests"].map((path) => join(root, path)) };
  const writer = new LocalSandbox({ mode: "local", root: src, inheritEnv: false, antiLeak }); // (1)
  const writablePath = async (path: string) => {
    const target = resolve(root, path);
    if (!target.startsWith(`${root}${sep}`)) throw new Error(`Sandbox path escapes root: ${path}`);
    if ((await lstat(src)).isSymbolicLink()) throw new Error("The src directory must not be a symlink.");
    return relative(src, target);
  };
  return new class extends LocalSandbox {
    override async writeFile(path: string, content: string) {
      await writer.writeFile(await writablePath(path), content);
    }
    override async writeFileBytes(path: string, content: Uint8Array) {
      await writer.writeFileBytes(await writablePath(path), content);
    }
  }({ mode: "local", root, inheritEnv: false, antiLeak });
}

// Step 2: give the agent only the tools it needs.
const EDIT_TOOLS = ["file_read", "edit_file", "file_write"];
export const editTools = createCoreAgentToolkit() // (1)
  .filter((definition) => EDIT_TOOLS.includes(definition.name));

// Step 3: decide which writes may run.
export const onlyUnderSrc: ToolApprovalHandler = (request) => {
  const path = posix.normalize(String(request.arguments.path ?? "")); // (1)
  const allowed = path.startsWith("src/");
  console.log(`${request.toolName} ${path}: ${allowed ? "approved" : "refused"}`);
  return allowed
    ? { approved: true, reviewerId: "src-only" }
    : { approved: false, reason: "Only files under src/ may change.", reviewerId: "src-only" };
};

// Step 4: run the agent, then run the tests.
export async function main(project = process.cwd()) {
  const result = await runAgent(
    {
      name: "Bug fixer",
      instructions: "Fix the bug that makes `node test.mjs` fail. Change as little as you can.",
      model: "openai:gpt-4o-mini",
      tools: editTools
    },
    "node test.mjs fails. Fix it.",
    { sandboxFactory: () => projectSandbox(project), approveTool: onlyUnderSrc }
  );
  console.log(`answer: ${result.content}`);

  const tests = await projectSandbox(project).run({ command: "node", args: ["test.mjs"] }); // (1)
  console.log(`node test.mjs: exit ${tests.exitCode}, ${tests.stdout.trim()}`);
  return { result, testsPass: tests.exitCode === 0 };
}

if (process.argv[1] === import.meta.filename) await main();
