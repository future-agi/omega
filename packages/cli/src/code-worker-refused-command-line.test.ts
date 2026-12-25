/** `omega code-worker chat` without --json: one line on stderr says that the command check refused a command. */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOmegaTerminalWorkerProfile } from "@omega/code-worker-adapter";
import type { ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { codeWorkerCommand } from "./code-worker-command.js";

const NOBODY =
  "Nobody can approve a command in `omega code-worker chat`. To let it run, start again with";
const SWITCH = "`--no-command-approval` (then no command rule applies).";
const EITHER = `${NOBODY} \`--profile\` and a worker profile made with \`autoApproveMaxRisk: "high"\`, or with ${SWITCH}`;
const risk = (factor: string) =>
  `a command (risk high exceeds auto-approve max moderate; risk factors: ${factor})`;

describe("omega code-worker chat after a refused command", () => {
  let root = "";
  let work = "";
  let env: NodeJS.ProcessEnv = {};
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "omega-code-worker-line-"));
    work = path.join(root, "work");
    await mkdir(path.join(work, "old"), { recursive: true });
    env = {
      PATH: process.env["PATH"],
      HOME: root,
      OMEGA_HOME: path.join(root, "home"),
      OMEGA_TELEMETRY: "0",
    };
    recordDirectoryTrustDecision({
      workspaceRoot: work,
      decision: "trusted",
      sessionId: "setup",
      env,
    });
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  /** A run whose model asks for each of `lines` and then answers. */
  const chat = async (lines: readonly string[], ...args: string[]) => {
    let turn = 0;
    const provider: ModelProvider = {
      id: "fixture",
      supports: ["text"],
      generate: async () => {
        const cmd = lines[turn];
        turn += 1;
        return cmd === undefined
          ? { content: "All done." }
          : {
              content: "",
              toolCalls: [{ id: `call-${turn}`, name: "terminal.exec", arguments: { cmd } }],
            };
      },
    };
    let stdout = "";
    let stderr = "";
    const code = await codeWorkerCommand(
      ["chat", "--task", "clean up", "--sandbox-root", work, "--minimal", ...args],
      {
        provider,
        env,
        cwd: work,
        stdout: { write: (text: string) => ((stdout += text), true) },
        stderr: { write: (text: string) => ((stderr += text), true) },
      },
    );
    return { code, stdout, stderr };
  };
  const profile = async (policy: Record<string, unknown>): Promise<string[]> => {
    const file = path.join(root, "profile.json");
    const made = createOmegaTerminalWorkerProfile({
      command: "omega",
      generatedAt: "2026-12-24T00:00:00.000Z",
      commandApprovalPolicy: policy,
    });
    await writeFile(file, JSON.stringify(made));
    return ["--profile", file];
  };

  it.each([
    ["git clean -fd", "git_destructive_local"],
    ["git reset --hard", "git_destructive_local"],
    ["git checkout .", "git_destructive_local"],
    ["rm --recursive old", "recursive_remove"],
  ])(
    "gives the reason and both ways out, and leaves stdout and the exit code: %s",
    async (line, factor) => {
      const { code, stdout, stderr } = await chat([line]);
      expect(stderr).toBe(`Refused: ${risk(factor)}. ${EITHER}\n`);
      expect(stdout.replace(/(run|trace)[_-][\w-]+/gu, "$1").split("\n")).toEqual([
        "Omega code-worker chat: run",
        `Sandbox: ${work}`,
        "Tools: 1",
        "Trace: trace",
        "",
        "All done.",
        "",
      ]);
      expect(code).toBe(0);
      expect(existsSync(path.join(work, "old"))).toBe(true);
    },
  );

  it.each(["medium", "High", 2])(
    "a profile whose risk limit is %j: named once on stderr, and a moderate line is refused",
    async (value) => {
      const args = await profile({ autoApproveMaxRisk: value });
      const notice = `omega code-worker: commandApprovalPolicy.autoApproveMaxRisk in ${args[1]} is ${JSON.stringify(value)}, which is no risk level, so the strictest one counts: "low". Make the profile again with "low", "moderate", "high" or "critical".\n`;
      const refused = await chat(["curl --version", "rm --recursive old"], ...args);
      expect(refused.stderr.startsWith(notice)).toBe(true);
      expect(refused.stderr.split(notice)).toHaveLength(2);
      expect(refused.stderr).toContain(
        "Refused: a command (risk moderate exceeds auto-approve max low; risk factors: network_fetch) and 1 more command.",
      );
      expect(existsSync(path.join(work, "old"))).toBe(true);
      const script = await chat(["echo hi"], "--json", ...args);
      expect(script.stderr).toBe(notice);
      expect(JSON.parse(script.stdout)).toBeTypeOf("object");
      const low = await profile({ autoApproveMaxRisk: "low" });
      expect((await chat(["echo hi"], ...low)).stderr).toBe("");
    },
  );

  it("says nothing without a refusal, with --json, or when no command rule applies", async () => {
    expect((await chat(["echo hi"])).stderr).toBe("");
    const { stdout, stderr } = await chat(["git clean -fd"], "--json");
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toMatchObject({ status: "succeeded", content: "All done." });
    expect((await chat(["rm --recursive old"], "--no-command-approval")).stderr).toBe("");
  });

  it("gives the reason of the first of several and counts each other one once", async () => {
    const two = await chat(["git reset --hard", "echo hi", "git clean -fd", "git reset --hard"]);
    expect(two.stderr).toBe(
      `Refused: ${risk("git_destructive_local")} and 1 more command. ${EITHER}\n`,
    );
    // The higher limit does not let `git push` run, so it is not a way out for all three.
    const three = await chat(["git reset --hard", "git clean -fd", "git push"]);
    expect(three.stderr).toBe(
      `Refused: ${risk("git_destructive_local")} and 2 more commands. ${NOBODY} ${SWITCH}\n`,
    );
  });

  it("names only the way out that works where a rule or the default stopped it", async () => {
    expect((await chat(["rm -rf old"])).stderr).toBe(
      `Refused: rm … (matched require-approval rule; risk factors: recursive_force_remove, recursive_remove). ${NOBODY} ${SWITCH}\n`,
    );
    const denied = await chat(["git status"], ...(await profile({ deny: ["git"] })));
    expect(denied.stderr).toBe(`Refused: git … (matched deny rule). ${NOBODY} ${SWITCH}\n`);
    const byDefault = await profile({ allow: ["ls"], defaultDecision: "denied" });
    expect((await chat(["echo hi"], ...byDefault)).stderr).toBe(
      `Refused: a command (no allow rule matched). ${NOBODY} ${SWITCH}\n`,
    );
  });

  it.each([
    ["mysql", "mysql -u me -pswordfish shop > out.txt", "mysql", "the line writes to a file"],
    [
      "npm test",
      "npm.cmd test",
      "npm.cmd",
      "an allow rule covers a program only under the name it is written with",
    ],
  ])(
    "names the program and says why where an allow rule %s does not cover the line",
    async (rule, line, program, why) => {
      const { stderr } = await chat(
        [line],
        ...(await profile({ allow: [rule], defaultDecision: "denied" })),
      );
      expect(stderr).toBe(
        `Refused: ${program} … (no allow rule matched; ${why}). ${NOBODY} ${SWITCH}\n`,
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "names no profile where the line is too long to be checked",
    async () => {
      const { stderr } = await chat([`${"env ".repeat(4_000)}true`]);
      expect(stderr).toBe(
        `Refused: a command (the command is too large or too deeply chained to grade). ${NOBODY} ${SWITCH}\n`,
      );
    },
  );

  it("says that a command was not read to its end", async () => {
    const { stderr } = await chat(["echo $((1 + (2)\nls --password=swordfish"]);
    expect(stderr).toBe(
      `Refused: a command (the command is nested too deeply, or has a part whose end is not certain; risk factors: nested_too_deep). ${NOBODY} ${SWITCH}\n`,
    );
  });

  it("says that a script in a command was not read to its end", async () => {
    const { stderr } = await chat(['bash -c "echo \'$HOME --password=swordfish"']);
    expect(stderr).toBe(
      `Refused: a command (a script in the line could not be read to its end). ${NOBODY} ${SWITCH}\n`,
    );
  });

  it("prints the line for a very long command", async () => {
    const { stderr } = await chat([`${"env ".repeat(4_000)}git clean -fd`]);
    expect(stderr).toMatch(
      /^Refused: a command \(the command is too large or too deeply chained to grade[a-z_;:, ]*\)\. Nobody [^\n]+\n$/u,
    );
  });
});
