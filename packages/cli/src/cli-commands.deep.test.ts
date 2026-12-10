import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { installNetworkGuard } from "@omega/core/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The non-TUI commands as a user meets them: exit codes, the message an error gives, and whether --help
 * tells the truth. Each case runs in an empty working directory with a throwaway HOME and no vendor key
 * in the environment, so "no key" is a fact of the test and never of the machine it runs on.
 */
const VENDOR_KEYS = [
  "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GROQ_API_KEY", "XAI_API_KEY",
  "TOGETHER_API_KEY", "FIREWORKS_API_KEY", "COHERE_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "MISTRAL_API_KEY",
  "OMEGA_MODEL_API_KEY", "OMEGA_MODEL_BASE_URL"
];

describe("omega commands outside the TUI", { timeout: 30_000 }, () => {
  let tmp: string;
  let prevCwd: string;
  let prevExit: typeof process.exitCode;

  beforeAll(async () => {
    // A keyless test is also a network-less test: an unauthenticated call to a vendor would throw here.
    installNetworkGuard();
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-deep-"));
    prevCwd = process.cwd();
    process.chdir(tmp);
    prevExit = process.exitCode;
    process.exitCode = undefined;
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega-home"));
    for (const key of VENDOR_KEYS) vi.stubEnv(key, "");
  });
  afterEach(async () => {
    process.chdir(prevCwd);
    process.exitCode = prevExit;
    vi.unstubAllEnvs();
    await rm(tmp, { recursive: true, force: true });
  });

  const spec = (extra: Record<string, unknown> = {}) => JSON.stringify({ id: "a", name: "A", instructions: "be brief", model: "echo", ...extra });
  const write = (name: string, text: string) => writeFile(path.join(tmp, name), text, "utf8");

  describe("omega run", () => {
    it("runs an echo spec on the input it was given and exits 0", async () => {
      await write("ok.json", spec());
      const r = await runCli(["run", "--spec", "ok.json", "--input", "pong-42"]);
      expect(r.stdout).toContain("Echo: pong-42");
      expect(r.code ?? 0).toBe(0);
    });

    it("a missing spec exits 1 and names the file and the --spec flag, not a bare ENOENT", async () => {
      const r = await runCli(["run"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("omega.agent.json");
      expect(r.stderr).toContain("--spec");
      expect(r.stderr).not.toMatch(/^ENOENT/);
    });

    it("a spec that is not JSON exits 1 and names the file", async () => {
      await write("bad.json", "{bad");
      const r = await runCli(["run", "--spec", "bad.json"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("bad.json");
    });

    it("a spec of the wrong shape lists every missing field", async () => {
      await write("shape.json", '{"id":"a"}');
      const r = await runCli(["run", "--spec", "shape.json"]);
      expect(r.code).toBe(1);
      for (const field of ["$.name", "$.instructions", "$.model"]) expect(r.stderr).toContain(field);
    });

    it("--backend openai without a key exits 1 and names the variable that would fix it", async () => {
      await write("ok.json", spec());
      const r = await runCli(["run", "--spec", "ok.json", "--backend", "openai", "--input", "x"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("OPENAI_API_KEY");
    });

    it.each([
      ["openai", "OPENAI_API_KEY"],
      ["anthropic", "ANTHROPIC_API_KEY"],
      ["groq", "GROQ_API_KEY"]
    ])("--backend %s --model <m> without a key exits 1 naming %s and never calls the vendor", async (backend, variable) => {
      await write("ok.json", spec());
      const r = await runCli(["run", "--spec", "ok.json", "--backend", backend, "--model", "some-model", "--input", "x"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(variable);
      expect(r.stderr).not.toMatch(/401|NetworkBlocked/);
    });

    it("--backend cohere --model <m> without a key exits 1 naming COHERE_API_KEY before any request", async () => {
      await write("ok.json", spec());
      vi.stubEnv("COHERE_API_KEY", "");
      vi.stubEnv("CO_API_KEY", "");
      const r = await runCli(["run", "--spec", "ok.json", "--backend", "cohere", "--model", "command-a", "--input", "x"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("COHERE_API_KEY");
    });

    it("--backend cohere without --model says --model is needed", async () => {
      await write("ok.json", spec());
      const r = await runCli(["run", "--spec", "ok.json", "--backend", "cohere", "--input", "x"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("--model");
    });

    it("--backend vertex without a credential keeps the Vertex message, not the core route's unknown-provider text", async () => {
      await write("ok.json", spec());
      for (const key of ["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS"]) vi.stubEnv(key, "");
      const r = await runCli(["run", "--spec", "ok.json", "--backend", "vertex", "--input", "x"]);
      expect(r.code).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toMatch(/^Provider unavailable: No Vertex service-account credential found\. Set one of OMEGA_VERTEX_CREDS/);
      expect(r.stderr).not.toContain("unknown custom provider");
    });

    // The flag check refuses --backend given no vendor, an empty token or the next flag, before any provider is
    // resolved (strict-flags.ts; lead ruling 428 Q2). A vendor of blanks reaches the backend-name refusal, also exit 2.
    it("--backend with no vendor after it exits 2 instead of answering with the echo model", async () => {
      await write("ok.json", spec());
      for (const argv of [["--backend"], ["--backend", "", "--input", "x"], ["--backend", "--input", "x"]]) {
        const r = await runCli(["run", "--spec", "ok.json", ...argv]);
        expect(r.code, JSON.stringify(argv)).toBe(2);
        expect(r.stdout, JSON.stringify(argv)).toBe("");
        expect(r.stderr, JSON.stringify(argv)).toBe("omega run: --backend needs a value.\nNothing was run. `omega run --help` lists its options.\n");
      }
      const blank = await runCli(["run", "--spec", "ok.json", "--backend", "   ", "--input", "x"]);
      expect(blank.code).toBe(2);
      expect(blank.stdout).toBe("");
      expect(blank.stderr).toMatch(/^Provider unavailable: --backend needs a vendor/);
    });

    it("an unknown --backend exits 2, says it is unknown and lists the backends", async () => {
      await write("ok.json", spec());
      const r = await runCli(["run", "--spec", "ok.json", "--backend", "nonsense"]);
      expect(r.code).toBe(2);
      // "nonsense" is near no backend, so it is not shown.
      expect(r.stderr).toMatch(/^Provider unavailable: no backend: the --backend name given \(not shown\), so nothing was run\. None of the known names is close\. Known: echo, gateway, vertex, /);
    });

    it("--backend bedrock --model <id> reaches core's bedrock route (the connect store has no bedrock) and names the missing region", async () => {
      await write("ok.json", spec());
      vi.stubEnv("AWS_REGION", "");
      vi.stubEnv("AWS_DEFAULT_REGION", "");
      const r = await runCli(["run", "--spec", "ok.json", "--backend", "bedrock", "--model", "amazon.nova-lite-v1:0", "--input", "x"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("bedrock:amazon.nova-lite-v1:0");
      expect(r.stderr).toMatch(/AWS_REGION/);
      expect(r.stderr).not.toContain("unknown custom provider");
    });

    it("--help names the flags the command really reads", async () => {
      const r = await runCli(["run", "--help"]);
      expect(r.code ?? 0).toBe(0);
      for (const flag of ["--spec", "--input", "--policy", "--durable"]) expect(r.stdout).toContain(flag);
    });
  });

  describe("omega mcp serve", () => {
    it("a missing spec exits 1 and names the path it tried", async () => {
      const r = await runCli(["mcp", "serve", "--spec", "nope.json"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("nope.json");
    });

    it("--backend without a key exits 1 and names the key variable", async () => {
      await write("ok.json", spec());
      const r = await runCli(["mcp", "serve", "--spec", "ok.json", "--backend", "openai"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("OPENAI_API_KEY");
    });

    it("--help documents --http, --port and --auth-token-env", async () => {
      const r = await runCli(["mcp", "serve", "--help"]);
      for (const flag of ["--http", "--port", "--auth-token-env", "--tool-name"]) expect(r.stdout).toContain(flag);
    });
  });

  describe("omega memory put", () => {
    it("rejects a missing body, and an importance that is out of range, negative or not a number", async () => {
      expect((await runCli(["memory", "put"])).code).toBe(1);
      for (const bad of ["2", "-0.1", "abc", "NaN", "Infinity"]) {
        const r = await runCli(["memory", "put", "--content", "x", "--importance", bad]);
        expect(r.code, bad).toBe(1);
        expect(r.stderr, bad).toContain("--importance must be a finite number between 0 and 1");
      }
    });

    it("refuses a workspace-scoped record without a workspace id, and writes no store file", async () => {
      const r = await runCli(["memory", "put", "--content", "x", "--importance", "0.5", "--scope", "workspace", "--store", "s.json"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("workspaceId");
      await expect(readFile(path.join(tmp, "s.json"), "utf8")).rejects.toThrow();
    });
  });

  describe("omega worker", () => {
    it("an unsupported provider exits 2 through the bin's entry and lists the kinds; a far name is not shown (rulings 273, 337)", async () => {
      const { CLI_VENDOR_PROVIDER_KINDS } = await import("./cli-model-providers.js");
      const r = await runCli(["worker", "--provider", "nope", "--max-runs", "1"], "runMain");
      expect(r.code).toBe(2);
      expect(r.stderr).toBe(
        `Unsupported provider: the --provider name given (not shown), so nothing was run. None of the known names is close. Known: echo, chat-completions, anthropic, vertex, ${CLI_VENDOR_PROVIDER_KINDS.join(", ")}.\n`
      );
    });

    it("an empty queue exits 0 by default and 1 under --fail-on-idle", async () => {
      const calm = await runCli(["worker", "--max-runs", "1", "--idle-timeout-ms", "50"]);
      expect(calm.code ?? 0).toBe(0);
      const strict = await runCli(["worker", "--max-runs", "1", "--idle-timeout-ms", "50", "--fail-on-idle"]);
      expect(strict.code).toBe(1);
    });
  });

  describe("omega web", () => {
    it("rejects a port that is not a number in range", async () => {
      for (const port of ["abc", "-1", "65536", "70000"]) {
        const r = await runCli(["web", "--port", port]);
        expect(r.code, port).toBe(1);
        expect(r.stdout + r.stderr, port).toContain("--port must be a number from 0 to 65535");
      }
    });

    it("refuses a non-loopback host unless --allow-remote is given", async () => {
      const r = await runCli(["web", "--host", "0.0.0.0", "--port", "0"]);
      expect(r.code).toBe(1);
      expect(r.stdout + r.stderr).toContain("--allow-remote");
    });
  });

  describe("omega login / models / doctor", () => {
    it("login with an unknown vendor exits 2, lists the supported ones and says nothing was written", async () => {
      const r = await runCli(["login", "nonsense"]);
      expect(r.code).toBe(2);
      expect(r.stdout + r.stderr).toContain("Nothing was written");
      expect(r.stdout + r.stderr).toContain("openai");
    });

    it("models --provider unknown exits 2; a known provider with --json prints JSON naming it", async () => {
      expect((await runCli(["models", "--provider", "nope"])).code).toBe(2);
      const r = await runCli(["models", "--provider", "openai", "--json"]);
      expect(r.code ?? 0).toBe(0);
      const doc = JSON.parse(r.stdout) as { providers: { id: string; modelIds: string[] }[] };
      expect(doc.providers.map((p) => p.id)).toEqual(["openai"]);
      expect(doc.providers[0]!.modelIds.length).toBeGreaterThan(0);
    });

    it("doctor --json prints one parseable report whose summary matches its checks, and warns that no model is connected", async () => {
      const r = await runCli(["doctor", "--json"]);
      expect(r.code ?? 0).toBe(0);
      const report = JSON.parse(r.stdout) as { protocol: string; ok: boolean; summary: Record<string, number>; checks: { id: string; label: string; status: string; fix?: string }[] };
      expect(report.protocol).toBe("omega-doctor-report/v1");
      for (const status of ["ok", "warn", "fail"]) expect(report.summary[status]).toBe(report.checks.filter((c) => c.status === status).length);
      expect(report.ok).toBe(report.summary.fail === 0);
      const connection = report.checks.find((c) => c.label === "AI connection");
      expect(connection?.status).toBe("warn"); // no key anywhere: a warning, not a failure, and the doctor still exits 0
    });

    it("an unknown command exits 1 and names it", async () => {
      const r = await runCli(["nonsense-cmd"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("Unknown command: nonsense-cmd");
    });
  });
});

/** `omega <argv>` through `main()` (a throw is exit code 1), or through `runMain`, the bin's entry, which maps a usage error to its own code. */
async function runCli(argv: string[], entry: "main" | "runMain" = "main"): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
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
  const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void (stdout += `${a.join(" ")}\n`));
  const error = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void (stderr += `${a.join(" ")}\n`));
  const exitBefore = process.exitCode;
  try {
    const run = entry === "runMain" ? (await import("./cli-main.js")).runMain : (await import("./index.js")).main;
    try {
      await run(argv);
    } catch (e) {
      stderr += `${e instanceof Error ? e.message : String(e)}\n`;
      process.exitCode = 1;
    }
    return { stdout, stderr, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    process.exitCode = exitBefore;
    out.mockRestore();
    err.mockRestore();
    log.mockRestore();
    error.mockRestore();
  }
}
