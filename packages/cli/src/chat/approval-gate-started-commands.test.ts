/** A rule about a command also holds for that command behind a program that starts it, in the chat and in the programs without its gate. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject, ToolApprovalDecision, ToolApprovalRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { companysWord, withStartedCommands } from "./company-rules.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import type { ChatConfirmRequest } from "./types.js";

let base: string;
let root: string;
const company = (tools: object): void => {
  const file = path.join(base, "managed-settings.json");
  writeFileSync(file, JSON.stringify({ tools }));
  setManagedSettingsSystemPathForTests(file);
};
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-started-")));
  root = path.join(base, "shop");
  mkdirSync(root);
  vi.stubEnv("OMEGA_HOME", path.join(base, "home"));
  setManagedSettingsSystemPathForTests(path.join(base, "none.json"));
});
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** Each of these starts `touch made.txt` on this computer. */
const STARTS_IT = [
  "cmd /c touch made.txt",
  'cmd.exe /d /s /c "touch made.txt"',
  'cmd /c "cd x && touch made.txt"',
  "cmd //c touch made.txt",
  "cmd /ctouch made.txt",
  "start /b touch made.txt",
  'start "a title" touch made.txt',
  "call touch made.txt",
  "winpty touch made.txt",
  "wsl -e touch made.txt",
  "powershell -NoProfile -Command touch made.txt",
  "touch.cmd made.txt",
  "touch.EXE made.txt",
  "'/opt/my tools/touch' made.txt",
  '"C:\\Program Files\\shop\\touch.exe" made.txt',
  "/opt/my\\ tools/touch made.txt",
  "bash -c '\"/opt/my tools/touch\" made.txt'",
  "watch -n 5 touch made.txt",
  "watch 'touch made.txt'",
  "flock /tmp/lock touch made.txt",
  "flock -w 5 /tmp/lock -c 'touch made.txt'",
  "parallel touch {} ::: made.txt",
  "echo 'touch made.txt' | parallel",
  "echo 'touch made.txt' | at now",
  "at now <<< 'touch made.txt'",
  "strace -f -o log touch made.txt",
  "systemd-run --user touch made.txt",
  "arch -x86_64 touch made.txt",
  "xvfb-run -a touch made.txt",
  "bwrap --bind / / --dev /dev touch made.txt",
  "ls | entr -r touch made.txt",
  "uv run touch made.txt",
  "mise x -- touch made.txt",
  "aws-vault exec me -- touch made.txt",
  "dotenv -e .env -- touch made.txt",
  "tmux new-session -d 'touch made.txt'",
  "sudo watch timeout 5 touch made.txt",
  "echo $(watch touch made.txt)",
];
/** These name the command, or look like one that starts it, and do not start it. */
const DOES_NOT = [
  "echo cmd /c touch made.txt",
  "grep 'watch touch made.txt' notes.md",
  "cat touch.cmd",
  "ls '/opt/my tools/touch'",
  "uv pip install touch",
  "tmux ls",
  "watch ls",
  "git commit -m 'watch touch made.txt'",
  "at -l",
];

describe("a rule about a command, for one that another program starts", () => {
  it.each(["deny", "ask"] as const)(
    "holds under tools.%s without the chat's gate",
    async (kind) => {
      company({ [kind]: ["shell:touch *"] });
      const missed: string[] = [];
      for (const command of STARTS_IT)
        for (const call of [
          { toolName: "shell", arguments: { command } },
          { toolName: "terminal.exec", arguments: { cmd: command } },
        ])
          if ((await companysWord(call, { root, env: process.env }))?.decision !== kind)
            missed.push(`${call.toolName}: ${command}`);
      expect(missed).toEqual([]);
    },
  );

  it.each(DOES_NOT)("says nothing about %s", async (command) => {
    company({ deny: ["shell:touch *"] });
    expect(
      await companysWord({ toolName: "shell", arguments: { command } }, { root, env: process.env }),
    ).toBeUndefined();
  });

  it("reads a program that is given its arguments one by one", async () => {
    company({ deny: ["shell:touch *"] });
    for (const args of [
      { command: "watch", args: ["-n", "5", "touch", "made.txt"] },
      { command: "/opt/my tools/touch", args: ["made.txt"] },
    ])
      expect(
        await companysWord(
          { toolName: "terminal_exec", arguments: args },
          { root, env: process.env },
        ),
      ).toMatchObject({ decision: "deny" });
  });

  it("holds each rule about a command where the command stands in a coded form or behind too many others", async () => {
    company({ deny: ["shell:touch *"] });
    for (const command of ["powershell -enc bgBwAG0A", `${"watch ".repeat(200)}ls`])
      expect(
        await companysWord(
          { toolName: "shell", arguments: { command } },
          { root, env: process.env },
        ),
      ).toMatchObject({ decision: "deny" });
  });

  it("changes nothing where no program starts another, and is quick with a long line", () => {
    const commands = { commands: ["ls -la", "npm test"], unread: false };
    expect(withStartedCommands(commands, { command: "ls -la; npm test" })).toBe(commands);
    expect(withStartedCommands(undefined, { command: "watch ls" })).toBeUndefined();
    const line = `watch ${"a b ".repeat(20_000)}`;
    const started = performance.now();
    withStartedCommands({ commands: [line], unread: false }, { command: line });
    withStartedCommands({ commands: ["ls"], unread: false }, { command: "'/a b' ".repeat(20_000) });
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});

describe("the same in the chat", () => {
  async function ask(
    command: string,
    {
      mode = "default",
      profile,
      someone = true,
    }: { mode?: string; profile?: object; someone?: boolean } = {},
  ): Promise<{ decision: ToolApprovalDecision; cards: readonly ChatConfirmRequest[] }> {
    const cards: ChatConfirmRequest[] = [];
    const sandbox = new ReadRootSandbox({
      primaryRoot: root,
      policyOptions: { confineShell: "off" },
    });
    const approve = makeChatApproveTool(
      {
        stdout: { write: () => true },
        stderr: { write: () => true },
        env: {},
        sessionToolApprovals: new SessionToolApprovals(),
        ...(profile === undefined ? {} : { getPermissionProfile: () => profile }),
        ...(someone
          ? { confirm: async (card: ChatConfirmRequest) => (cards.push(card), true) }
          : {}),
      } as never,
      someone,
      sandbox,
      false,
      () => [],
      undefined,
      true,
      () => mode as never,
      () => [],
      () => true,
    );
    const args: JsonObject = { command };
    const request = { id: "r", callId: "c", toolName: "shell", arguments: args, reason: "asks" };
    const decision = await approve(asBuiltInCall(request as unknown as ToolApprovalRequest));
    await sandbox.dispose();
    return { decision, cards };
  }

  it("a company's deny refuses it at every level, and nobody is asked", async () => {
    company({ deny: ["shell:touch *"] });
    for (const mode of ["default", "auto-edit", "full-access"])
      for (const command of ["watch touch made.txt", "cmd /c touch made.txt"]) {
        const { decision, cards } = await ask(command, { mode });
        expect(decision.approved, `${mode}: ${command}`).toBe(false);
        expect(decision.reason).toContain('is denied by managed policy rule "shell:touch *"');
        expect(cards).toEqual([]);
      }
  });

  it("a rule under ask puts the question also with full access, and without one the line runs", async () => {
    expect((await ask("watch ls", { mode: "full-access" })).cards).toEqual([]);
    company({ ask: ["shell:ls*"] });
    expect((await ask("watch ls", { mode: "full-access" })).cards).toHaveLength(1);
  });

  it("the person's own profile refuses it where someone sits there; a script that ran before goes on", async () => {
    const profile = { name: "careful", source: "user", tools: { deny: ["shell:ls*"] } };
    const there = await ask("watch ls", { profile });
    expect(there.decision.approved).toBe(false);
    expect(there.decision.reason).toContain("careful");
    // Alone, the command was refused before, and still is.
    expect(
      (await ask("ls", { profile, someone: false, mode: "full-access" })).decision.approved,
    ).toBe(false);
    expect(
      (await ask("watch ls", { profile, someone: false, mode: "full-access" })).decision.approved,
    ).toBe(true);
  });
});
