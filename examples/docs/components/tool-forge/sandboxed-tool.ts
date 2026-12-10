// A forged tool can run in a sandbox instead of your process. When the code writer marks a tool
// `runtime: "sandbox"`, the forge tests it and runs every call as a `node` or `python3` subprocess
// in the sandbox you give it, so it can read files there and never sees your environment.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox, RuntimeToolForge, type IterativeCodegenPort } from "@omega/core";

const COUNT_ERRORS = `async function tool(input) {
  const { readFile } = await import("node:fs/promises");
  const lines = (await readFile(input.path, "utf8")).split("\\n");
  return { errors: lines.filter((line) => line.includes("ERROR")).length,
           secretVisible: process.env.DEMO_SECRET !== undefined };
}`;

export const writer: IterativeCodegenPort = {
  generate: () => ({
    code: COUNT_ERRORS,
    description: "Count the ERROR lines in a log file in the workspace.",
    tests: [{
      name: "fixture log",
      input: { path: "fixture.log" },
      assertion: "equals",
      expected: { errors: 1, secretVisible: false }
    }],
    inputSchema: { path: { type: "string" } },
    runtime: "sandbox", // (1)
    language: "node"
  })
};

export async function main() {
  process.env.DEMO_SECRET = "only-in-the-host";
  const root = await mkdtemp(join(tmpdir(), "omega-forge-sandbox-"));
  const lines: string[] = [];
  try {
    const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false }); // (2)
    await sandbox.writeFile("fixture.log", "INFO start\nERROR disk full\nINFO done\n");
    await sandbox.writeFile("app.log", "ERROR a\nERROR b\nWARN c\nERROR d\n");

    const forge = new RuntimeToolForge({ codegen: writer, sandbox }); // (3)
    const outcome = await forge.forge({ capability: "count_errors", reason: "logs", turn: 1 });
    const countErrors = forge.getRegisteredTool("count_errors");
    const result = await countErrors?.execute({ path: "app.log" }, {} as never);
    lines.push(`adopted=${outcome.adopted}; count_errors(app.log) = ${JSON.stringify(result)}`);

    const noSandbox = new RuntimeToolForge({ codegen: writer }); // (4)
    const refused = await noSandbox.forge({ capability: "count_errors", reason: "logs", turn: 1 });
    const reason = (refused.result as { rounds: { sandboxResult: { reason: string } }[] })
      .rounds[0]!.sandboxResult.reason.split(" — ")[0];
    lines.push(`without a sandbox: adopted=${refused.adopted}; ${reason}`);
  } finally {
    delete process.env.DEMO_SECRET;
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
