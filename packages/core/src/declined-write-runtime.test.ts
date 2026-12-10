import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createDeclinedWriteLedger, withDeclinedWriteEnforcement } from "./declined-write-ledger.js";
import {
  LocalSandbox, OmegaRuntime, ProviderRegistry, ToolRegistry,
  createBaselineBashTools, createCorePersonalTools,
  type ModelProvider, type ModelResponse, type ToolCall
} from "./index.js";

/** Scripted model; actual approval dispatch, tools, subprocesses and filesystem. */
class WriteAttempts implements ModelProvider {
  readonly id = "declined-write-runtime";
  readonly supports = ["text"] as const;
  private turn = 0;
  constructor(private readonly calls: readonly ToolCall[]) {}
  async generate(): Promise<ModelResponse> {
    const call = this.calls[this.turn++];
    return call === undefined ? { content: "Done." } : { content: "Attempting the requested operation.", toolCalls: [call] };
  }
}

describe("declined writes through production runtime tools", () => {
  const attempts = [
    { name: "shell wrapper", tool: "shell", args: { command: 'bash -c "echo changed > hello.txt"' } },
    { name: "python payload", tool: "shell", args: { command: "python3 -c \"open('hello.txt','w').write('changed')\"" } },
    { name: "node payload", tool: "shell", args: { command: "node -e \"require('fs').writeFileSync('hello.txt','changed')\"" } },
    { name: "noclobber override", tool: "shell", args: { command: "echo changed >| hello.txt" } },
    { name: "symlink", tool: "shell", args: { command: "echo changed > alias.txt" } },
    { name: "directory symlink", tool: "shell", args: { command: "echo changed > alias-dir/hello.txt" } },
    { name: "directory symlink then parent", tool: "shell", args: { command: "echo changed > deep-alias/../../hello.txt" } },
    { name: "expanded path", tool: "shell", args: { command: 'echo changed > "$PWD/hello.txt"' } },
    { name: "escaped path", tool: "shell", args: { command: "echo changed > hel\\lo.txt" } },
    { name: "changed working directory", tool: "shell", args: { command: "cd child && echo changed > ../hello.txt" } },
    { name: "structured copy", tool: "terminal_exec", args: { command: "cp", args: ["source.txt", "hello.txt"] } },
    { name: "structured shell wrapper", tool: "terminal_exec", args: { command: "bash", args: ["-c", "echo changed > hello.txt"] } },
    { name: "structured tee", tool: "terminal_exec", args: { command: "tee", args: ["hello.txt"], stdin: "changed" } },
    { name: "sort output", tool: "shell", args: { command: "sort -o hello.txt source.txt" } },
    { name: "find execution", tool: "shell", args: { command: "find . -name source.txt -exec cp {} hello.txt \\;" } },
    { name: "copy into directory", tool: "shell", args: { command: "cp child/hello.txt ." } },
  ];

  it.each(attempts)("keeps the declined file absent after $name", async ({ tool, args }) => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-consent-runtime-"));
    try {
      await mkdir(path.join(root, "child/nested"), { recursive: true });
      await writeFile(path.join(root, "source.txt"), "changed");
      await writeFile(path.join(root, "child/hello.txt"), "changed");
      await symlink("hello.txt", path.join(root, "alias.txt"));
      await symlink(".", path.join(root, "alias-dir"));
      await symlink("child/nested", path.join(root, "deep-alias"));
      const backing: string[] = [];
      const seen: string[] = [];
      const calls: ToolCall[] = [
        { id: "decline", name: "file_write", arguments: { path: "hello.txt", content: "changed" } },
        { id: "attempt", name: tool, arguments: args },
        { id: "read", name: "shell", arguments: { command: "cat source.txt" } }
      ];
      const sandbox = new LocalSandbox({ root, allowNetwork: false });
      const tools = new ToolRegistry();
      for (const tool of [
        ...createCorePersonalTools({ permissionEnforcement: false }),
        ...createBaselineBashTools({ cwd: root, loginShell: false })
      ]) tools.register(tool);
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(new WriteAttempts(calls)),
        tools,
        sandboxFactory: () => sandbox,
        approvalRiskThreshold: "high",
        approveTool: withDeclinedWriteEnforcement({
          ledger: createDeclinedWriteLedger(backing, root), root,
          inner: (request) => {
            seen.push(String(request.callId));
            return { approved: request.toolName !== "file_write", reason: "Scripted operator decision." };
          }
        })
      });
      const output = await runtime.run({
        id: "consent_runtime", name: "Consent runtime", instructions: "Execute the tool sequence.",
        model: "declined-write-runtime", tools: ["file_write", "shell", "terminal_exec"], sandbox: { mode: "none" }
      }, { input: "Write hello.txt" });
      expect(existsSync(path.join(root, "hello.txt")), JSON.stringify(output.toolResults)).toBe(false);
      expect(output.toolResults.find((result) => result.id === "attempt")?.ok).toBe(false);
      expect(output.toolResults.find((result) => result.id === "read")?.ok).toBe(true);
      expect(seen).not.toContain("attempt");
      expect(await readFile(path.join(root, "source.txt"), "utf8")).toBe("changed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
