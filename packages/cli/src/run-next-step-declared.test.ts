import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { installNetworkGuard } from "@omega/core/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { detectCliOrigin, type CliOrigin } from "./cli-origin.js";
import { INIT_DECLARED_COMMANDS, initCommand } from "./init-command.js";

// `omega init` from an installed omega writes a declared agent (omega.agent.json) and names `omega serve` with a token file
// as the way to run it in Studio. The line `omega run` adds after the answer names the same command for that project, and
// `omega dev` for every other spec (run-next-step-hint.test.ts). Synthetic origins; no network.
vi.mock("./cli-origin.js", () => ({ detectCliOrigin: vi.fn() }));

const RELEASE: CliOrigin = { kind: "release", identity: { name: "@synthetic/omega", corePackage: "@synthetic/omega-core", version: "1.2.3" } };
const BUNDLE: CliOrigin = { kind: "bundle", version: "1.2.3", manifestDir: "/synthetic/bundle" };
const SERVE = "omega serve --token-file .omega/serve/token --create-token-file";
const LOCAL_HOST = { platform: "darwin" as const, hasExecutable: () => true };

describe("omega run on a declared agent names the command omega init printed for it", { timeout: 60_000 }, () => {
  let tmp: string;
  let prevCwd: string;

  beforeAll(async () => {
    installNetworkGuard();
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), "omega-run-hint-declared-")));
    prevCwd = process.cwd();
    process.chdir(tmp);
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega-home"));
    vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", "");
    vi.stubEnv("OMEGA_OFFLINE", "1");
    for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OMEGA_MODEL_API_KEY", "OMEGA_MODEL_BASE_URL"]) vi.stubEnv(key, "");
  });
  afterEach(async () => {
    process.chdir(prevCwd);
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    await rm(tmp, { recursive: true, force: true });
  });

  for (const [label, origin] of [["a release CLI", RELEASE], ["the installer bundle", BUNDLE]] as const) {
    it(`${label}: omega init demo, then omega run in the project ends with the serve command init printed`, async () => {
      vi.mocked(detectCliOrigin).mockReturnValue(origin);
      let initOut = "";
      let initErr = "";
      const code = await initCommand(["demo"], {
        stdout: { write: (chunk: string) => void (initOut += chunk) },
        stderr: { write: (chunk: string) => void (initErr += chunk) },
        sandboxNetworkHost: LOCAL_HOST,
        pnpmVersion: () => "10.12.1"
      } as Parameters<typeof initCommand>[1]);
      expect(code, initErr).toBe(0);
      expect(INIT_DECLARED_COMMANDS[2]).toBe(SERVE);
      expect(initOut).toContain(SERVE);
      process.chdir(path.join(tmp, "demo"));
      const r = await runCli(["run", "--spec", "omega.agent.json", "--input", "hello"]);
      expect(r.code ?? 0, r.stderr).toBe(0);
      expect(r.stdout).toBe("Echo: hello\n");
      expect(r.stderr).toBe(`ran demo (omega.agent.json, model echo) · to run it in Studio and see each step: ${SERVE}\n`);
    });
  }
});

async function runCli(argv: string[]): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += chunk.toString();
    return true;
  });
  const exitBefore = process.exitCode;
  process.exitCode = undefined;
  try {
    const { main } = await import("./index.js");
    try {
      await main(argv);
    } catch (error) {
      stderr += `${error instanceof Error ? error.message : String(error)}\n`;
      process.exitCode = 1;
    }
    return { stdout, stderr, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    process.exitCode = exitBefore;
    out.mockRestore();
    err.mockRestore();
  }
}
