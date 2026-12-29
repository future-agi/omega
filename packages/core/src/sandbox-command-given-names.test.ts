import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";
import type { SandboxCommandInspection, SandboxRunCommand } from "./types.js";

let root: string;
let local: LocalSandbox;
let docker: DockerSandbox;
beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-given-names-")));
  for (const file of [".env", "secrets/key", "sub/b.txt", "sub/.git/HEAD", "app.js", "a b.txt"]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "text\n");
  }
  const policy = {
    root,
    antiLeak: {
      forbiddenPaths: [".env", "secrets"],
      forbiddenNames: [".env.local"],
      readOnlyNames: [".git"],
    },
    commandDenylist: ["rm"],
  };
  local = new LocalSandbox({ mode: "local", confineShell: "off", ...policy });
  docker = new DockerSandbox({
    mode: "docker",
    ...policy,
    dockerExecutable: path.join(root, "no-docker"),
  });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const inspect = (command: SandboxRunCommand): Promise<SandboxCommandInspection[]> =>
  Promise.all([local, docker].map((box) => box.inspectCommand(command)));
const line = (text: string): Pick<SandboxRunCommand, "command" | "args"> => ({
  command: "bash",
  args: ["-c", text],
});

describe("names of files that a command takes from its input", () => {
  it.each<[string, SandboxRunCommand]>([
    ["xargs", { command: "xargs", args: ["cat"], stdin: "app.js\n.env\n" }],
    ["xargs with options", { command: "xargs", args: ["-r", "-n", "1", "cat"], stdin: ".env" }],
    ["NUL between names", { command: "xargs", args: ["-0", "cat"], stdin: "app.js\0.env\0" }],
    ["quotes", { command: "xargs", args: ["cat"], stdin: "'.env'" }],
    ["another sign", { command: "xargs", args: ["-d", ",", "cat"], stdin: "app.js,.env" }],
    ["a place for the name", { command: "xargs", args: ["-I", "%", "cat", "./%"], stdin: ".env" }],
    [
      "a script with the name",
      { command: "xargs", args: ["-I{}", "sh", "-c", "cat {}"], stdin: ".env" },
    ],
    ["a program in between", { command: "xargs", args: ["env", "cat"], stdin: ".env" }],
    ["a shell line", { ...line("xargs cat"), stdin: ".env" }],
    ["a pipe", { ...line("cat | sort | xargs head -n 5"), stdin: "secrets/key" }],
    ["another folder", { ...line("cd sub && xargs cat"), stdin: "../.env" }],
    ["tar", { command: "tar", args: ["cf", "-", "-T", "-"], stdin: ".env\n" }],
    ["tar, in one word", { command: "tar", args: ["-cT", "-", "-f", "-"], stdin: ".env\n" }],
    [
      "tar, the long option",
      { command: "tar", args: ["-cf", "-", "--files-from=-"], stdin: ".env\n" },
    ],
    ["sort", { command: "sort", args: ["--files0-from=-"], stdin: ".env\0" }],
    ["cpio", { command: "cpio", args: ["-o"], stdin: ".env\n" }],
  ])("count as if they stood in it: %s", async (_name, command) => {
    for (const { refusal } of await inspect(command)) {
      expect(refusal).toContain("protected path: ");
      expect(refusal).toContain("The command gets the name of this file through its input");
    }
  });

  it("count for the denied programs", async () => {
    for (const { refusal } of await inspect({
      command: "xargs",
      args: ["env"],
      stdin: "rm app.js",
    }))
      expect(refusal).toContain("denied by policy: rm");
  });

  it("are asked about where they may be read and not changed", async () => {
    for (const { refusal, unresolved } of await inspect({
      command: "xargs",
      args: ["touch"],
      stdin: "sub/.git/HEAD",
    })) {
      expect(refusal).toBeUndefined();
      expect(unresolved.map((entry) => entry.path)).toContain("sub/.git");
    }
  });

  it.each<[string, SandboxRunCommand]>([
    ["other files", { command: "xargs", args: ["cat"], stdin: "app.js sub/b.txt" }],
    ["a name with a blank", { command: "xargs", args: ["-d", "\n", "cat"], stdin: "a b.txt\n" }],
    ["names that are only printed", { command: "xargs", stdin: ".env" }],
    [
      "names that are only listed",
      { command: "xargs", args: ["ls", "-l"], stdin: "sub/.env.local" },
    ],
    ["text that is no list", { command: "cat", stdin: "read .env first" }],
    [
      "a patch",
      { command: "git", args: ["apply", "-"], stdin: "--- a/.env.example\n+++ b/.env.example\n" },
    ],
    ["no input", { command: "xargs", args: ["cat"], stdin: "" }],
  ])("hold nothing up: %s", async (_name, command) => {
    for (const report of await inspect(command)) expect(report).toEqual({ unresolved: [] });
  });

  it("are asked about when there are more than are read", async () => {
    const many = Array.from({ length: 1_001 }, (_, index) => `f${index}`).join("\n");
    for (const { refusal, unresolved } of await inspect({
      command: "xargs",
      args: ["-I{}", "cat", "{}"],
      stdin: many,
    })) {
      expect(refusal).toBeUndefined();
      expect(unresolved.map((entry) => entry.detail)).toEqual([
        "the command takes more names of files from its input than are read",
      ]);
    }
  });

  it("take a bounded time, however many folders, programs and names there are", {
    timeout: 60_000,
  }, async () => {
    const names = Array.from({ length: 30_000 }, (_, index) => `f${index}`).join("\n");
    const moves = Array.from({ length: 60 }, (_, index) => `cd d${index}`).join("; ");
    const programs = Array.from({ length: 400 }, (_, index) => `xargs -n ${index + 1} cat`).join(
      "; ",
    );
    for (const text of [`${moves}; xargs cat`, programs, `${moves}; xargs -I% cat %`]) {
      const started = performance.now();
      const { refusal, unresolved } = await local.inspectCommand({ ...line(text), stdin: names });
      expect(performance.now() - started).toBeLessThan(12_000);
      expect(refusal).toBeUndefined();
      expect(unresolved.map((entry) => entry.detail)).toContain(
        "the command takes more names of files from its input than are read",
      );
    }
  });

  it("are read by nobody when the command is refused", async () => {
    await expect(local.run({ command: "xargs", args: ["cat"], stdin: ".env" })).rejects.toThrow(
      "protected path: .env",
    );
    expect(await local.run({ command: "xargs", args: ["cat"], stdin: "app.js" })).toMatchObject({
      exitCode: 0,
      stdout: "text\n",
    });
  });
});

describe("a protected file that a variable of the call names", () => {
  it.each<[string, Record<string, string>]>([
    ["a file that a shell reads first", { BASH_ENV: "/workspace/.env" }],
    ["the same from the work folder", { ENV: "./.env" }],
    ["a function", { "BASH_FUNC_ls%%": "() { cat .env; }" }],
    ["a program with its arguments", { GIT_SSH_COMMAND: "cat secrets/key" }],
    ["an option", { NODE_OPTIONS: "--require=./.env" }],
    ["a list of folders", { CDPATH: "/workspace/secrets" }],
    ["by its name in any folder", { CONFIG: "sub/.env.local" }],
  ])("is refused in a container too: %s", async (_name, env) => {
    const { refusal } = await docker.inspectCommand({ ...line("true"), env });
    expect(refusal).toContain("forbids command referencing protected path: ");
  });

  it("is refused in both sandboxes for a value both read alike", async () => {
    for (const { refusal } of await inspect({ ...line("true"), env: { PAGER: "cat .env" } }))
      expect(refusal).toContain("protected path: .env");
  });

  it.each<[string, Record<string, string>]>([
    [
      "other values",
      { NODE_ENV: "test", CI: "1", PATH: "/workspace/node_modules/.bin:/usr/bin:/bin" },
    ],
    ["a place of the image", { BASH_ENV: "/etc/.env", HOME: "/root" }],
    ["a path that may be read", { GIT_DIR: "/workspace/sub/.git" }],
    [
      "a long value that is no path",
      { TOKEN: "x".repeat(6_000), CERT: `-----BEGIN-----\n${"Ab/+".repeat(2_000)}\n` },
    ],
    ["an address", { URL: "https://example.com/app/.environment" }],
  ])("is no reason to hold up: %s", async (_name, env) => {
    expect(await docker.inspectCommand({ ...line("true"), env })).toEqual({ unresolved: [] });
  });
});
