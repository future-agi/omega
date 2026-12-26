import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { createBaselineBashTools } from "./baseline-bash-tools.js";

// The grep tool on a host without ripgrep: the same regex must find the same lines, and a bad pattern must come back
// as an error, never as a clean "0 matches".
type GrepOut = {
  exitCode: number;
  engine: string;
  matches: string;
  matchCount: number;
  error?: string;
};

let root: string;
let binDir: string;
let grepTool: ReturnType<typeof createBaselineBashTools>[number];
let sandbox: LocalSandbox;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-grep-norg-"));
  writeFileSync(
    path.join(root, "live.ts"),
    [
      "// PERSISTENT-MEMORY RECALL",
      "export function recallWithOperationalLessons() {}",
      "loadBaz();",
      "fooBaz();",
      "call(1);",
      "a|b",
      "",
    ].join("\n"),
    "utf8",
  );
  // A PATH with only what the fallback needs, so an installed rg can never be picked up.
  binDir = mkdtempSync(path.join(tmpdir(), "omega-grep-norg-bin-"));
  for (const bin of ["bash", "sh", "grep", "head"]) {
    symlinkSync(execFileSync("which", [bin], { encoding: "utf8" }).trim(), path.join(binDir, bin));
  }
  sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off", env: { PATH: binDir } });
  // Non-login bash: a login profile could put the system PATH (and rg) back.
  grepTool = createBaselineBashTools({ loginShell: false }).find((tool) => tool.name === "grep")!;
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

const grep = async (pattern: string): Promise<GrepOut> =>
  (await grepTool.execute({ pattern, path: "." }, {
    sandbox,
    runId: "r",
    agentId: "a",
    turn: 1,
  } as never)) as GrepOut;

describe("grep tool without ripgrep", () => {
  it.each([
    [
      "PERSISTENT-MEMORY RECALL|recallWithOperationalLessons",
      ["PERSISTENT-MEMORY RECALL", "recallWithOperationalLessons"],
    ],
    ["(foo|load)Baz", ["loadBaz", "fooBaz"]],
    ["call\\(", ["call(1)"]],
    ["a\\|b", ["a|b"]],
  ])("reads %s the way ripgrep does", async (pattern, expected) => {
    const out = await grep(pattern);
    expect(out.engine).toBe("grep");
    expect(out.exitCode).toBe(0);
    expect(out.error).toBeUndefined();
    expect(out.matchCount).toBe(expected.length);
    for (const text of expected) expect(out.matches).toContain(text);
  });

  it("reports a bad pattern as an error, not as no matches", async () => {
    const out = await grep("(unclosed");
    expect(out.engine).toBe("grep");
    expect(out.exitCode).not.toBe(0);
    expect(out.error).toMatch(/search failed or was incomplete/);
  });

  // Root reads every folder, so there is nothing to refuse it.
  it.skipIf(process.getuid?.() === 0)(
    "says the search was incomplete, not that it did not run, when one folder cannot be read",
    async () => {
      const closed = path.join(root, "closed");
      mkdirSync(closed);
      writeFileSync(path.join(closed, "a.ts"), "ONLY_IN_CLOSED\n", "utf8");
      chmodSync(closed, 0o000);
      try {
        const missed = await grep("ONLY_IN_CLOSED");
        expect(missed.matchCount).toBe(0);
        expect(missed.error).toMatch(
          /incomplete .*finding nothing does not mean there is no match/,
        );
        expect(missed.error).toMatch(/closed/);
        // A match found before the refusal still counts.
        const found = await grep("fooBaz");
        expect(found.matchCount).toBe(1);
        expect(found.error).toBeUndefined();
      } finally {
        chmodSync(closed, 0o700);
        rmSync(closed, { recursive: true, force: true });
      }
    },
  );

  it("still reports a real miss as a clean zero", async () => {
    const out = await grep("NO_SUCH_TOKEN_999");
    expect(out).toMatchObject({ engine: "grep", exitCode: 0, matchCount: 0 });
    expect(out.error).toBeUndefined();
  });
});

// ripgrep is on the PATH, but the host cannot run it. Both search tools then search without it, and grep says why.
describe("a ripgrep that does not run here", () => {
  const search = async (
    rg: { readonly text: string; readonly mode: number } | undefined,
    env: Record<string, string> = {},
  ) => {
    const bin = mkdtempSync(path.join(tmpdir(), "omega-grep-badrg-bin-"));
    try {
      for (const name of ["bash", "sh", "grep", "find", "head"]) {
        symlinkSync(
          execFileSync("which", [name], { encoding: "utf8" }).trim(),
          path.join(bin, name),
        );
      }
      if (rg !== undefined) {
        writeFileSync(path.join(bin, "rg"), rg.text);
        chmodSync(path.join(bin, "rg"), rg.mode);
      }
      const context = {
        sandbox: new LocalSandbox({
          mode: "local",
          root,
          confineShell: "off",
          env: { ...env, PATH: bin },
        }),
        runId: "r",
        agentId: "a",
        turn: 1,
      } as never;
      const tools = createBaselineBashTools({ loginShell: false });
      const run = (name: string, input: Record<string, string>) =>
        tools.find((tool) => tool.name === name)!.execute(input, context) as Promise<unknown>;
      return {
        grep: (await run("grep", { pattern: "fooBaz" })) as GrepOut & { degraded?: string },
        find: (await run("find_files", { name: "*.ts" })) as { engine: string; paths: string[] },
      };
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  };

  it.each([
    ["may not be started", { text: "#!/bin/sh\n", mode: 0o644 }, /\(Permission denied\)/],
    ["lacks its interpreter", { text: "#!/nonexistent/sh\n", mode: 0o755 }, /\(.+\)/],
    ["crashes", { text: "#!/bin/sh\nkill -SEGV $$\n", mode: 0o755 }, /\(exit 139\)/],
  ])("searches without one that %s", async (_name, rg, reason) => {
    const { grep: found, find } = await search(rg);
    expect(found).toMatchObject({ engine: "grep", exitCode: 0, matchCount: 1 });
    expect(found.error).toBeUndefined();
    expect(found.degraded).toMatch(
      /^ripgrep is installed but does not run here \(.+\); this search did not apply: /,
    );
    expect(found.degraded).toMatch(reason);
    expect(find.engine).toBe("find");
    expect(find.paths).toEqual(["./live.ts"]);
  });

  it("still says that ripgrep is not installed when there is none", async () => {
    const { grep: found, find } = await search(undefined);
    expect(found.degraded).toMatch(/^ripgrep is not installed; this search did not apply: /);
    expect(find.engine).toBe("find");
  });

  it("says so too when a login profile calls the missing ripgrep", async () => {
    const profile = path.join(root, "profile.sh");
    writeFileSync(profile, "rg --version\n");
    const { grep: found } = await search(undefined, { BASH_ENV: profile });
    expect(found.degraded).toMatch(/^ripgrep is not installed; /);
  });

  it("does not search again after an error of a ripgrep that runs", async () => {
    const rg = { text: "#!/bin/sh\necho 'rg: regex parse error' >&2\nexit 2\n", mode: 0o755 };
    const { grep: found, find } = await search(rg);
    expect(found).toMatchObject({ engine: "ripgrep", exitCode: 2, matchCount: 0 });
    expect(found.error).toMatch(/regex parse error/);
    expect(find.engine).toBe("ripgrep");
  });
});
