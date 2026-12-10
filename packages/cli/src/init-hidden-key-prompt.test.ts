import { spawnSync } from "node:child_process";
import type { SandboxNetworkNoneHostReport } from "@omega/core";
import { describe, expect, it } from "vitest";
import { initSandboxReadmeFixes } from "./init-wording.js";

// The README's remote bullet tells the user how to read an API key with the input hidden. Each shell's line shows a
// prompt that names the key, and one follow-up line per shell says whether the key is set without printing it.
// No real key appears here: the shell runs read a placeholder value from stdin.

const RESTRICTION = { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" };
const host = (fields: Record<string, unknown>): SandboxNetworkNoneHostReport =>
  ({ platform: "linux", holds: false, reason: "r", shortReason: "s", ...fields }) as unknown as SandboxNetworkNoneHostReport;

function remoteBullet(): string {
  const text = initSandboxReadmeFixes(host({ restriction: RESTRICTION, docker: { usable: true } }), " --model echo", " --sandbox auto");
  const remote = text.split("\n").find((line) => line.startsWith("- **remote**"));
  expect(remote, text).toBeDefined();
  return remote!;
}

const POSIX_CHECK = "`[ -n \"$E2B_API_KEY\" ] && echo 'E2B_API_KEY is set' || echo 'E2B_API_KEY is not set'`";
const FISH_CHECK = "`test -n \"$E2B_API_KEY\"; and echo 'E2B_API_KEY is set'; or echo 'E2B_API_KEY is not set'`";
const PWSH_CHECK = "`if ($env:E2B_API_KEY) { 'E2B_API_KEY is set' } else { 'E2B_API_KEY is not set' }`";

describe("initSandboxReadmeFixes: each shell's hidden-input key line shows a prompt that names the key", () => {
  it.each([
    ["bash", "`read -rsp 'E2B_API_KEY: ' E2B_API_KEY && export E2B_API_KEY`"],
    ["zsh", "`read -rs E2B_API_KEY'?E2B_API_KEY: ' && export E2B_API_KEY`"],
    ["fish", "`read -s -x -P 'E2B_API_KEY: ' E2B_API_KEY`"],
    ["PowerShell 7.1 or later", "`$env:E2B_API_KEY = Read-Host -MaskInput -Prompt 'E2B_API_KEY'`"]
  ])("In %s, the bullet names %s", (shell, line) => {
    expect(remoteBullet()).toContain(`In ${shell}, type ${line}`);
  });
});

describe("initSandboxReadmeFixes: each shell gets one line that says whether the key is set without printing it", () => {
  it.each([
    ["bash", POSIX_CHECK],
    ["zsh", POSIX_CHECK],
    ["fish", FISH_CHECK],
    ["PowerShell 7.1 or later", PWSH_CHECK]
  ])("In %s, the read line is followed by %s", (shell, check) => {
    const remote = remoteBullet();
    const start = remote.indexOf(`In ${shell}, type `);
    expect(start, remote).toBeGreaterThanOrEqual(0);
    const sentence = remote.slice(start, remote.indexOf(". ", start));
    expect(sentence).toContain(`, then ${check}`);
  });

  it("the bullet keeps the key value off the page and the rerun last", () => {
    const remote = remoteBullet();
    expect(remote).not.toMatch(/E2B_API_KEY=\S/u);
    expect(remote).not.toMatch(/echo\s+"?\$E2B_API_KEY/u);
    expect(remote.endsWith("Then re-run `omega init --model echo --sandbox remote --sandbox-provider e2b --force`.")).toBe(true);
  });
});

describe("initHiddenKeyLines: the prompt and the check use the key name they are given", () => {
  it("DAYTONA_API_KEY gives DAYTONA_API_KEY prompts and checks in every shell, and a name that is not a variable name is refused", async () => {
    const wording = (await import("./init-wording.js")) as Record<string, unknown>;
    const lines = wording.initHiddenKeyLines as ((name: string) => readonly { shell: string; read: string; check: string }[]) | undefined;
    expect(typeof lines).toBe("function");
    const rows = lines!("DAYTONA_API_KEY");
    expect(rows.map((row) => row.shell)).toEqual(["bash", "zsh", "fish", "PowerShell 7.1 or later"]);
    for (const row of rows) {
      expect(row.read).toMatch(/DAYTONA_API_KEY: '|-Prompt 'DAYTONA_API_KEY'/u);
      expect(row.read).not.toContain("E2B");
      expect(row.check).toContain("'DAYTONA_API_KEY is set'");
      expect(row.check).toContain("'DAYTONA_API_KEY is not set'");
    }
    expect(() => lines!("E2B_API_KEY; rm -rf x")).toThrow();
  });
});

const BASH = spawnSync("bash", ["--version"], { encoding: "utf8" }).status === 0;
const PLACEHOLDER = "placeholder-not-a-key";

describe.runIf(BASH)("the bash read line and its check, run in bash", () => {
  const bashLines = (): { read: string; check: string } => {
    const remote = remoteBullet();
    const sentence = remote.slice(remote.indexOf("In bash, type "));
    const match = /^In bash, type `([^`]+)`, then `([^`]+)`/u.exec(sentence);
    expect(match, sentence).not.toBeNull();
    return { read: match![1]!, check: match![2]! };
  };

  it("a value read from stdin is exported and the check says it is set without printing it", () => {
    const { read, check } = bashLines();
    const result = spawnSync("bash", ["-c", `${read}; ${check}; bash -c 'test -n "$E2B_API_KEY"' && echo exported`], {
      input: `${PLACEHOLDER}\n`,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" }
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("E2B_API_KEY is set\nexported\n");
    expect(`${result.stdout}${result.stderr}`).not.toContain(PLACEHOLDER);
  });

  it("with nothing read, the check says the key is not set", () => {
    const { read, check } = bashLines();
    const result = spawnSync("bash", ["-c", `${read}; ${check}`], { input: "", encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
    expect(result.stdout).toBe("E2B_API_KEY is not set\n");
  });
});
