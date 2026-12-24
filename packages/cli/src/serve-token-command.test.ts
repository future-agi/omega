// `omega serve token`: the bearer token file and its digest for OMEGA_SERVE_TOKEN, from the built CLI as its own
// process. The digest is what a container or deployment is given; the bearer token stays in the owner-only file and
// is not printed, with or without --json.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mintServeToken, serveTokenDigest } from "@omega/agent-server";
import { afterEach, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const DIGEST_LINE = /^sha256:[0-9a-f]{64}\n$/;
const scratch: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-serve-token-"));
  scratch.push(dir);
  return dir;
}

function omega(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  const home = path.join(cwd, ".home");
  mkdirSync(home, { recursive: true });
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd, encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "", HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_NO_UPDATE_CHECK: "1", ...env }
  });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function bearer(file: string): string {
  return readFileSync(file, "utf8").trim();
}

afterEach(async () => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  // Most tests here only wait for a program to end, so the worker would stay silent until the last one is done.
  // Vitest gives up on a worker that is silent for sixty seconds.
  await new Promise<void>((resolve) => { setImmediate(resolve); });
});

describe("omega serve token", { timeout: 60_000 }, () => {
  it("creates an owner-only token file, prints only its sha256 digest, and prints the same digest on a second run", () => {
    const dir = tempDir();
    const file = path.join(dir, "keys", "token");
    const first = omega(["serve", "token", "--file", file], dir);
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toMatch(DIGEST_LINE);
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const token = bearer(file);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.stdout.trim()).toBe(serveTokenDigest(token));
    expect(first.stdout).not.toContain(token);
    expect(first.stderr).not.toContain(token);

    const second = omega(["serve", "token", "--file", file], dir);
    expect(second.code, second.stderr).toBe(0);
    expect(second.stdout).toBe(first.stdout);
    expect(bearer(file)).toBe(token);
    expect(second.stdout).not.toContain(token);
    expect(second.stderr).not.toContain(token);
  });

  it("reuses an existing token file as it is", () => {
    const dir = tempDir();
    const file = path.join(dir, "token");
    const token = mintServeToken();
    writeFileSync(file, `${token}\n`, { mode: 0o600 });
    const run = omega(["serve", "token", `--file=${file}`], dir);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toBe(`${serveTokenDigest(token)}\n`);
    expect(bearer(file)).toBe(token);
    expect(run.stdout + run.stderr).not.toContain(token);
  });

  it("--json prints the file and the digest, not the token", () => {
    const dir = tempDir();
    const file = path.join(dir, "token");
    const run = omega(["serve", "token", "--file", file, "--json"], dir);
    expect(run.code, run.stderr).toBe(0);
    const token = bearer(file);
    expect(JSON.parse(run.stdout)).toStrictEqual({ file, digest: serveTokenDigest(token) });
    expect(run.stdout.endsWith("\n")).toBe(true);
    expect(run.stdout + run.stderr).not.toContain(token);
  });

  it("defaults to .omega/serve/token in the current directory", () => {
    const dir = tempDir();
    const run = omega(["serve", "token"], dir);
    expect(run.code, run.stderr).toBe(0);
    const file = path.join(dir, ".omega", "serve", "token");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(run.stdout).toBe(`${serveTokenDigest(bearer(file))}\n`);
  });

  it("reads the file, not OMEGA_SERVE_TOKEN", () => {
    const dir = tempDir();
    const file = path.join(dir, "token");
    const fromEnv = mintServeToken();
    const run = omega(["serve", "token", "--file", file], dir, { OMEGA_SERVE_TOKEN: fromEnv });
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toBe(`${serveTokenDigest(bearer(file))}\n`);
    expect(run.stdout).not.toBe(`${serveTokenDigest(fromEnv)}\n`);
    expect(run.stdout + run.stderr).not.toContain(fromEnv);
  });

  it("refuses a file that holds a digest instead of a bearer token, and leaves it as it is", () => {
    const dir = tempDir();
    const file = path.join(dir, "digest-only");
    const digest = serveTokenDigest(mintServeToken());
    writeFileSync(file, `${digest}\n`, { mode: 0o600 });
    const run = omega(["serve", "token", "--file", file], dir);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("holds a digest, not a bearer token");
    expect(readFileSync(file, "utf8")).toBe(`${digest}\n`);
  });

  it("refuses when OMEGA_SERVE_TOKEN in the shell equals the digest, which the CLI would print masked", () => {
    const dir = tempDir();
    const file = path.join(dir, "token");
    const first = omega(["serve", "token", "--file", file], dir);
    expect(first.code, first.stderr).toBe(0);
    const digest = first.stdout.trim();
    for (const args of [["--file", file], ["--file", file, "--json"]]) {
      const run = omega(["serve", "token", ...args], dir, { OMEGA_SERVE_TOKEN: digest });
      expect(run.code, run.stderr).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("Unset OMEGA_SERVE_TOKEN");
      expect(run.stdout + run.stderr).not.toContain(bearer(file));
    }
  });

  it("refuses when any credential-named variable in the shell (TOKEN_DIGEST, SERVE_TOKEN) holds the digest, naming it and not its value", () => {
    const dir = tempDir();
    const file = path.join(dir, "token");
    const first = omega(["serve", "token", "--file", file], dir);
    expect(first.code, first.stderr).toBe(0);
    const digest = first.stdout.trim();
    for (const variable of ["TOKEN_DIGEST", "SERVE_TOKEN"]) {
      for (const args of [["--file", file], ["--file", file, "--json"]]) {
        const run = omega(["serve", "token", ...args], dir, { [variable]: digest });
        expect(run.code, `${variable} ${args.join(" ")}: ${run.stderr}`).toBe(1);
        expect(run.stdout).toBe("");
        expect(run.stderr.startsWith("omega serve token: ")).toBe(true);
        expect(run.stderr).toContain(`Unset ${variable}`);
        expect(run.stderr).not.toContain(digest.slice("sha256:".length));
        expect(run.stdout + run.stderr).not.toContain(bearer(file));
      }
    }
  });

  it("refuses when the local credential store is there but cannot be read, since the CLI would then print sha256:[redacted]", () => {
    const dir = tempDir();
    const file = path.join(dir, "token");
    const first = omega(["serve", "token", "--file", file], dir);
    expect(first.code, first.stderr).toBe(0);
    // connect.json under OMEGA_HOME as a directory: the output masker's store read reports it unreadable.
    mkdirSync(path.join(dir, ".home", ".omega", "connect.json"), { recursive: true });
    for (const args of [["--file", file], ["--file", file, "--json"]]) {
      const run = omega(["serve", "token", ...args], dir);
      expect(run.code, `${args.join(" ")}: ${run.stderr}`).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("credential store");
      expect(run.stdout + run.stderr).not.toContain(bearer(file));
    }
  });

  it("warns once on standard error when a reused token file is readable by group or others, and still prints the digest", () => {
    const dir = tempDir();
    const file = path.join(dir, "token");
    const token = mintServeToken();
    writeFileSync(file, `${token}\n`, { mode: 0o600 });
    chmodSync(file, 0o644);
    const run = omega(["serve", "token", "--file", file], dir);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toBe(`${serveTokenDigest(token)}\n`);
    const warnings = run.stderr.split("\n").filter((line) => line !== "");
    expect(warnings).toStrictEqual([`omega serve token: warning: token file ${file} is mode 0644; run chmod 600 ${file}`]);
    expect(statSync(file).mode & 0o777).toBe(0o644);
    chmodSync(file, 0o600);
    const quiet = omega(["serve", "token", "--file", file], dir);
    expect(quiet.code, quiet.stderr).toBe(0);
    expect(quiet.stderr).toBe("");
    const created = omega(["serve", "token", "--file", path.join(dir, "new-token")], dir);
    expect(created.code, created.stderr).toBe(0);
    expect(created.stderr).toBe("");
  });

  it("refuses an unknown option, a missing --file value and a file that holds no token, printing nothing on stdout and naming the command", () => {
    const dir = tempDir();
    const bad = path.join(dir, "bad");
    writeFileSync(bad, "not a token\n");
    for (const args of [["--port", "1"], ["--file"], ["--file", bad], ["extra"]]) {
      const run = omega(["serve", "token", ...args], dir);
      expect(run.code, `${args.join(" ")}: ${run.stderr}`).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr.startsWith("omega serve token: ")).toBe(true);
    }
    expect(readFileSync(bad, "utf8")).toBe("not a token\n");
  });

  it("answers --help with its own usage and creates nothing", () => {
    const dir = tempDir();
    const run = omega(["serve", "token", "--help"], dir);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout.startsWith("omega serve token [--file <path>] [--json]")).toBe(true);
    expect(run.stdout).toContain(".omega/serve/token");
    expect(existsSync(path.join(dir, ".omega", "serve", "token"))).toBe(false);
  });

  it("is listed in omega serve --help and the command reference", () => {
    const dir = tempDir();
    const serve = omega(["serve", "--help"], dir);
    expect(serve.code, serve.stderr).toBe(0);
    expect(serve.stdout).toContain("omega serve token [--file <path>] [--json]");
    const reference = omega(["help", "--all"], dir);
    expect(reference.stdout + reference.stderr).toContain("omega serve token [--file <path>] [--json]");
  });
});

describe("omega serve token --json is classified as JSON output", { timeout: 60_000 }, () => {
  it("promises JSON only with --json and without help; omega serve itself stays text", async () => {
    const { promisesJsonOutput } = await import("./cli-main.js");
    expect(promisesJsonOutput(["serve", "token", "--json"])).toBe(true);
    expect(promisesJsonOutput(["serve", "token", "--file", "t", "--json"])).toBe(true);
    expect(promisesJsonOutput(["serve", "token"])).toBe(false);
    expect(promisesJsonOutput(["serve", "token", "--help", "--json"])).toBe(false);
    expect(promisesJsonOutput(["serve", "--json"])).toBe(false);
  });
});

describe("omega serve token on its pages and help sources", () => {
  it("step 1 of deploy/run-the-image.md mints the digest with the CLI verb (always run; the Docker run stays opt-in)", () => {
    const page = readFileSync(fileURLToPath(new URL("../../../docs/public-docs/deploy/run-the-image.md", import.meta.url)), "utf8");
    const fence = [...page.matchAll(/```bash[^\n]*\n([\s\S]*?)```/g)].map((match) => match[1] ?? "").find((body) => body.includes("TOKEN_DIGEST="));
    expect(fence, "the page has a bash fence containing TOKEN_DIGEST=").toBeDefined();
    expect(fence).toMatch(/^TOKEN_DIGEST=\$\(omega serve token --file \.omega\/run-image\/token\)$/m);
  });

  it("serve's --file is the token file omega serve token writes and reads again, not an output-only path", async () => {
    const { sourcesOf } = await import("./help-option-sources.js");
    const sources = sourcesOf("serve", "--file");
    expect(sources).toHaveLength(1);
    expect(sources[0]?.output).toBeUndefined();
    expect(sources[0]?.writtenBy).toStrictEqual(["serve token"]);
  });
});
