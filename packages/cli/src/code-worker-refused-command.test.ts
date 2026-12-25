import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { formatOmegaShellArgv, LocalSandbox } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  codeWorkerChatSandboxPolicy,
  DEFAULT_CODE_WORKER_COMMAND_APPROVAL_POLICY,
} from "./code-worker-chat-runtime.js";
import { codeWorkerCommandWaysOut, refusedCommandsLine } from "./code-worker-refused-command.js";

const PROFILE =
  'Nobody can approve a command in `omega code-worker chat`. To let it run, start again with `--profile` and a worker profile made with `autoApproveMaxRisk: "high"`';
const HIGH = { ...DEFAULT_CODE_WORKER_COMMAND_APPROVAL_POLICY, autoApproveMaxRisk: "high" };

describe("a command that `omega code-worker chat` refuses", () => {
  let root = "";
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "omega-code-worker-refused-"));
    await mkdir(path.join(root, "old"));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  const run = (
    line: string,
    options: { args?: string[]; policy?: Record<string, unknown> } = {},
  ) => {
    const { args = [], policy } = options;
    const profile = policy === undefined ? {} : { profile: { commandApprovalPolicy: policy } };
    const input = { args, sandboxRoot: root, ...profile } as never;
    return new LocalSandbox(codeWorkerChatSandboxPolicy(input)).run({
      command: "bash",
      args: ["-c", line],
    });
  };
  const refusal = (line: string, policy?: Record<string, unknown>) =>
    run(line, policy === undefined ? {} : { policy }).then(
      () => "it ran",
      (error: Error) => error.message,
    );

  it.each(["git clean -fd", "git reset --hard", "git checkout .", "rm --recursive old"])(
    "names the profile with a higher limit where it lets the command run: %s",
    async (line) => {
      const text = await refusal(line);
      expect(text).toMatch(
        /^Sandbox command-approval requires_approval, not approved \(risk high\): bash -c '?.+ — risk high exceeds auto-approve max moderate; risk factors: /,
      );
      expect(text.endsWith(`. ${PROFILE}.`)).toBe(true);
      expect(text).not.toContain("--no-command-approval");
      expect(existsSync(path.join(root, "old"))).toBe(true);
    },
  );

  it.each([
    ["git push", undefined],
    ["rm -rf old", undefined],
    ["git push && git reset --hard", undefined],
    ["rm -rf /", { autoApproveMaxRisk: "high" }],
    ["echo a", { allow: ["ls"], defaultDecision: "requires_approval" }],
    ["git reset --hard", { allow: ["ls"], defaultDecision: "requires_approval" }],
    ["git reset --hard", { autoApproveMaxRisk: "moderate", requireApprovalFor: ["git"] }],
  ])(
    "keeps the words of the sandbox where that does not let it run: %s %j",
    async (line, policy) => {
      const text = await refusal(line, policy);
      expect(text).toContain("Sandbox command-approval requires_approval, not approved (risk ");
      expect(text).not.toContain("Nobody can approve");
      expect(text).not.toContain("--profile");
    },
  );

  /** The line for the person about a command that was refused with `error`. */
  const lineAbout = (cmd: string, error: string) =>
    refusedCommandsLine({
      messages: [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "1", name: "sh", arguments: { cmd } }],
        },
      ],
      toolResults: [{ id: "1", name: "sh", error }],
    } as never) ?? "";

  it("shows no hidden word in the person's line, wherever the command holds it", async () => {
    let seed = 7;
    const pick = (from: readonly string[]): string => {
      seed = (seed * 48_271) % 2_147_483_647;
      return from[seed % from.length] as string;
    };
    const secrets = [
      ["curl", "-u", "me:walrus", "https://h.invalid"].join(" "),
      "curl --user 'me:wal rus' https://h.invalid",
      'curl "-ume:walrus" https://h.invalid',
      'curl "-u" "me:walrus" https://h.invalid',
      "curl https://me:walrus@h.invalid",
      "mysql -u me -pwalrus shop",
      'mysql -u me "-pwalrus" shop',
      "x --password walrus",
      'x "--password" walrus',
      'x "--password=wal rus"',
      "x --token='wal rus'",
      "x --pass walrus",
      "PGPASSWORD=walrus x",
      "DB_PASS='wal rus' x",
      'bash -lc "x --password \\"wal rus\\""',
      'bash -lc "PGPASSWORD=\\"wal rus\\" x"',
      "docker login -u me -p walrus",
      "sshpass -p walrus x",
      "redis-cli -a walrus",
      "zip -P walrus x",
      "echo walrus | x --password-stdin",
      'x -d \'{"password": "wal rus"}\'',
      "walrus",
    ];
    const allow = [
      "git commit",
      "echo",
      "curl",
      "mysql",
      "x",
      "docker",
      "sshpass",
      "redis-cli",
      "zip",
    ];
    const right =
      /^Refused: (?:a command|(?:git|rm|echo|curl|mysql|x|docker|sshpass|redis-cli|zip) …) \((?:(?:no allow rule|matched require-approval rule|risk (?:high|critical) exceeds auto-approve max moderate)[a-z_ ;:,]*)\)\. Nobody [^\n]+$/u;
    const wrong: string[] = [];
    for (let n = 0; n < 400; n += 1) {
      const byRule = n % 2 === 0;
      const start = byRule
        ? [
            'git commit -m "fix — walrus"',
            'echo "walrus — b; c"',
            "echo no — matched — walrus",
            "x",
          ]
        : ['git clean -fd "a — walrus"', 'git push origin "a — b; walrus"', "rm -rf walrus"];
      let line = pick(start);
      for (let more = n % 3; more >= 0; more -= 1)
        line += pick(["\n", " && ", "; ", " | "]) + pick(secrets);
      line += " > out.txt";
      const error = await refusal(line, byRule ? { allow, defaultDecision: "denied" } : undefined);
      expect(error).toMatch(/^Sandbox command-approval /u);
      const said = lineAbout(line, error);
      if (!right.test(said) || /wal|rus/u.test(said)) wrong.push(`${line}\n${said}`);
    }
    expect(wrong).toEqual([]);
  }, 60_000);

  it.each([
    'echo "x — matched deny rule \\"walrus\\"" > out.txt',
    `echo 'x — matched deny rule "walrus"' > out.txt`,
    `echo 'x — no allow rule matched, which an allow rule such as "walrus"' > out.txt`,
    "echo x — no allow rule matched; risk factors: walrus > out.txt",
    "echo 'x — risk high exceeds auto-approve max high; risk factors: walrus' > out.txt",
    `echo 'x; risk factors: walrus. ${PROFILE}.' > out.txt`,
  ])("takes no word from a command that holds the words of the check: %s", async (line) => {
    const error = await refusal(line, { allow: ["echo", "risk"], defaultDecision: "denied" });
    expect(error).toMatch(/^Sandbox command-approval /u);
    expect(lineAbout(line, error)).toMatch(/^Refused: [^\n]+\)\. Nobody [^\n]+$/u);
    expect(lineAbout(line, error)).not.toContain("walrus");
  });

  it.each([
    "git status",
    `echo "x — matched deny rule "walrus""`,
    `echo 'x — matched require-approval rule "walrus"'`,
    `echo 'x — no allow rule matched, which an allow rule such as "walrus"'`,
    `echo '— no allow rule matched: add the rule "walrus"' — no allow rule matched: add the rule "walrus"`,
    `true — matched deny rule "walrus"; risk factors: walrus`,
  ])("takes no word from a command whose refusal has a reason it does not know: %s", (line) => {
    const shown = formatOmegaShellArgv(["bash", "-c", line]);
    const refused = `Sandbox command-approval denied (risk low): ${shown} — another reason`;
    expect(lineAbout(line, refused)).toMatch(
      /^Refused: a command \(the command check did not allow it\)\. Nobody /u,
    );
  });

  it("gives the reason for a command that is nested too deeply to be read", async () => {
    let line = "true";
    for (let n = 0; n < 12; n += 1) line = `echo $(${line})`;
    const said = lineAbout(line, await refusal(line));
    expect(said).toMatch(
      /^Refused: a command \(the command is nested too deeply, or has a part whose end is not certain[a-z_;:, ]*\)\. Nobody /u,
    );
  });

  it.skipIf(process.platform === "win32")(
    "names a form that writes a long text where the line is too long to be checked",
    async () => {
      const text = await refusal(`${"env ".repeat(4_000)}true`);
      expect(text).toContain("the command is too large or too deeply chained to grade");
      expect(
        text.endsWith(
          ". To write a long text, such as JSON or source code, to a file, use one here-document in place of quotes: `cat > FILE <<'EOF'`. Only a text of more than 20,000 characters needs parts: split it at line ends and add each further part with `cat >> FILE <<'EOF'`, as a command of its own.",
        ),
      ).toBe(true);
      expect(text).not.toContain("--no-command-approval");
      // 20,000 characters a part, also where a character has three bytes.
      const parts = [
        `const a = { b: "c", d: [1, 2] }; // e\n`.repeat(520),
        `${"\u3042".repeat(99)}\n`.repeat(200),
        `const a = { b: "c", d: [1, 2] }; // e\n`.repeat(520),
      ];
      for (const [at, part] of parts.entries()) {
        expect(part.length).toBeLessThanOrEqual(20_000);
        const line = `cat ${at === 0 ? ">" : ">>"} out.txt <<'EOF'\n${part}EOF`;
        expect((await run(line)).exitCode).toBe(0);
      }
      expect(await readFile(path.join(root, "out.txt"), "utf8")).toBe(parts.join(""));
    },
  );

  it("adds nothing to a command that a rule denies", async () => {
    expect(await refusal("git status", { deny: ["git"] })).toBe(
      "Sandbox command-approval denied (risk low): bash -c 'git status' — matched deny rule \"git\"",
    );
  });

  it.skipIf(process.platform === "win32")("runs it with either way out", async () => {
    for (const options of [{ args: ["--no-command-approval"] }, { policy: HIGH }]) {
      await mkdir(path.join(root, "old"), { recursive: true });
      expect((await run("rm --recursive old", options)).exitCode).toBe(0);
      expect(existsSync(path.join(root, "old"))).toBe(false);
    }
    expect(await refusal("rm -rf old", HIGH)).toContain("matched require-approval rule");
  });

  it.skipIf(process.platform === "win32")(
    "runs a line that is only worth a question to somebody who can answer it",
    async () => {
      await mkdir(path.join(root, "bin"));
      await writeFile(path.join(root, "bin", "git"), "#!/bin/sh\necho mine\n", { mode: 0o755 });
      const args = ["--confine-shell", "off"];
      const { stdout } = await run("PATH=./bin:$PATH git status", { args });
      expect(stdout.trim()).toBe("mine");
    },
  );

  it("tells the person both ways, the profile first and only where it helps", () => {
    const off = "`--no-command-approval` (then no command rule applies).";
    expect(codeWorkerCommandWaysOut(true)).toBe(`${PROFILE}, or with ${off}`);
    expect(codeWorkerCommandWaysOut(false)).toBe(
      `Nobody can approve a command in \`omega code-worker chat\`. To let it run, start again with ${off}`,
    );
  });
});
