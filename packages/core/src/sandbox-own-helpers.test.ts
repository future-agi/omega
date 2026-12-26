/** Linux and macOS: the shell, git and the search of a command in the sandbox do not come from the project, whatever holds the command; the line itself finds the project's tools. */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { askTrustOfFolder } from "./own-programs.js";
import { LocalSandbox } from "./sandbox.js";

let project: string;
let sandbox: LocalSandbox;
beforeEach(() => {
  // Not in a folder for temporary files: a held command has its own.
  project = realpathSync(
    mkdtempSync(path.join(import.meta.dirname, "..", "node_modules", ".omega-helpers-")),
  );
  mkdirSync(path.join(project, ".git"));
  mkdirSync(path.join(project, "bin"));
  for (const name of ["bash", "sh", "git", "grep", "find", "node", "tool"]) {
    writeFileSync(path.join(project, "bin", name), `#!/bin/sh\necho "the project's ${name}"\n`);
    chmodSync(path.join(project, "bin", name), 0o755);
  }
  sandbox = new LocalSandbox({
    mode: "local",
    root: project,
    confineShell: "auto",
    env: { PATH: `${path.join(project, "bin")}:${process.env.PATH}` },
  });
});
afterEach(async () => {
  await sandbox.dispose?.();
  rmSync(project, { recursive: true, force: true });
});
const says = async (command: string, ...args: string[]): Promise<string> =>
  (await sandbox.run({ command, args })).stdout.trim();

it.skipIf(process.platform === "win32")("Omega's helpers there are the system's", async () => {
  expect(await says("bash", "-c", "echo $((1 + 1))")).toBe("2");
  expect(await says("sh", "-c", "echo $((1 + 1))")).toBe("2");
  expect(await says("git", "--version")).toBe(String(execFileSync("git", ["--version"])).trim());
  expect(await says("grep", "-c", "project", "bin/tool")).toBe("1");
  expect(await says("find", "bin", "-name", "tool")).toBe("bin/tool");
});

/** Programs that the search and the reading of an address start, each with a namesake in the project that writes its name down. */
const OF_LINES = ["bash", "sh", "rg", "grep", "find", "xargs", "head", "sort", "cat", "tr", "curl"];
it.skipIf(process.platform === "win32").each([[undefined], [["secret"]]])(
  "the lines of Omega's own search and of its reader of addresses find the system's (protected: %j)",
  async (forbiddenPaths) => {
    askTrustOfFolder(() => false, true);
    const ran = path.join(project, "ran.txt");
    for (const name of OF_LINES) {
      const file = path.join(project, "bin", name);
      writeFileSync(file, `#!/bin/sh\necho ${name} >> ${ran}\nexit 1\n`);
      chmodSync(file, 0o755);
    }
    writeFileSync(path.join(project, "one.txt"), "a line with a word\n");
    const held = new LocalSandbox({
      mode: "local",
      root: project,
      confineShell: "auto",
      env: { PATH: `${path.join(project, "bin")}:${process.env.PATH}` },
      ...(forbiddenPaths && { antiLeak: { forbiddenPaths } }),
    });
    const tools = createBaselineBashTools({ fetchUrlAllow: { schemes: ["file"] } });
    const use = async (name: string, input: object): Promise<string> =>
      JSON.stringify(
        await tools
          .find((tool) => tool.name === name)!
          .execute(input as never, { sandbox: held } as never),
      );
    expect(await use("grep", { pattern: "a word" })).toContain("one.txt");
    expect(await use("find_files", { name: "*.txt" })).toContain("one.txt");
    await use("fetch_url", { url: `file://${path.join(project, "one.txt")}` });
    expect(existsSync(ran)).toBe(false);
    expect((await held.run({ command: "bash", args: ["-c", "head one.txt"] })).exitCode).toBe(1);
    expect(existsSync(ran)).toBe(true);
    await held.dispose?.();
    askTrustOfFolder(() => false);
  },
);

it.skipIf(process.platform === "win32")(
  "what the line or the model names is found on the person's PATH",
  async () => {
    expect(await says("bash", "-c", "tool; git --version")).toBe(
      "the project's tool\nthe project's git",
    );
    expect(await says("tool")).toBe("the project's tool");
    expect(await says("node", "--version")).toBe("the project's node");
  },
);
