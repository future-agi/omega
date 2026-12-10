import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { validateAgentSpec } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectCliOrigin, type CliOrigin } from "./cli-origin.js";
import { firstRunCommand } from "./first-run-command.js";
import { initCommand } from "./init-command.js";

// `omega init` from an installed omega (a CLI from release tarballs or the installer bundle, with no
// OMEGA_INIT_CORE_DEPENDENCY) writes a declared agent: an omega.agent.json the installed CLI runs, serves and
// deploys, and no Omega npm dependency. Synthetic origins; no network, nothing printed is run.
vi.mock("./cli-origin.js", () => ({ detectCliOrigin: vi.fn() }));

const RELEASE: CliOrigin = { kind: "release", identity: { name: "@synthetic/omega", corePackage: "@synthetic/omega-core", version: "1.2.3" } };
const BUNDLE: CliOrigin = { kind: "bundle", version: "1.2.3", manifestDir: "/synthetic/bundle" };
const LOCAL_HOST = { platform: "darwin" as const, hasExecutable: () => true };
const RUN = "omega run --spec omega.agent.json --input \"hello\"";
const SERVE = "omega serve --token-file .omega/serve/token --create-token-file";
const DEPLOY = "omega deploy --local-docker";
const OMEGA_PACKAGE = /@omega\/|@future-agi\//u;

let root: string;
let cwd: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-init-declared-")));
  cwd = process.cwd();
  process.chdir(root);
  vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", "");
  vi.stubEnv("OMEGA_OFFLINE", "1");
});
afterEach(() => {
  process.chdir(cwd);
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
    pnpmVersion: () => "10.12.1"
  } as Parameters<typeof initCommand>[1]);
  return { code, stdout, stderr };
}

/** Every file under `dir`, relative and sorted. */
function filesUnder(dir: string, prefix = ""): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    const relative = prefix === "" ? entry : `${prefix}/${entry}`;
    return statSync(full).isDirectory() ? filesUnder(full, relative) : [relative];
  }).sort();
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

/** The spec a checkout init writes for the same arguments, on the same host. */
async function checkoutSpec(args: readonly string[]): Promise<Record<string, unknown>> {
  const base = path.join(root, "checkout");
  mkdirSync(path.join(base, "packages", "core", "dist"), { recursive: true });
  writeFileSync(path.join(base, "packages", "core", "package.json"), JSON.stringify({ name: "@omega/core", version: "1.2.3" }));
  writeFileSync(path.join(base, "packages", "core", "dist", "index.js"), "export {};\n");
  vi.mocked(detectCliOrigin).mockReturnValue({ kind: "checkout", root: base, coreDir: realpathSync(path.join(base, "packages", "core")) });
  const target = path.join(root, "from-checkout");
  const run = await init([target, ...args]);
  expect(run.code, run.stderr).toBe(0);
  return readJson(path.join(target, "omega.agent.json"));
}

describe("omega init from an installed omega writes a declared agent", () => {
  for (const [label, origin] of [["a release CLI", RELEASE], ["the installer bundle", BUNDLE]] as const) {
    it(`${label}: omega init demo exits 0 with omega.agent.json and no Omega npm dependency`, async () => {
      const expected = await checkoutSpec(["--name", "Demo", "--id", "demo"]);
      vi.mocked(detectCliOrigin).mockReturnValue(origin);
      const run = await init(["demo"]);
      expect(run.code, run.stderr).toBe(0);
      const target = path.join(root, "demo");
      const files = filesUnder(target);
      expect(files).toContain("omega.agent.json");
      expect(files).toContain("README.md");
      for (const firstRun of [".omega/first-run.json", ".omega/first-run-evidence.json", ".gitignore", ".env.example"]) {
        expect(files).toContain(firstRun);
      }
      // No package.json, no lockfile, no TypeScript source: nothing to install from npm.
      expect(files.filter((file) => /(^|\/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc)$/u.test(file))).toEqual([]);
      expect(files.filter((file) => /\.(ts|mts|cts|tsx|js|mjs)$/u.test(file))).toEqual([]);
      for (const file of files) {
        expect(readFileSync(path.join(target, file), "utf8"), file).not.toMatch(/(from|import|require)\s*\(?\s*["']@(omega|future-agi)\//u);
      }
      // The spec: what the default project's spec has, built by the same builder, so it matches a checkout init's.
      const spec = readJson(path.join(target, "omega.agent.json"));
      expect(validateAgentSpec(spec).ok, JSON.stringify(validateAgentSpec(spec))).toBe(true);
      for (const field of ["id", "name", "model", "instructions", "guardrails", "sandbox"] as const) {
        expect(spec[field], field).toEqual(expected[field]);
      }
      expect(spec).toMatchObject({ id: "demo", name: "Demo", model: "echo" });
      expect(spec.sandbox).toMatchObject({ mode: "local", network: "none" });
      // A declared agent: no tool or skill that needs a TypeScript implementation.
      expect(spec.tools).toEqual([]);
      expect(spec.skills).toEqual([]);
      expect(validateAgentSpec(spec).warnings ?? []).toEqual([]);
      expect(JSON.stringify(spec)).not.toMatch(OMEGA_PACKAGE);
      // Its metadata names no tool either (the blueprint's and the brief's records stay out).
      expect(JSON.stringify(spec)).not.toMatch(/approval_request|search_docs|create_ticket/u);
      // The first-run proof holds only what omega first-run status can check from the spec: the credential and the sandbox.
      const firstRun = readJson(path.join(target, ".omega", "first-run.json")) as { readonly items: readonly { readonly kind: string }[] };
      expect(firstRun.items.map((item) => item.kind)).toEqual(["credential", "sandbox"]);
    });
  }

  it("the README names the next commands: omega chat, omega serve with a token file, omega deploy --local-docker", async () => {
    vi.mocked(detectCliOrigin).mockReturnValue(RELEASE);
    const run = await init(["demo"]);
    expect(run.code, run.stderr).toBe(0);
    const readme = readFileSync(path.join(root, "demo", "README.md"), "utf8");
    for (const command of [RUN, "omega chat", SERVE, DEPLOY]) expect(readme).toContain(command);
    expect(readme).not.toMatch(/\b(pnpm|npm) install\b/u);
    // The Checks line's `omega first-run status` agrees with what init recorded: nothing blocked, exit 0.
    let status = "";
    expect(await firstRunCommand(["status", "--dir", path.join(root, "demo")], { stdout: { write: (chunk: string) => void (status += chunk) }, stderr: { write: (chunk: string) => void (status += chunk) }, sandboxNetworkHost: LOCAL_HOST }), status).toBe(0);
    expect(status).not.toMatch(/blocked/u);
    const gitignore = readFileSync(path.join(root, "demo", ".gitignore"), "utf8");
    expect(gitignore.split("\n")).toContain(".env");
    expect(gitignore.split("\n")).toContain(".omega/*");
  });

  it("the human output starts like the default, says it is a declared agent, and lists the next commands", async () => {
    vi.mocked(detectCliOrigin).mockReturnValue(BUNDLE);
    const run = await init(["demo"]);
    expect(run.code, run.stderr).toBe(0);
    const target = path.join(root, "demo");
    const lines = run.stdout.split("\n");
    expect(lines[0]).toBe(`Created demo in ${target} (${filesUnder(target).length} files, echo model).`);
    const declared = lines.filter((line) => /declared agent/iu.test(line));
    expect(declared).toHaveLength(1);
    expect(declared[0]).toContain("OMEGA_OFFLINE=1");
    expect(declared[0]).toContain("@future-agi/omega*");
    expect(lines[1]).toBe(declared[0]);
    expect(run.stdout).toContain("Next:");
    for (const command of [`cd '${target}'`, RUN, "omega chat", SERVE, DEPLOY]) {
      expect(lines.some((line) => line.trimStart().startsWith(command)), command).toBe(true);
    }
    expect(run.stdout).not.toMatch(/\b(pnpm|npm) install\b/u);
    expect(run.stdout).not.toContain("aren't on npm yet");
    expect(run.stderr).toBe("");
    // --json: the same project, with every command, and no human lines.
    const json = await init([path.join(root, "demo-json"), "--json"]);
    expect(json.code, json.stderr).toBe(0);
    const result = JSON.parse(json.stdout) as { readonly action: string; readonly agentId: string; readonly files: readonly string[]; readonly commands: readonly string[] };
    expect(result.action).toBe("init");
    expect(result.agentId).toBe("demo-json");
    expect(result.files).toContain("omega.agent.json");
    expect(result.files).not.toContain("package.json");
    for (const command of [RUN, "omega chat", SERVE, DEPLOY]) expect(result.commands).toContain(command);
  });
});
