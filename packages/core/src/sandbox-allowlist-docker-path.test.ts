import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./index.js";

// fi-security's r2 defect (#8960): the Docker policy `env.PATH` was split with no absolute or non-empty check, so an empty
// or relative entry resolved an allow-listed name in the working directory the agent controls (class B4). Docker now applies
// Local's filter: an empty, relative or non-canonical entry is refused, and so is a PATH with nothing usable. No daemon is
// needed: the refusal happens before a container starts, and the "docker" executable is node itself.

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function newRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-allowlist-docker-path-"));
  roots.push(root);
  return root;
}

async function dockerRefusal(policyPath: string, commandArgs: readonly string[] = ["-c", "tool"]): Promise<string | undefined> {
  const sandbox = new DockerSandbox({
    mode: "docker",
    image: "unused:test",
    root: await newRoot(),
    dockerExecutable: process.execPath,
    commandAllowlist: ["sh", "tool"],
    env: { PATH: policyPath }
  } as never);
  try {
    await sandbox.run({ command: "sh", args: [...commandArgs], timeoutMs: 1 });
    return undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return /commandAllowlist/.test(message) ? message : undefined;
  }
}

async function localRefusal(policyPath: string): Promise<string | undefined> {
  const sandbox = new LocalSandbox({
    mode: "local",
    root: await newRoot(),
    network: "full",
    commandAllowlist: ["sh", "tool"],
    env: { PATH: policyPath }
  } as never);
  return (await sandbox.inspectCommand({ command: "sh", args: ["-c", "tool"] })).refusal;
}

const badPaths: ReadonlyArray<readonly [string, string]> = [
  ["empty string", ""],
  ["a lone colon", ":"],
  ["a bare relative name", "bin"],
  ["a dot-relative name", "./bin"],
  ["a trailing empty segment", "/usr/bin::"],
  ["a leading empty segment", ":/usr/bin"],
  ["a trailing colon", "/usr/bin:"],
  ["a relative entry beside an absolute one", "relative:/usr/bin"],
  ["a dot entry", "/usr/bin:."],
  ["a parent-walking entry", "/usr/../tmp:/usr/bin"],
  ["a trailing dot component", "/usr/bin/.:/bin"],
  ["a trailing slash", "/usr/bin/:/bin"],
  ["a doubled slash", "/usr//bin"]
];

describe("DockerSandbox policy PATH under commandAllowlist (fi-security r2 defect, class B4)", () => {
  it.each(badPaths)("refuses a policy PATH with %s", async (_label, policyPath) => {
    expect(await dockerRefusal(policyPath)).toMatch(/not in commandAllowlist.*PATH/s);
  });

  it.each(badPaths)("refuses the same policy PATH as Local does: %s", async (_label, policyPath) => {
    expect(await localRefusal(policyPath)).toMatch(/not in commandAllowlist/);
  });

  it("an all-empty or all-relative PATH is refused, never defaulted and never the working directory", async () => {
    for (const policyPath of ["", "::", ":::", "bin:sbin", ".:..", "./a:./b"]) {
      expect(await dockerRefusal(policyPath), policyPath).toMatch(/not in commandAllowlist/);
    }
  });

  it("an empty or relative entry does not make an allow-listed name resolve from the working directory", async () => {
    const root = await newRoot();
    const planted = path.join(root, "tool");
    await writeFile(planted, "#!/bin/sh\nexit 0\n");
    await chmod(planted, 0o755);
    for (const policyPath of ["", ":", "bin", "./bin", "/usr/bin::", "relative:/usr/bin"]) {
      const sandbox = new DockerSandbox({
        mode: "docker",
        image: "unused:test",
        root,
        dockerExecutable: process.execPath,
        commandAllowlist: ["sh", "tool"],
        env: { PATH: policyPath }
      } as never);
      let message = "";
      try {
        await sandbox.run({ command: "tool", args: [], timeoutMs: 1 });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message, `PATH=${JSON.stringify(policyPath)}`).toMatch(/not in commandAllowlist/);
    }
  });

  it("still accepts a policy PATH of absolute canonical directories", async () => {
    for (const policyPath of ["/usr/bin", "/usr/local/bin:/usr/bin:/bin", "/opt/tools/bin"]) {
      expect(await dockerRefusal(policyPath), policyPath).toBeUndefined();
    }
  });
});

describe("every Docker run entry runs the allowlist guard (D3)", () => {
  it("refuses a streaming run with stdin, a signal and output observers before any container exists", async () => {
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root: await newRoot(),
      dockerExecutable: process.execPath,
      commandAllowlist: ["sh", "echo"]
    } as never);
    const chunks: string[] = [];
    await expect(
      sandbox.run({
        command: "sh",
        args: ["-c", "echo hi; unlisted-program"],
        stdin: "x",
        signal: new AbortController().signal,
        onStdoutChunk: (chunk: string) => void chunks.push(chunk),
        onStderrChunk: (chunk: string) => void chunks.push(chunk),
        timeoutMs: 1
      } as never)
    ).rejects.toThrow(/not in commandAllowlist/);
    expect(chunks).toEqual([]);
  });
});
