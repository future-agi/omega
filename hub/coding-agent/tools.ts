// The coder's tools, each confined to one sandbox folder. write_file always needs approval.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tool } from "@omega/core";

/** The absolute path of `file` inside `root`, or an error that names the rule. */
function inside(root: string, file: string): string {
  const full = path.resolve(root, file);
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error(`${file} is outside the sandbox.`);
  return full;
}

export function codingTools(root: string) {
  return [
    tool({
      name: "read_file",
      description: "Read one file of the project, by path relative to the project root.",
      inputSchema: { path: "string" },
      annotations: { readOnly: true },
      execute: ({ path: file }: { path: string }) => ({ path: file, text: readFileSync(inside(root, file), "utf8") })
    }),
    tool({
      name: "write_file",
      description: "Replace one file of the project with new text. A policy approves each write.",
      inputSchema: { path: "string", text: "string" },
      annotations: { destructive: true, approval: { mode: "always", reason: "Changes a file of the project." } },
      execute: ({ path: file, text }: { path: string; text: string }) => {
        const full = inside(root, file);
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, text);
        return { path: file, bytes: text.length };
      }
    }),
    tool({
      name: "run_tests",
      description: "Run the project's test (node test.mjs) and return its output and exit code.",
      inputSchema: {},
      annotations: { readOnly: true },
      execute: () => {
        const run = spawnSync(process.execPath, ["test.mjs"], { cwd: root, encoding: "utf8", timeout: 20_000 });
        return { exitCode: run.status ?? 1, output: `${run.stdout}${run.stderr}`.trim() };
      }
    })
  ];
}
