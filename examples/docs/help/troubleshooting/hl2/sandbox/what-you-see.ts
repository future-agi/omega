// The "What you see" blocks of the Sandbox and shell troubleshooting page. Each case sets up one
// refusal in a fresh temporary directory and prints the message the sandbox throws, which is also the
// `error` of the failed tool result a model reads. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFullAccessAgentToolkit,
  createSandbox,
  LocalSandbox,
  type Sandbox,
  type SandboxPolicy,
  type ToolExecutionContext
} from "@omega/core";

type Case = (root: string) => Promise<unknown>;

export const CASES: Readonly<Record<string, Case>> = {
  "escapes-root": (root) => new LocalSandbox({ mode: "local", root }).writeFile("../outside.txt", "x"),
  "through-symlink": async (root) => {
    const outside = await mkdtemp(join(tmpdir(), "omega-outside-"));
    await writeFile(join(outside, "notes.txt"), "private\n");
    await symlink(outside, join(root, "shared"));
    try {
      return await new LocalSandbox({ mode: "local", root }).readFile("shared/notes.txt");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  },
  denied: (root) =>
    new LocalSandbox({ mode: "local", root, commandDenylist: ["rm"] })
      .run({ command: "bash", args: ["-lc", "ls && rm notes.txt"] }),
  "not-in-allowlist": (root) =>
    new LocalSandbox({ mode: "local", root, commandAllowlist: ["git", "node"] })
      .run({ command: "bash", args: ["-lc", "git status"] }),
  "requires-approval": (root) =>
    new LocalSandbox({ mode: "local", root, commandApproval: {} })
      .run({ command: "rm", args: ["-rf", "build"] }),
  "protected-path": async (root) => {
    await writeFile(join(root, ".env"), "API_TOKEN=placeholder\n");
    const antiLeak = { forbiddenPaths: [".env"] };
    return new LocalSandbox({ mode: "local", root, antiLeak }).readFile(".env");
  },
  "shell-line": async (root) => {
    const { registry } = createFullAccessAgentToolkit({ fullAccess: false });
    const sandbox: Sandbox = new LocalSandbox({ mode: "local", root });
    const context = { sandbox } as ToolExecutionContext;
    return registry.get("terminal_exec")!.execute({ command: "ls | wc -l" } as never, context);
  },
  disabled: () => createSandbox(undefined).run({ command: "ls" }),
  "remote-mode": () => Promise.resolve(createSandbox({ mode: "remote", provider: "e2b" })),
  "docker-policy": () => Promise.resolve(createSandbox({ mode: "docker" })),
  "timed-out": async (root) => {
    const result = await new LocalSandbox({ mode: "local", root })
      .run({ command: "sleep", args: ["5"], timeoutMs: 200 });
    return `timedOut: ${result.timedOut}`;
  }
};

/** Run one case and return what it printed: the refusal's message, or the result for `timed-out`. */
export async function main(name = "escapes-root"): Promise<string> {
  const run = CASES[name];
  if (run === undefined) throw new Error(`Unknown case ${name}; known: ${Object.keys(CASES).join(", ")}`);
  const root = await mkdtemp(join(tmpdir(), "omega-sandbox-errors-"));
  await mkdir(join(root, "notes"));
  try {
    const value = await run(root);
    return String(value);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.argv[2]));
