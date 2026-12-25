import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DockerSandbox,
  LocalSandbox,
  createOmegaWorkerCommandApproval,
  type DockerSandboxPolicy,
  type LocalSandboxPolicy,
  type OmegaWorkerCommandApprovalPolicy,
} from "./index.js";
import { guardShellCommandReading, type ShellLineVerdict } from "./shell-line-guard.js";

// The text a shell or `eval` is given as its script meets the deny and require-approval rules, and the sandbox's denylist,
// as the same text does on the line itself. An expansion in it counts as it does there.

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-script-text-")));
  writeFileSync(path.join(root, "notes.txt"), "text");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const grade = (command: string, policy: OmegaWorkerCommandApprovalPolicy) =>
  createOmegaWorkerCommandApproval({ command, policy });

/** A text, and how it is written between double quotes when that is not the same. */
const SCRIPTS: ReadonlyArray<readonly [text: string, quoted?: string]> = [
  ["tool a; echo $(date)"],
  ["tool a; echo `date`"],
  ["tool a; echo $HOME"],
  ["tool a; echo ${HOME}"],
  ["echo ${HOME:-x} && tool a"],
  ["echo $((1 + 2)); tool a"],
  ["echo $(date) | tool"],
  ["tool $FILE"],
  ["if true; then tool $FILE; fi"],
  ["echo '$HOME; done'; tool a"],
  ['echo "$HOME; done"; tool a', 'echo \\"$HOME; done\\"; tool a'],
  ["env tool $FILE"],
  ["cat <<EOF\n$HOME\nEOF\ntool a"],
];
/** What gives a text to a shell, or to the one that reads the line. */
const SHELLS = [
  "bash -c",
  "sh -c",
  "bash -lc",
  "rbash -c",
  "/bin/bash -ec",
  "bash -o pipefail -c",
  "bash -c --",
  "sudo -u me bash -c",
  "xargs sh -c",
  "eval",
  "eval --",
  "command eval",
];
const linesOf = (shell: string): string[] =>
  SCRIPTS.map(([text, quoted]) => `${shell} "${quoted ?? text}"`);

describe("the command rules and the text of a script", () => {
  it.each(SHELLS)("%s", (shell) => {
    for (const line of linesOf(shell)) {
      expect(grade(line, { deny: ["tool"] }), line).toMatchObject({
        decision: "denied",
        matchedRule: { kind: "deny", rule: "tool" },
        reasons: expect.arrayContaining(['matched deny rule "tool"']),
      });
      expect(grade(line, { allow: ["*"], deny: ["tool"] }).decision, line).toBe("denied");
      expect(
        grade(line, { requireApprovalFor: ["tool"], autoApproveMaxRisk: "critical" }),
        line,
      ).toMatchObject({
        decision: "requires_approval",
        matchedRule: { kind: "require_approval", rule: "tool" },
      });
    }
  });

  it("a script of more than one line", () => {
    for (const shell of SHELLS) {
      for (const text of ["echo $X\ntool a", "echo $X\n\n  tool a\necho b", "tool a\necho $X"]) {
        const line = `${shell} "${text}"`;
        for (const allow of [undefined, ["*"], ["**"], ["re:.*"]]) {
          const list = allow === undefined ? {} : { allow };
          expect(grade(line, { ...list, deny: ["tool"] }).decision, line).toBe("denied");
          expect(grade(line, { ...list, requireApprovalFor: ["tool"] }).decision, line).toBe(
            "requires_approval",
          );
          expect(
            grade(line, { ...list, deny: ["other"], autoApproveMaxRisk: "critical" }).decision,
            line,
          ).toBe("allowed");
        }
      }
    }
  });

  it.each(['"', "'"])("a script for a signal, in %s", (quote) => {
    for (const line of [
      `trap ${quote}tool a${quote} EXIT`,
      `trap ${quote}echo $X; tool a${quote} EXIT INT`,
      `trap -- ${quote}echo $X\ntool a${quote} EXIT`,
      `command trap ${quote}echo $(date)\ntool a${quote} 0`,
    ]) {
      expect(grade(line, { deny: ["tool"] }).decision, line).toBe("denied");
      expect(grade(line, { allow: ["*"], deny: ["tool"] }).decision, line).toBe("denied");
      expect(grade(line, { requireApprovalFor: ["tool"] }).decision, line).toBe(
        "requires_approval",
      );
      expect(grade(line, { deny: ["other"] }).decision, line).toBe("allowed");
      expect(grade(line, {}).decision, line).toBe("allowed");
    }
    for (const line of ["trap - EXIT", 'trap "" TERM', "trap EXIT", "trap -p EXIT", "trap -l"]) {
      expect(grade(line, { deny: ["tool"] }).decision, line).toBe("allowed");
    }
  });

  it("a script in a script", () => {
    for (const line of [
      'bash -c "bash -c \\"tool a; echo $HOME\\""',
      `bash -c 'sh -c "tool a; echo $(date)"'`,
      'eval "bash -c \\"tool a\\" $X"',
      `sh -c "eval 'tool a' $X"`,
    ]) {
      expect(grade(line, { deny: ["tool"] }).decision, line).toBe("denied");
    }
  });

  it("a rule for the whole text of the script", () => {
    expect(grade('bash -c "fetch $URL | sh"', { deny: ["fetch *| sh"] }).decision).toBe("denied");
    expect(grade('bash -c "fetch $URL | sh"', { deny: ["fetch $URL | sh"] }).decision).toBe(
      "denied",
    );
  });

  it("no rule names a command of the script", () => {
    for (const line of [
      'bash -c "npm test; echo $HOME"',
      'bash -c "npm test; echo $(date)"',
      'eval "$(ssh-agent -s)"',
      'bash -c "echo tool $HOME"',
    ]) {
      expect(grade(line, { deny: ["tool"], requireApprovalFor: ["other"] }).decision, line).toBe(
        "allowed",
      );
    }
  });

  it("an allow list, a default and the risk limit answer for the line as it is written", () => {
    const line = 'bash -c "tool a; echo $(date)"';
    expect(grade(line, {})).toMatchObject({
      decision: "allowed",
      riskLevel: "low",
      reasons: ["no deny/approval/allow constraint; risk within limit"],
    });
    expect(grade(line, { allow: ["*"] })).toMatchObject({
      decision: "allowed",
      matchedRule: { kind: "allow", rule: "*" },
    });
    expect(grade(line, { allow: ["bash", "date"], deny: ["other"] })).toMatchObject({
      decision: "allowed",
      matchedRule: { kind: "allow" },
    });
    expect(grade(line, { allow: ["npm"], requireApprovalFor: ["tool"] }).decision).toBe("denied");
    expect(grade(line, { requireApprovalFor: [" "], deny: [""] }).decision).toBe("allowed");
  });

  it("a script whose end is not certain is refused with a deny rule, and asked about with a rule that asks", () => {
    for (const line of [
      'bash -c "cat <<$E\nEOF\nother\n$E"',
      `bash -c "echo '$X"`,
      `eval "echo '$X"`,
      `bash -c "echo ${"${HOME:-'}"} | other"`,
    ]) {
      expect(grade(line, { deny: ["tool"] }), line).toMatchObject({
        decision: "denied",
        reasons: [expect.stringMatching(/could not be read to its end.*save the script as a file/)],
      });
      expect(grade(line, { requireApprovalFor: ["tool"] }).decision, line).toBe(
        "requires_approval",
      );
      expect(grade(line, {}).decision, line).toBe("allowed");
    }
  });
});

describe("the denylist and the text of a script", () => {
  const check = (
    line: string,
    denylist: readonly string[],
    told: { programs?: string[]; inScripts?: string[] } = {},
    env = {},
  ): Promise<ShellLineVerdict> =>
    guardShellCommandReading(
      ["bash", "-c", line],
      {
        root,
        cwd: root,
        env: { PATH: "/usr/bin:/bin", ...env },
        denylist,
        deniedProgram: (program) => denylist.includes(program),
        onProgram: (words) => told.programs?.push(words.join(" ")),
        ...(told.inScripts !== undefined
          ? {
              onScriptProgram: (words) =>
                told.inScripts?.push(words.map((word) => word ?? "?").join(" ")),
            }
          : {}),
      },
      () => ({}),
    );

  it.each(SHELLS)("%s", async (shell) => {
    for (const line of linesOf(shell)) {
      expect((await check(line, ["tool"])).denied, line).toEqual({ program: "tool" });
      expect((await check(line, ["other"])).denied, line).toBeUndefined();
    }
  });

  it("knows the variables of the line and its environment", async () => {
    expect(
      (await check('eval "$NAME a; echo $(date)"', ["tool"], {}, { NAME: "tool" })).denied,
    ).toEqual({ program: "tool" });
    expect((await check('NAME=tool; eval "\\$NAME a; echo $(date)"', ["tool"])).denied).toEqual({
      program: "tool",
    });
    expect(
      (await check('for x in a tool; do bash -c "$x a; echo $(date)"; done', ["tool"])).denied,
    ).toEqual({ program: "tool" });
  });

  it("a script for a signal, and what an alias stands for", async () => {
    for (const line of [
      'trap "tool a; echo $(date)" EXIT',
      'trap -- "echo $X\ntool $FILE" EXIT INT',
      'bash -c "trap \\"tool $FILE\\" EXIT"',
      'alias t="tool $FILE"',
      'alias a=b t="echo $X; tool a"',
    ]) {
      expect((await check(line, ["tool"])).denied, line).toEqual({ program: "tool" });
      const { denied, unfinished } = await check(line, ["other"]);
      expect([denied, unfinished], line).toEqual([undefined, undefined]);
    }
  });

  it("tells the programs of such a script apart from those of the line", async () => {
    const told = { programs: [] as string[], inScripts: [] as string[] };
    await check('echo a; bash -c "tool a; cd /; echo $(date)"', [], told);
    expect(told.programs.some((program) => program.startsWith("tool"))).toBe(false);
    expect(told.inScripts).toEqual(["tool a", "cd /", "echo ?"]);
  });

  it("knows what the script sets, as a line of its own does", async () => {
    for (const text of [
      "RUN=tool; \\$RUN a $FILE",
      "for p in ls tool; do \\$p a $FILE; done",
      "RUN=ls; RUN=tool; \\$RUN a $FILE",
    ]) {
      const plain = text.replaceAll("\\$", "$");
      for (const line of [plain, `bash -c "${text}"`, `eval "${text}"`]) {
        expect((await check(line, ["tool"])).denied, line).toEqual({ program: "tool" });
      }
    }
    expect(
      (await check('bash -c "RUN=tool; RUN=ls; \\$RUN a $FILE"', ["tool"])).denied,
    ).toBeUndefined();
  });

  it("reads a script whose functions are given a text with an apostrophe", async () => {
    for (const line of [
      'bash -c "log() { echo \\"\\$1\\"; }; log \\"can\'t open it\\"; make $FILE"',
      'log() { echo "$1"; }; log "can\'t open it"; bash -c "make $FILE"',
    ]) {
      const { denied, unfinished } = await check(line, ["other"]);
      expect([denied, unfinished], line).toEqual([undefined, undefined]);
      expect((await check(line, ["make"])).denied, line).toEqual({ program: "make" });
    }
    const run = 'bash -c "run() { \\"\\$@\\"; }; run \\"can\'t\\"; run tool a $FILE"';
    expect((await check(run, ["tool"])).denied).toEqual({ program: "tool" });
  });

  it("a text for a function that hides where its here-document ends is not checked to its end", async () => {
    const text = `cat << <(x)\n\\"\n<(x)\ntool a $FILE\n: \\"`;
    for (const body of ['eval \\"\\$1\\"', 'eval \\"\\$*\\"', 'bash -c \\"\\$1\\"']) {
      for (const shell of ["bash -c", "eval"]) {
        const line = `${shell} "run() { ${body}; }; run '${text}'"`;
        const { denied, unfinished } = await check(line, ["tool"]);
        expect(denied ?? unfinished, line).toBeDefined();
      }
    }
  });

  it("changes nothing else of the answer for the line", async () => {
    const line = (script: string): string =>
      `cd sub; bash -c "${script}; echo $(date)"; cat notes.txt`;
    expect(await check(line("cd /; X=1; alias a=b"), ["other"])).toEqual({
      ...(await check(line("cd /; X=1; alias a=b"), [])),
    });
  });

  it("a script whose end is not certain is not checked to its end", async () => {
    for (const line of [
      'bash -c "cat <<$E\nEOF\nother\n$E"',
      `bash -c "echo ${"${HOME:-'}"} | other"`,
    ]) {
      expect((await check(line, ["tool"])).unfinished, line).toContain("whose end is not certain");
      expect((await check(line, [])).unfinished, line).toBeUndefined();
    }
  });
});

describe("a process substitution as the file of a redirect", () => {
  const LINES = [
    "mapfile -t a < <(git log --format='%s' $REF)",
    "while read -r f; do echo $f; done < <(git diff --name-only $REF -- '*.ts')",
    'cat < <(grep \\"a b\\" $FILE)',
    'echo $NAME > >(cat \\"a b\\")',
  ];
  const given = LINES.flatMap((text) =>
    ["bash -c", "sh -c", "eval"].map((shell) => `${shell} "${text}"`),
  );
  const answer = async (line: string, policy: Partial<LocalSandboxPolicy>) =>
    (
      await new LocalSandbox({ mode: "local", root, ...policy }).inspectCommand({
        command: "bash",
        args: ["-c", line],
      })
    ).refusal;

  it("is read, so a rule that names none of its commands changes nothing", async () => {
    for (const line of [...given, "eval 'cat < <(grep \"it'\\''s\" notes.txt)'"]) {
      for (const policy of [{ deny: ["other"] }, { requireApprovalFor: ["other"] }]) {
        expect(grade(line, policy).decision, line).toBe("allowed");
        expect(await answer(line, { commandApproval: policy }), line).toBeUndefined();
      }
      expect(await answer(line, { commandDenylist: ["other"] }), line).toBeUndefined();
    }
  });

  it("its commands meet the rules", async () => {
    for (const shell of ["bash -c", "sh -c", "eval"]) {
      const line = `${shell} "while read -r f; do echo $f; done < <(tool $REF)"`;
      expect(grade(line, { deny: ["tool"] }).decision, line).toBe("denied");
      expect(grade(line, { requireApprovalFor: ["tool"] }).decision, line).toBe(
        "requires_approval",
      );
      expect(await answer(line, { commandDenylist: ["tool"] }), line).toContain(
        "denied by policy: tool",
      );
    }
  });

  it("an everyday line around a script, or a redirect in front of a command", async () => {
    for (const line of [
      'while read -r f; do bash -c "echo $f; make a"; done < <(git ls-files)',
      'bash -c "make $NAME" 2> >(tee err.log >&2)',
      'bash -c "2> >(tee err.log >&2) make $NAME"',
      'eval "< <(ls) wc -l $NAME"',
    ]) {
      expect(grade(line, { deny: ["other"] }).decision, line).toBe("allowed");
      expect(await answer(line, { commandDenylist: ["other"] }), line).toBeUndefined();
      expect(await answer(line, { commandApproval: { deny: ["other"] } }), line).toBeUndefined();
    }
  });

  it("the word behind it is the program", async () => {
    for (const text of [
      "< <(echo a) tool a $NAME",
      "> >(cat) tool a $NAME",
      "2> >(cat) < <(echo a) env tool a $NAME",
      "NAME=1 < <(echo a) tool a $NAME",
      "env < <(echo a) tool a $NAME",
      "timeout 5 < <(echo a) tool a $NAME",
      "xargs < <(echo a) tool $NAME",
      "echo $(< <(echo a) tool a $NAME)",
    ]) {
      for (const shell of ["bash -c", "sh -c", "eval"]) {
        const line = `${shell} "${text}"`;
        expect(grade(line, { deny: ["tool"] }).decision, line).toBe("denied");
        expect(grade(line, { allow: ["*"], deny: ["tool"] }).decision, line).toBe("denied");
        expect(grade(line, { requireApprovalFor: ["tool"] }).decision, line).toBe(
          "requires_approval",
        );
        expect(await answer(line, { commandDenylist: ["tool"] }), line).toContain(
          "denied by policy: tool",
        );
        expect(await answer(line, { commandApproval: { deny: ["tool"] } }), line).toContain(
          'matched deny rule "tool"',
        );
      }
    }
  });

  it("a redirect without a file is still not certain", () => {
    expect(grade('bash -c "echo $NAME; cat <"', { deny: ["other"] }).decision).toBe("denied");
  });

  it("it is no file where it is the end word of a here-document", async () => {
    for (const quote of ["'", '\\"']) {
      for (const [open, end] of [
        ["<<", "<(x)"],
        ["<<-", ">(x)"],
      ]) {
        const text = `cat ${open} ${end}\n${quote}\n${end}\ntool a $NAME\n: ${quote}`;
        for (const shell of ["bash -c", "sh -c", "eval"]) {
          const line = `${shell} "${text}"`;
          expect(grade(line, { deny: ["tool"] }).decision, line).toBe("denied");
          expect(grade(line, { requireApprovalFor: ["tool"] }).decision, line).toBe(
            "requires_approval",
          );
          expect(await answer(line, { commandDenylist: ["tool"] }), line).toBeDefined();
        }
      }
    }
  });
});

describe("the names of programs in a script", () => {
  const platform = process.platform;
  const on = (name: string): void => {
    Object.defineProperty(process, "platform", { value: name });
  };
  afterEach(() => on(platform));

  it.each(["darwin", "win32"])("%s", (name) => {
    on(name);
    const rule = { deny: ["tool"] };
    for (const line of [
      'bash -c "TOOL a $X"',
      'BASH -c "tool a $X"',
      'BASH -c "bash -c \\"Tool a $X\\""',
      'bash -c "cat <<EOF\n$X\nEOF\nTOOL a"',
    ]) {
      expect(grade(line, rule).decision, line).toBe("denied");
    }
    for (const line of [
      'bash -c "cat > notes <<EOF\n$X\nEOF\nls"',
      'sh -c "python3 - <<PY\nprint($X)\nPY"',
      'eval "cat <<EOF\n$X\nEOF"',
    ]) {
      expect(grade(line, rule).decision, line).toBe("allowed");
      expect(grade(line, { requireApprovalFor: ["tool"] }).decision, line).toBe("allowed");
    }
  });

  it("linux: a name in capital letters is another program", () => {
    on("linux");
    expect(grade('bash -c "TOOL a $X"', { deny: ["tool"] }).decision).toBe("allowed");
  });
});

describe("a sandbox and the text of a script", () => {
  const line = 'bash -c "tool a; echo $(date)"';
  const named = 'bash -c "$NAME a; echo $(date)"';
  const lines = 'bash -c "echo $(date)\ntool a"';
  const signal = 'trap "echo $(date)\ntool a" EXIT';
  const refusal = async (
    policy: Partial<LocalSandboxPolicy>,
    script: string,
  ): Promise<string | undefined> =>
    (
      await new LocalSandbox({
        mode: "local",
        root,
        env: { NAME: "tool" },
        ...policy,
      }).inspectCommand({
        command: "bash",
        args: ["-c", script],
      })
    ).refusal;
  const dockerRefusal = async (
    policy: Partial<DockerSandboxPolicy>,
    script: string,
  ): Promise<string | undefined> =>
    (
      await new DockerSandbox({
        mode: "docker",
        root,
        image: "none",
        ...policy,
      }).inspectCommand({
        command: "bash",
        args: ["-c", script],
        env: { NAME: "tool" },
      })
    ).refusal;

  it.each([
    ["local", refusal],
    ["docker", dockerRefusal],
  ] as const)("%s: a line that no rule names", async (_, refused) => {
    const text = "a few words of a long note, and then some more. ".repeat(340);
    for (const script of [
      'eval set -- "$OPTS"',
      'eval ls "$X"',
      "eval 'echo \"it'\\''s $X\"'",
      "bash -c 'NOTE=\"$HOME it'\\''s\"; echo \"$NOTE\"'",
    ]) {
      expect(
        await refused({ commandApproval: { deny: ["other"] } }, script),
        script,
      ).toBeUndefined();
      expect(
        await refused({ commandApproval: { requireApprovalFor: ["other"] } }, script),
        script,
      ).toBeUndefined();
    }
    for (const script of [`eval "echo '${text}' $X"`, `bash -c "echo '${text}' $X"`]) {
      expect(await refused({ commandApproval: { deny: ["other"] } }, script)).toBeUndefined();
    }
  });

  const long = `bash -c "${"echo $X; ".repeat(1_600)}"`;
  const half = `bash -c "${"echo $X; ".repeat(800)}"`;

  it.each([
    ["local", refusal],
    ["docker", dockerRefusal],
  ] as const)("%s: a script of many commands and the denylist", async (_, refused) => {
    expect(await refused({ commandDenylist: ["other"] }, half)).toBeUndefined();
    expect(await refused({ commandDenylist: ["other"] }, long)).toMatch(
      /too long to check .* Save it as a script file and run that file/,
    );
  });

  it.each([
    ["local", refusal],
    ["docker", dockerRefusal],
  ] as const)("%s: what stands around a script of many commands", async (_, refused) => {
    expect(await refused({ commandDenylist: ["other"] }, `${half}; ${half}`)).toContain(
      "too long to check",
    );
    expect(await refused({ commandDenylist: ["tool"] }, `${long}; tool a`)).toContain(
      "denied by policy: tool",
    );
  });

  it("a deny rule and a script of many commands", async () => {
    expect(await refusal({ commandApproval: { deny: ["other"] } }, long)).toContain(
      "save it as a script file and run that file",
    );
  });

  it("a deny rule names a command behind a script of many commands", async () => {
    expect(await refusal({ commandApproval: { deny: ["tool"] } }, `${long}; tool a`)).toContain(
      'matched deny rule "tool"',
    );
  });

  it.each([
    ["local", refusal],
    ["docker", dockerRefusal],
  ] as const)("%s", async (_, refused) => {
    for (const script of [line, named, lines, signal]) {
      expect(await refused({ commandDenylist: ["tool"] }, script), script).toContain(
        "denied by policy: tool",
      );
      expect(await refused({ commandApproval: { deny: ["tool"] } }, script), script).toContain(
        'matched deny rule "tool"',
      );
      expect(
        await refused({ commandApproval: { requireApprovalFor: ["tool"] } }, script),
        script,
      ).toContain('matched require-approval rule "tool"');
      expect(
        await refused({ commandApproval: { allow: ["*"], deny: ["tool"] } }, script),
        script,
      ).toContain('matched deny rule "tool"');
      expect(await refused({ commandApproval: { allow: ["*"] } }, script), script).toBeUndefined();
      expect(
        await refused({ commandApproval: { deny: ["other"] } }, script),
        script,
      ).toBeUndefined();
      expect(await refused({ commandDenylist: ["other"] }, script), script).toBeUndefined();
    }
  });
});
