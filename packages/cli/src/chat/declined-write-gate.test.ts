import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { enforceDeclinedWrites, liftDeclinedWritesForNewUserTurn } from "./declined-write-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import type { ChatConfirmRequest } from "./types.js";

function request(toolName: string, args: ToolApprovalRequest["arguments"]): ToolApprovalRequest {
  return asBuiltInCall({ id: "approval", callId: "call", toolName, arguments: args, reason: "consent composition test" });
}

describe("chat consent composition", () => {
  it("keeps a decline above the real chat gate after the handler is rebuilt", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-chat-consent-"));
    try {
      const sandbox = new LocalSandbox(root);
      const backing: string[] = [];
      const prompts: string[] = [];
      const buildHandler = (allow: boolean) => enforceDeclinedWrites({
        workspaceRoot: root, declinedWritePaths: backing,
        approveTool: makeChatApproveTool({ confirm: async (prompt) => {
          prompts.push(prompt.command);
          return allow;
        } }, false, sandbox, true, () => ["cp", "python3", "bash"])
      });
      const write = request("file_write", { path: "hello.txt", content: "hello" });
      expect((await buildHandler(false)(write, undefined)).approved).toBe(false);
      // Rebuilding the assembly models the lifecycle used by provider/model changes. Even a new
      // confirmation callback that would allow everything must not see shell retries for this file.
      const restored = buildHandler(true);
      for (const retry of [
        request("shell", { command: "echo hello > hello.txt" }),
        request("shell", { command: "echo hello >| hello.txt" }),
        request("shell", { command: "python3 -c \"open('hello.txt','w').write('hello')\"" }),
        request("shell", { command: "bash -c 'echo hello > hello.txt'" }),
        request("terminal_exec", { command: "cp", args: ["source.txt", "hello.txt"] })
      ]) expect((await restored(retry, undefined)).approved).toBe(false);
      expect(prompts).toEqual(["write hello.txt"]);

      // A fresh explicit review of the FILE is still how the operator reverses the decline.
      expect((await restored(write, undefined)).approved).toBe(true);
      expect(backing).toEqual([]);
      expect((await restored(request("shell", { command: "echo hello > hello.txt" }), undefined)).approved).toBe(true);
      expect(prompts).toEqual(["write hello.txt", "write hello.txt", "echo hello > hello.txt"]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  // Release persona simulation (multi-turn-refine): one declined write of pal.test.js, then a NEW
  // message asking for exactly that file and a run of it — refused ("you already declined a write to
  // this path in this conversation"), and every `node -e` refused with it. A decline now binds the
  // rest of its turn; the operator's next message lifts it and the next attempt PROMPTS again.
  it("a decline binds the rest of its turn; the operator's next message makes the next attempt prompt again", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-chat-consent-turn-"));
    try {
      const sandbox = new LocalSandbox(root);
      const backing: string[] = [];
      const prompts: string[] = [];
      let answer = false;
      const handler = enforceDeclinedWrites({
        workspaceRoot: root, declinedWritePaths: backing,
        approveTool: makeChatApproveTool({ confirm: async (prompt) => {
          prompts.push(prompt.command);
          return answer;
        } }, false, sandbox, true, () => [])
      });
      const write = request("file_write", { path: "pal.test.js", content: "test" });
      const shellWrite = request("shell", { command: "cat > pal.test.js <<'EOF'\ntest\nEOF" });
      const inlineRun = request("shell", { command: "node -e \"require('./pal')\"" });

      // Turn 1: the operator declines the write. Inside the SAME turn, the shell route and an
      // inline payload whose writes cannot be resolved are refused without a prompt.
      expect((await handler(write, undefined)).approved).toBe(false);
      const sameTurnShell = await handler(shellWrite, undefined);
      expect(sameTurnShell.approved).toBe(false);
      expect(sameTurnShell.reason).toMatch(/^Declined earlier in this turn:/u);
      expect(sameTurnShell.reason).toContain("asks for it again in a new message");
      expect((await handler(inlineRun, undefined)).approved).toBe(false);
      expect(prompts).toEqual(["write pal.test.js"]);

      // Turn 2: a new message from the operator. The shell write is no longer refused — it ASKS
      // (and the operator says yes this time); the inline run is back to the ordinary gate too.
      expect(liftDeclinedWritesForNewUserTurn(backing)).toEqual([expect.stringMatching(/pal\.test\.js$/u)]);
      answer = true;
      expect((await handler(shellWrite, undefined)).approved).toBe(true);
      expect(prompts).toEqual(["write pal.test.js", "cat > pal.test.js <<'EOF'\ntest\nEOF"]);
      expect((await handler(inlineRun, undefined)).approved).toBe(true);
      expect(backing).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("after a no to a file asks about the scripts of the project, names the file, and takes no earlier yes for it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-chat-consent-scripts-"));
    try {
      execFileSync("git", ["init", "--quiet", root]);
      await writeFile(path.join(root, "package.json"), '{"scripts":{"test":"echo tested"}}');
      const backing: string[] = [];
      const cards: ChatConfirmRequest[] = [];
      let answer = false;
      const refused: string[] = [];
      const handler = enforceDeclinedWrites({
        workspaceRoot: root, declinedWritePaths: backing,
        onRefused: ({ paths }) => refused.push(...paths),
        approveTool: makeChatApproveTool({ sessionToolApprovals: new SessionToolApprovals(), confirm: async (card) => {
          cards.push(card);
          if (answer && card.grants?.includes("session") === true) void card.onApprovalScope?.("session");
          if (!answer) card.reportDecline?.("denied");
          return answer;
        } }, true, new LocalSandbox(root), false, () => [], undefined, true, () => "default", () => [], () => true)
      });
      const run = (command: string) => handler(request("shell", { command }), undefined);
      expect((await handler(request("edit_file", { path: "package.json", old_string: "echo", new_string: "true" }), undefined)).approved).toBe(false);
      expect(cards).toHaveLength(1);
      answer = true;
      for (const time of [2, 3]) {
        expect((await run("npm test")).approved).toBe(true);
        expect(cards).toHaveLength(time);
        expect(cards.at(-1)).toMatchObject({ grants: [], yes: { because: "it may change package.json too, and you said no to that" } });
      }
      expect(refused).toEqual([]);
      // The refused change in another dress is not even asked about.
      for (const command of ["echo x > package.json", 'echo x > "$PWD/package.json"', "node -e 'require(`fs`).writeFileSync(`package.json`, ``)'", "bash -c 'npm test'", "git checkout -- package.json", "npm test && rm package.json", "npm test -- package.json", "git stash", "npm test && git stash"])
        expect((await run(command)).approved, command).toBe(false);
      expect(cards).toHaveLength(3);
      expect(refused).toHaveLength(9);
      answer = false;
      expect((await run("npm test")).reason).toContain("the operator chose deny");
      expect(cards).toHaveLength(4);
      expect((await run("ls -la")).approved).toBe(true);
      liftDeclinedWritesForNewUserTurn(backing);
      expect((await run("ls")).approved).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("where nobody can answer the refusal stays as it was", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-chat-consent-alone-"));
    try {
      await writeFile(path.join(root, "package.json"), '{"scripts":{"test":"echo tested"}}');
      const handler = enforceDeclinedWrites({
        workspaceRoot: root, declinedWritePaths: [path.join(root, "a.txt")],
        approveTool: makeChatApproveTool({}, false, new LocalSandbox(root), false, () => [])
      });
      const decision = await handler(request("shell", { command: "npm test" }), undefined);
      expect(decision).toMatchObject({ approved: false, reason: expect.stringMatching(/^Declined earlier in this turn:/u) });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(["echo hello > hello.txt", "echo hello >| hello.txt"])("prompts once before a first write: %s", async (command) => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-chat-consent-first-"));
    try {
      const sandbox = new LocalSandbox(root);
      const prompts: string[] = [];
      const handler = enforceDeclinedWrites({
        workspaceRoot: root, declinedWritePaths: [],
        approveTool: makeChatApproveTool({ confirm: async (prompt) => { prompts.push(prompt.command); return true; } }, false, sandbox, true, () => [])
      });
      const decision = await handler(request("shell", { command }), undefined);
      expect(decision.approved).toBe(true);
      expect(prompts).toEqual([command]);
      if (decision.approved) await sandbox.run({ command: "bash", args: ["-c", command] });
      expect(await readFile(path.join(root, "hello.txt"), "utf8")).toBe("hello\n");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  // Review of 56198a2a2 (minor): /mode auto-edit approves edit_file with no prompt, so a path the operator
  // declined on a SHELL-write card could be written one call later by edit_file, unasked. Through the
  // real chat gate: under auto-edit the edit is refused for the rest of the turn; default mode still asks.
  it("under /mode auto-edit, an edit to a path declined this turn is refused instead of auto-approved", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-chat-consent-autoedit-"));
    try {
      const sandbox = new LocalSandbox(root);
      const backing: string[] = [];
      const prompts: string[] = [];
      let mode: "default" | "auto-edit" = "auto-edit";
      const handler = enforceDeclinedWrites({
        workspaceRoot: root, declinedWritePaths: backing,
        permissionMode: () => mode,
        approveTool: makeChatApproveTool({ confirm: async (prompt) => {
          prompts.push(prompt.command);
          return false;
        } }, false, sandbox, true, () => [], undefined, undefined, () => mode)
      });
      const shellWrite = request("shell", { command: "echo hi > notes.txt" });
      const edit = request("edit_file", { path: "notes.txt", old_string: "", new_string: "hi" });
      // The shell write asks (auto-edit still asks for shell) and the operator declines it.
      expect((await handler(shellWrite, undefined)).approved).toBe(false);
      expect(prompts).toEqual(["echo hi > notes.txt"]);
      const routed = await handler(edit, undefined);
      expect(routed.approved).toBe(false);
      expect(routed.reason).toMatch(/^Declined earlier in this turn:/u);
      expect(prompts).toEqual(["echo hi > notes.txt"]);
      // In the default posture the edit PROMPTS (that prompt is how the operator changes their mind).
      mode = "default";
      await handler(edit, undefined);
      expect(prompts.length).toBe(2);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
