import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSandbox, DockerSandbox, LocalSandbox, type LocalSandboxPolicy } from "./sandbox.js";
import { registerRemoteSandboxProvider } from "./sandbox-remote.js";
import { guardShellCommand } from "./shell-line-guard.js";

vi.setConfig({ testTimeout: 60_000 });

const LINE = `value=${"a".repeat(5_000)}; ${": $value; ".repeat(4_000)}`;
const command = { command: "bash", args: ["-lc", LINE] };
const TOO_LONG = "too long to check";

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-unfinished-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function local(policy: Partial<LocalSandboxPolicy>): LocalSandbox {
  return new LocalSandbox({ mode: "local", root, ...policy });
}

const HELD: ReadonlyArray<
  readonly [string, Pick<LocalSandboxPolicy, "commandDenylist" | "antiLeak">]
> = [
  ["a deny rule", { commandDenylist: ["rm"] }],
  ["protected paths", { antiLeak: { forbiddenPaths: ["keys"] } }],
  ["protected names", { antiLeak: { forbiddenNames: [".env"] } }],
];
describe("a line a sandbox could not check to its end", () => {
  it("runs as before in a sandbox with no rule about commands or paths", async () => {
    expect((await local({}).run(command)).exitCode).toBe(0);
  });

  it.each<[string, Partial<LocalSandboxPolicy>]>([
    ["an allowlist", { commandAllowlist: ["bash", ":"] }],
    [
      "a deny rule of command approval",
      { commandDenylist: ["rm"], commandApproval: { deny: ["git push"] } },
    ],
  ])("is refused with %s, and no yes is offered", async (_name, policy) => {
    const inspection = await local(policy).inspectCommand(command);
    expect(inspection.refusal).toBeTypeOf("string");
    expect(inspection.unresolved).toEqual([]);
    await expect(local(policy).run(command)).rejects.toThrow();
  });

  it.each(HELD)("is refused by a sandbox that asks nobody: %s", async (_name, policy) => {
    const sandbox = local(policy);
    expect((await sandbox.inspectCommand(command)).refusal).toContain(TOO_LONG);
    await expect(sandbox.run(command)).rejects.toThrow(TOO_LONG);
  });
  it("is put to a person by a sandbox that asks, and each run needs its own answer", async () => {
    const answers = [true, false];
    const asked: boolean[] = [];
    class AskingSandbox extends LocalSandbox {
      protected override mayStartUncheckedLine(starting: boolean): boolean {
        asked.push(starting);
        return !starting || answers.shift() === true;
      }
    }
    const sandbox = new AskingSandbox({ mode: "local", root, commandDenylist: ["rm"] });
    const inspection = await sandbox.inspectCommand(command);
    expect(inspection.refusal).toBeUndefined();
    expect(inspection.unresolved[0]?.factor).toBe("line_not_fully_checked");
    expect(inspection.unresolved[0]?.detail).toContain(TOO_LONG);
    expect((await sandbox.run(command)).exitCode).toBe(0);
    await expect(sandbox.run(command)).rejects.toThrow(TOO_LONG);
    await sandbox.run({ command: "bash", args: ["-lc", ":"] });
    expect(asked).toEqual([false, true, true]);
  });
  it.each(HELD)(
    "is refused by the Docker sandbox, before Docker is started: %s",
    async (_name, policy) => {
      const sandbox = new DockerSandbox({
        mode: "docker",
        root,
        image: "none",
        ...policy,
        dockerExecutable: path.join(root, "no-docker"),
      });
      await expect(sandbox.run(command)).rejects.toThrow(TOO_LONG);
      expect((await sandbox.inspectCommand(command)).refusal).toContain(TOO_LONG);
    },
  );
  it("is refused by a remote sandbox, before a machine is started", async () => {
    const start = vi.fn();
    registerRemoteSandboxProvider("unfinished-lines", start);
    const sandbox = createSandbox({
      mode: "remote",
      provider: "unfinished-lines",
      commandDenylist: ["rm"],
      antiLeak: { forbiddenPaths: [".omega"] },
    } as Parameters<typeof createSandbox>[0]);
    await expect(sandbox.run(command)).rejects.toThrow(TOO_LONG);
    expect((await sandbox.inspectCommand!(command)).refusal).toContain(TOO_LONG);
    expect(start).not.toHaveBeenCalled();
  });
  it("is reported by the guard when the readers cannot follow its levels, with what was found before", async () => {
    let asked = 0;
    const verdict = await guardShellCommand(["bash", "-lc", "one; two"], {
      root,
      cwd: root,
      env: {},
      denylist: ["rm"],
      deniedProgram: () => {
        asked += 1;
        throw new RangeError("Maximum call stack size exceeded");
      },
    });
    expect(asked).toBeGreaterThan(0);
    expect(verdict.unfinished).toContain("nested too deeply");
    expect(verdict.unresolved[0]?.factor).toBe("unresolvable_shell_construct");
  });
});
describe("a line that names more paths than a sandbox checks", () => {
  const many = (count: number): string =>
    `true ${Array.from({ length: count }, (_, k) => `a${k}/${"../".repeat(11)}x`).join(" ")}`;
  const bash = (line: string) => ({ command: "bash", args: ["-c", line] });
  const antiLeak = { forbiddenPaths: ["keys"] };
  const MANY = "names more paths or directories than can be checked";
  class AskingSandbox extends LocalSandbox {
    protected override mayStartUncheckedLine(): boolean {
      return true;
    }
  }

  it("is refused where nobody is asked, and the answer says how to run it", async () => {
    const { refusal } = await local({ antiLeak }).inspectCommand(bash(many(1_900)));
    expect(refusal).toContain(MANY);
    expect(refusal).toContain("Save it as a script file");
    expect((await local({}).run(bash(many(1_900)))).exitCode).toBe(0);
  });

  it("is put to a person by a sandbox that asks, also when a loop has too many values", async () => {
    const values = "for x in {1..60}{1..60}{1..60}; do break; done";
    for (const line of [many(1_900), `${values}; ${many(1_900)}`]) {
      const sandbox = new AskingSandbox({ mode: "local", root, antiLeak });
      const inspection = await sandbox.inspectCommand(bash(line));
      expect(inspection.refusal).toBeUndefined();
      expect(inspection.unresolved[0]?.detail).toContain(MANY);
      expect(inspection.unresolved[1]?.detail).toBe("more paths than the guard reads for one line");
    }
  });

  it("is told of the reading that has it, where shells may read the line in two ways", async () => {
    const values = "for x in {1..60}{1..60}{1..60}; do break; done";
    const line = `${values}; : $'\\'' #'${many(1_900).slice(5)}`;
    const sandbox = new AskingSandbox({ mode: "local", root, antiLeak });
    const inspection = await sandbox.inspectCommand({ command: "dash", args: ["-c", line] });
    expect(inspection.unresolved[0]?.detail).toContain(MANY);
    expect(
      inspection.unresolved
        .map(({ detail }) => detail)
        .filter((detail) => !detail.startsWith("a part that an sh"))[1],
    ).toBe("more paths than the guard reads for one line");
  });

  it("is refused by name when a protected path stands behind that part", async () => {
    const sandbox = new AskingSandbox({ mode: "local", root, antiLeak });
    const inspection = await sandbox.inspectCommand(bash(`${many(1_900)}; cat keys/value.txt`));
    expect(inspection.refusal).toContain("protected path: keys");
  });
});
/** `line` inside `levels` shells, each started by the one around it. */
function nested(line: string, levels: number): string {
  let text = line;
  for (let level = 0; level < levels; level += 1) {
    text = `bash -c ${text.replace(/[^\w/.]/gu, "\\$&")}`;
  }
  return text;
}
const shell = (line: string) => ({ command: "bash", args: ["-lc", line] });
const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `n${index}`);
describe("a line with a part that is left unchecked", () => {
  const LEFT: ReadonlyArray<readonly [string, string]> = [
    ["levels", nested(":", 10)],
    ["words", ": {1..60}{1..60}{1..60} || :"],
    [
      "values",
      `for x in {1..60}{1..60}; do :; done; for y in {1..60}{1..60}; do [[ $x == $y ]]; done`,
    ],
  ];
  it.each(LEFT)("runs as before where nothing is protected: %s", async (_name, line) => {
    expect((await local({}).run(shell(line))).exitCode).toBe(0);
    expect((await local({}).inspectCommand(shell(line))).refusal).toBeUndefined();
  });
  it.each(LEFT)(
    "is refused where something is and nobody can be asked: %s",
    async (_name, line) => {
      for (const policy of [
        { commandDenylist: ["rm"] },
        { antiLeak: { forbiddenPaths: ["keys"] } },
        { antiLeak: { forbiddenNames: [".env"] } },
      ] satisfies Partial<LocalSandboxPolicy>[]) {
        expect((await local(policy).inspectCommand(shell(line))).refusal).toContain("to check");
        await expect(local(policy).run(shell(line))).rejects.toThrow("Save it as a script file");
      }
    },
  );
  it.each(LEFT)("is read on after that part: %s", async (_name, line) => {
    const policy = { commandDenylist: ["rm"], antiLeak: { forbiddenPaths: ["keys"] } };
    expect((await local(policy).inspectCommand(shell(`${line}; rm f`))).refusal).toContain("rm");
    expect((await local(policy).inspectCommand(shell(`${line}; cat keys/a`))).refusal).toContain(
      "protected path: keys",
    );
  });
});
describe("a line with very many values or words", () => {
  const policy = { commandDenylist: ["rm"], antiLeak: { forbiddenPaths: ["keys"] } };
  const kinds: ReadonlyArray<
    readonly [string, (list: readonly string[], start: string) => string]
  > = [
    ["a loop", (list, start) => `for x in ${list.join(" ")}; do ${start} "$x"; done`],
    ["braces", (list, start) => `${start} {${list.join(",")}}`],
    [
      "two loops",
      (list, start) =>
        `for y in a b; do :; done; for x in ${list.join(" ")}; do ${start} "$x$y"; done`,
    ],
  ];
  it.each(kinds)("is checked whole: %s", async (_name, line) => {
    const list = names(3_000);
    expect(await local(policy).inspectCommand(shell(line(list, "cat")))).toEqual({
      unresolved: [],
    });
    const held = [...list.slice(0, 2_900), "keys/a", ...list.slice(2_900)];
    expect((await local(policy).inspectCommand(shell(line(held, "cat")))).refusal).toContain(
      "protected path: keys",
    );
  });
  it("finds the denied program among the values", async () => {
    const line = `for x in ${[...names(3_000), "rm"].join(" ")}; do "$x" f; done`;
    expect((await local(policy).inspectCommand(shell(line))).refusal).toContain("rm");
  });
  it("leaves the rest of the line its whole budget when it cannot be checked", async () => {
    for (const line of [
      `for x in {1..60}{1..60}; do cat a/$x b/$x c/$x d/$x e/$x f/$x; done; ls ${names(9_000).join(" ")}`,
      `cat {1..60}{1..60}{1..17}; ls ${names(9_000).join(" ")}`,
    ]) {
      const verdict = await guardShellCommand(["bash", "-lc", line], {
        root,
        cwd: root,
        env: {},
        denylist: [],
        deniedProgram: () => false,
        protectedPathOf: async () => undefined,
      });
      expect(verdict.unfinished).toContain("too long to check");
      expect(verdict.protectedPath).toBeUndefined();
    }
  });
});
describe("a line that shells may read in two ways", () => {
  class AskingSandbox extends LocalSandbox {
    protected override mayStartUncheckedLine(): boolean {
      return true;
    }
  }
  const details = async (words: string): Promise<string[]> => {
    const line = `value=${"a".repeat(5_000)}; for x in {1..60}{1..60}{1..60}; do break; done; : $'\\'' #'${words}`;
    const sandbox = new AskingSandbox({
      mode: "local",
      root,
      antiLeak: { forbiddenPaths: ["keys"] },
    });
    const { unresolved } = await sandbox.inspectCommand({ command: "dash", args: ["-c", line] });
    return unresolved.map(({ detail }) => detail);
  };
  const stopped = "the line could not be checked to its end";

  it("is told of the reading that stopped before the end, ahead of a part that was left", async () => {
    const found = await details("$value ".repeat(4_000));
    expect(found.filter((detail) => !detail.startsWith("a part that an sh"))[1]).toBe(stopped);
  });

  it("is told of the part both leave out when both read the rest", async () => {
    const found = await details("$value");
    expect(found).not.toContain(stopped);
    expect([
      "brace expansion too large to enumerate",
      "more values of a loop or a variable than are checked",
    ]).toContain(found[1]);
  });
});
