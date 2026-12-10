import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectCliOrigin, type CliOrigin } from "./cli-origin.js";
import { initCommand } from "./init-command.js";

// RL ruling (b) for the RC: `omega init` outside a checkout (a CLI installed from release tarballs or the installer
// bundle, which would write registry pins for packages not on npm) refuses before writing any file for the options
// that need those packages (a brief or category builds TypeScript tools; a remote sandbox needs its sandbox package). The
// default project from such a CLI is a declared agent (init-command-declared.test.ts).
// OMEGA_INIT_CORE_DEPENDENCY stays the escape hatch. Synthetic origins; no network, nothing printed is run.
vi.mock("./cli-origin.js", () => ({ detectCliOrigin: vi.fn() }));

const REFUSAL = "Omega's packages are not on npm, so an installed omega cannot write a project that installs them.\nNext: Clone the repo and run omega init inside it: https://docs.futureagi.com/docs/omega/get-started/installation#clone-and-build.";
const RELEASE: CliOrigin = { kind: "release", identity: { name: "@synthetic/omega", corePackage: "@synthetic/omega-core", version: "1.2.3" } };
const LOCAL_HOST = { platform: "darwin" as const, hasExecutable: () => true };
// P2 wording: the one line init prints when package.json links this machine's checkout by absolute path.
const NOT_PORTABLE = "Not portable: package.json links this machine's Omega checkout by absolute path, so it installs only here, and only that checkout's omega serves it.";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-init-outside-checkout-")));
  vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(root, { recursive: true, force: true });
});

async function init(args: readonly string[]): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await initCommand(args, {
    stdout: { write: (chunk: string) => void (stdout += chunk) },
    stderr: { write: (chunk: string) => void (stderr += chunk) },
    sandboxNetworkHost: LOCAL_HOST,
    // The pinned pnpm: no test here depends on the machine's own pnpm.
    pnpmVersion: () => "10.12.1"
  } as Parameters<typeof initCommand>[1]);
  return { code, stdout, stderr };
}

/** Options whose project needs Omega's npm packages: TypeScript tools from a brief or category, or the remote sandbox package. */
const NEEDS_PACKAGES: readonly (readonly string[])[] = [
  ["--brief", "Triage support tickets and draft replies"],
  ["--category", "enterprise"],
  ["--sandbox", "remote"],
  ["--sandbox", "remote", "--sandbox-provider", "daytona"]
];

describe("omega init outside a checkout refuses the options that need Omega's packages, before writing any file (RL ruling b)", () => {
  for (const [label, origin] of [
    ["a release CLI", RELEASE],
    ["the installer bundle", { kind: "bundle", version: "1.2.3", manifestDir: "/synthetic/bundle" } as CliOrigin]
  ] as const) {
    it(`${label}: one sentence on stderr, exit 1, and no project directory`, async () => {
      vi.mocked(detectCliOrigin).mockReturnValue(origin);
      const target = path.join(root, "greeter");
      for (const option of NEEDS_PACKAGES) {
        for (const extra of [[], ["--json"]]) {
          const run = await init([target, "--model", "echo", ...option, ...extra]);
          expect(run.code, option.join(" ")).toBe(1);
          if (extra.length === 0) {
            expect(run.stderr.trimEnd()).toBe(REFUSAL);
            expect(run.stdout).toBe("");
          } else {
            expect(run.stderr).toBe("");
            expect(JSON.parse(run.stdout)).toEqual({ refusal: expect.objectContaining({ kind: "setup", code: "INIT_PACKAGES_NOT_ON_NPM" }) });
          }
          expect(existsSync(target)).toBe(false);
        }
      }
    });
  }

  it("an existing target directory is left exactly as it was", async () => {
    vi.mocked(detectCliOrigin).mockReturnValue(RELEASE);
    const target = path.join(root, "existing");
    mkdirSync(target);
    writeFileSync(path.join(target, "notes.txt"), "synthetic\n");
    const run = await init([target, "--force", "--category", "enterprise"]);
    expect(run.code).toBe(1);
    expect(run.stderr.trimEnd()).toBe(REFUSAL);
    expect(readdirSync(target)).toEqual(["notes.txt"]);
    expect(readFileSync(path.join(target, "notes.txt"), "utf8")).toBe("synthetic\n");
  });

  it("init's help names the escape hatch, OMEGA_INIT_CORE_DEPENDENCY, and why init runs inside a clone", async () => {
    vi.mocked(detectCliOrigin).mockReturnValue(RELEASE);
    const help = await init(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("OMEGA_INIT_CORE_DEPENDENCY");
    expect(help.stdout).toContain("clone");
    expect(help.stdout).toContain("declared agent");
  });
});

describe("what still scaffolds outside a checkout (RL ruling b)", () => {
  it("OMEGA_INIT_CORE_DEPENDENCY still scaffolds a release project with that core spec", async () => {
    vi.mocked(detectCliOrigin).mockReturnValue(RELEASE);
    vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", "1.2.3");
    const target = path.join(root, "pinned");
    const run = await init([target, "--model", "echo", "--sandbox", "none"]);
    expect(run.code, run.stderr).toBe(0);
    const manifest = JSON.parse(readFileSync(path.join(target, "package.json"), "utf8")) as { dependencies: Record<string, string> };
    expect(manifest.dependencies).toEqual({ "@synthetic/omega-core": "1.2.3" });
    // An npm project gets no .npmrc: frozen-lockfile is a pnpm setting, and npm warns on unknown project config.
    expect(existsSync(path.join(target, ".npmrc"))).toBe(false);
    // A registry pin installs anywhere, so there is no Not portable line.
    expect(run.stdout).toMatch(/^Created /mu);
    expect(run.stdout).not.toContain("Not portable");
  });

  it("--template langgraph-python writes no Omega package pins, so it still scaffolds", async () => {
    vi.mocked(detectCliOrigin).mockReturnValue(RELEASE);
    const target = path.join(root, "py");
    const run = await init([target, "--template", "langgraph-python"]);
    expect(run.code, run.stderr).toBe(0);
    expect(existsSync(path.join(target, "graph.py"))).toBe(true);
  });

  it("inside a checkout nothing changes: the project links core with link: for pnpm", async () => {
    const base = path.join(root, "checkout");
    mkdirSync(path.join(base, "packages", "core", "dist"), { recursive: true });
    writeFileSync(path.join(base, "packages", "core", "package.json"), JSON.stringify({ name: "@omega/core", version: "1.2.3" }));
    writeFileSync(path.join(base, "packages", "core", "dist", "index.js"), "export {};\n");
    const coreDir = realpathSync(path.join(base, "packages", "core"));
    vi.mocked(detectCliOrigin).mockReturnValue({ kind: "checkout", root: base, coreDir });
    const target = path.join(root, "linked");
    const run = await init([target, "--model", "echo", "--sandbox", "none"]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stderr).not.toContain(REFUSAL);
    const manifest = JSON.parse(readFileSync(path.join(target, "package.json"), "utf8")) as { dependencies: Record<string, string> };
    expect(manifest.dependencies["@omega/core"]).toBe(`link:${coreDir}`);
    // P2 wording: the link pins an absolute path on this machine, and init says so after the Template and Smaller lines.
    const lines = run.stdout.split("\n");
    expect(lines.filter((entry) => entry.startsWith("Not portable"))).toEqual([NOT_PORTABLE]);
    expect(lines[0]).toMatch(/^Created linked in /u);
    expect(lines[1]).toMatch(/^Template: \w+ \(--category\), /u);
    expect(lines[2]).toMatch(/^Smaller, in Python \(6 files\): omega init \S+ --template langgraph-python$/u);
    expect(lines[3]).toBe(NOT_PORTABLE);
    expect(lines[4]).toBe("Next:");
    // --json carries no human lines.
    const json = await init([path.join(root, "linked-json"), "--model", "echo", "--sandbox", "none", "--json"]);
    expect(json.code, json.stderr).toBe(0);
    expect(json.stdout).not.toContain("Not portable");
  });
});
