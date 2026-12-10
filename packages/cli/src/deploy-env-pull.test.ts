import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateBashCompletion, generateZshCompletion } from "./completions-templates.js";
import { deployCommand, deployHelp, parseDeployArgs, parseEnvFile } from "./deploy-command.js";
import { OPTION_SOURCES } from "./help-option-sources-data.js";
import { DeployEnvPullUsageError } from "./deploy-env-pull.js";
import { RegionUsageError } from "./deploy-region.js";

// Loopback control-plane fetch fixture, the same contract deploy-env.test.ts reads: GetWorkspaceDeploymentResponse carries
// revisions[].env (setting values) and revisions[].secretRefs (names in the workspace vault; their values are not readable).
const BASE = "http://127.0.0.1:43124/omega";
const ID = "dep-0123456789abcdef";
const PLAIN = "a plain setting with spaces";
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} as NodeJS.ProcessEnv } };
}

async function scratch(): Promise<{ token: string; tokenFile: string; dir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-env-pull-"));
  directories.push(dir);
  const tokenFile = path.join(dir, "token"), token = randomUUID();
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  return { token, tokenFile, dir };
}

function detailOf(env: Record<string, string>, secretRefs: readonly string[]) {
  return {
    schemaVersion: "omega-workspace-deployments/v1", id: ID, name: "sample", revision: 3, status: "live", url: "http://127.0.0.1:9000", studioUrl: null,
    message: null, kind: "project", liveRevision: 3, revisionCount: 3, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z",
    revisions: [
      { revision: 3, status: "live", message: null, changeMessage: null, createdAt: "2026-11-01T00:00:00.000Z", env, secretRefs, studio: true },
      { revision: 2, status: "superseded", message: null, changeMessage: null, createdAt: "2026-11-01T00:00:00.000Z", env: { OLD_ONLY: "old" }, secretRefs: [], studio: true }
    ]
  };
}

const DETAIL = detailOf({ ZETA: PLAIN, ALPHA: "simple" }, ["VAULT_B", "VAULT_A"]);

function stub(detail: unknown = DETAIL, failGet = false) {
  const requests: { url: URL; init: RequestInit | undefined }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input)); requests.push({ url, init });
    const reply = (value: unknown, code = 200) => new Response(JSON.stringify(value), { status: code, headers: { "content-type": "application/json" } });
    const root = `${new URL(BASE).pathname}/workspace/deployments`;
    if (url.pathname === root && init?.method === "GET") {
      return reply({ deployments: [{ id: ID, name: "sample", revision: 3, status: "live", url: null, studioUrl: null, message: null, liveRevision: 3 }] });
    }
    if (url.pathname === `${root}/${ID}` && init?.method === "GET") return failGet ? reply({ error: "boom" }, 500) : reply(detail);
    throw new Error(`Unexpected fixture request ${init?.method ?? "GET"} ${url.pathname}`);
  });
  return requests;
}

async function pull(extra: readonly string[] = [], options: { detail?: unknown; failGet?: boolean } = {}) {
  const credential = await scratch();
  const requests = stub(options.detail ?? DETAIL, options.failGet === true);
  const run = capture();
  const file = path.join(credential.dir, "pulled.env");
  const args = ["env", "pull", "--control-plane", BASE, "--token-file", credential.tokenFile, "--name", "sample", ...extra.map((arg) => arg === "{out}" ? file : arg)];
  const code = await deployCommand(args, run.io);
  return { ...credential, requests, run, file, code, all: [...run.out, ...run.err].join("\n") };
}

describe("omega deploy env pull: arguments and help", () => {
  const FLAGS = ["--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample"];

  it("parses pull with --out and --yes, and refuses NAME arguments and set-only options", () => {
    expect(parseDeployArgs(["env", "pull", ...FLAGS, "--out", "/tmp/x.env", "--yes"])).toMatchObject({ action: "env", envAction: "pull", out: "/tmp/x.env", yes: true });
    expect(() => parseDeployArgs(["env", "pull", "ALPHA", ...FLAGS])).toThrow("takes no NAME");
    const usage = (() => { try { parseDeployArgs(["env", "pull", "ALPHA", ...FLAGS]); return undefined; } catch (error) { return error; } })();
    expect(usage).toBeInstanceOf(DeployEnvPullUsageError);
    expect(usage).not.toBeInstanceOf(RegionUsageError);
    expect(() => parseDeployArgs(["env", "pull", ...FLAGS, "--env", "A=1"])).toThrow("omega deploy env pull");
    expect(() => parseDeployArgs(["env", "pull", ...FLAGS, "--secret", "A"])).toThrow("omega deploy env pull");
    expect(() => parseDeployArgs(["env", "pull", ...FLAGS, "--idempotency-key", "k"])).toThrow("--idempotency-key is for");
  });

  it("exits 2 for --idempotency-key and --env, and 1 for a directory named by --out, before any request", async () => {
    const credential = await scratch();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not fetch"));
    const base = ["env", "pull", "--control-plane", BASE, "--token-file", credential.tokenFile, "--name", "sample"];
    expect(await deployCommand([...base, "--idempotency-key", "k"], capture().io)).toBe(2);
    expect(await deployCommand([...base, "--env", "A=1"], capture().io)).toBe(2);
    const run = capture();
    expect(await deployCommand([...base, "--out", credential.dir, "--yes"], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("is a directory");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("documents pull in the help, the option sources and the completions", () => {
    const help = deployHelp();
    expect(help).toContain("omega deploy env pull --control-plane <url> --token-file <path> --name <name> [--out <file>] [--yes] [--json] [--region <name>]");
    expect(help).toContain("does not write a secret's value");
    expect(help.replace(/\s+/gu, " ")).toContain("--env-file reads such a file back: inside double quotes \\\\ \\\" \\n \\r \\$ and \\` are unescaped, and single quotes are literal.");
    const out = OPTION_SOURCES.filter((row) => row.options.includes("--out") && row.families?.includes("deploy"));
    expect(out).toHaveLength(1);
    expect(JSON.stringify(out[0])).toContain("env pull");
    expect(help.replace(/\n {30,}(?=\S)/gu, " ")).toMatch(/--yes[^\n]*env pull: replace an existing file/u);
    expect(generateBashCompletion()).toMatch(/compgen -W "[^"]*\benv\b/);
    expect(generateZshCompletion()).toContain("'env:list, pull, set or unset the settings of a live deployment by name'");
  });
});

describe("omega deploy env pull", () => {
  it("writes plain variables as NAME=value and secrets as comments without a value, sorted", async () => {
    const run = await pull(["--out", "{out}"]);
    expect(run.code).toBe(0);
    const text = await readFile(run.file, "utf8");
    expect(text).toContain("ALPHA=simple\n");
    expect(text).toContain(`ZETA='${PLAIN}'\n`);
    expect(text).toContain("# VAULT_A=  (secret on the deployment; its value cannot be read back)\n");
    expect(text).toContain("# VAULT_B=  (secret on the deployment; its value cannot be read back)\n");
    expect(text.indexOf("ALPHA=")).toBeLessThan(text.indexOf("ZETA="));
    expect(text).not.toContain("OLD_ONLY");
    expect(text.split("\n")[0]).toMatch(/^# /);
    expect(text).toContain("sample");
    expect(text).toContain("127.0.0.1:43124");
    expect(run.all).toContain(`Wrote 2 variables (2 secrets listed without values) to ${run.file}.`);
    expect(run.all).not.toContain(PLAIN);
  });

  it("quotes a value for dotenv when it needs it: spaces, #, quotes, newlines, a leading space or an empty value", async () => {
    const env = { SPACED: "a b", HASHED: "a#b", QUOTED: 'say "hi"', NEWLINED: "one\ntwo", EQUALS: "a=b", EMPTY: "", PLAIN_ONE: "abc-123/xyz:1.2", SINGLE: "it's", SLASHED: "back\\slash" };
    const run = await pull(["--out", "{out}"], { detail: detailOf(env, []) });
    expect(run.code).toBe(0);
    const text = await readFile(run.file, "utf8");
    expect(text).toContain("SPACED='a b'\n");
    expect(text).toContain("HASHED='a#b'\n");
    expect(text).toContain(`QUOTED='say "hi"'\n`);
    expect(text).toContain('NEWLINED="one\\ntwo"\n');
    expect(text).toContain("EQUALS='a=b'\n");
    expect(text).toContain("EMPTY=''\n");
    expect(text).toContain("PLAIN_ONE=abc-123/xyz:1.2\n");
    expect(text).toContain('SINGLE="it\'s"\n');
    expect(text).toContain("SLASHED='back\\slash'\n");
  });

  it("refuses an existing file without --yes, leaves it unchanged, and replaces it with --yes", async () => {
    const credential = await scratch();
    const file = path.join(credential.dir, "existing.env");
    await writeFile(file, "KEEP=me\n");
    stub();
    const refused = capture();
    const base = ["env", "pull", "--control-plane", BASE, "--token-file", credential.tokenFile, "--name", "sample", "--out", file];
    expect(await deployCommand(base, refused.io)).toBe(2);
    expect(refused.err.join("\n")).toContain("--yes");
    expect(await readFile(file, "utf8")).toBe("KEEP=me\n");
    const replaced = capture();
    expect(await deployCommand([...base, "--yes"], replaced.io)).toBe(0);
    expect(await readFile(file, "utf8")).toContain("ALPHA=simple");
    expect(await readFile(file, "utf8")).not.toContain("KEEP=me");
  });

  it("writes the file with mode 0600, atomically (no temporary file is left behind)", async () => {
    const run = await pull(["--out", "{out}"]);
    expect((await stat(run.file)).mode & 0o777).toBe(0o600);
    expect(await readdir(run.dir)).toEqual(["pulled.env", "token"]);
    const again = await pull(["--out", "{out}", "--yes"]);
    expect((await stat(again.file)).mode & 0o777).toBe(0o600);
  });

  it("defaults --out to .env.<name> in the working directory", async () => {
    const credential = await scratch();
    stub();
    const previous = process.cwd();
    process.chdir(credential.dir);
    try {
      const run = capture();
      expect(await deployCommand(["env", "pull", "--control-plane", BASE, "--token-file", credential.tokenFile, "--name", "sample"], run.io)).toBe(0);
      expect(await readFile(path.join(credential.dir, ".env.sample"), "utf8")).toContain("ALPHA=simple");
    } finally {
      process.chdir(previous);
    }
  });

  it("prints one JSON object of counts and names with --json, never a value", async () => {
    const run = await pull(["--out", "{out}", "--json"]);
    expect(run.code).toBe(0);
    const value = JSON.parse(run.run.out.join("\n")) as Record<string, unknown>;
    expect(value).toEqual({
      deployment: { id: ID, name: "sample" }, file: run.file,
      variables: { count: 2, names: ["ALPHA", "ZETA"] }, secrets: { count: 2, names: ["VAULT_A", "VAULT_B"] }
    });
    expect(run.all).not.toContain(PLAIN);
    expect(run.all).not.toContain("simple");
  });

  it("never prints or writes the bearer token, and never writes a secret value even if the live revision's env carries one", async () => {
    // The shape the code reads: revisions[].env holding a value under a name revisions[].secretRefs lists.
    const leaky = detailOf({ ALPHA: "simple", VAULT_A: "do-not-write-this-secret-value" }, ["VAULT_A"]);
    const run = await pull(["--out", "{out}"], { detail: leaky });
    expect(run.code).toBe(0);
    const text = await readFile(run.file, "utf8");
    for (const secret of ["do-not-write-this-secret-value", run.token]) {
      expect(text).not.toContain(secret);
      expect(run.all).not.toContain(secret);
    }
    const sent = run.requests.map((request) => new Headers(request.init?.headers).get("authorization"));
    expect(sent.every((header) => header === `Bearer ${run.token}`)).toBe(true);
  });

  it("makes only reads (GET), no change request and no idempotency key", async () => {
    const run = await pull(["--out", "{out}"]);
    expect(run.code).toBe(0);
    expect(run.requests.length).toBeGreaterThan(0);
    expect(run.requests.every((request) => request.init?.method === "GET")).toBe(true);
    for (const request of run.requests) expect(new Headers(request.init?.headers).get("idempotency-key")).toBeNull();
  });

  it("writes nothing and exits 1 when the read fails", async () => {
    const run = await pull(["--out", "{out}"], { failGet: true });
    expect(run.code).toBe(1);
    expect(run.requests.some((request) => request.url.pathname.endsWith(`/${ID}`))).toBe(true);
    expect(await readdir(run.dir)).toEqual(["token"]);
  });

  it("writes nothing and exits 1 when nothing is live", async () => {
    const run = await pull(["--out", "{out}"], { detail: { ...DETAIL, liveRevision: null } });
    expect(run.code).toBe(1);
    expect(run.all).toContain("sample has no live revision");
    expect(run.requests.some((request) => request.url.pathname.endsWith(`/${ID}`))).toBe(true);
    expect(await readdir(run.dir)).toEqual(["token"]);
  });

  it("exits 2 for a usage error before any request is made", async () => {
    const credential = await scratch();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not fetch"));
    const run = capture();
    expect(await deployCommand(["env", "pull", "ALPHA", "--control-plane", BASE, "--token-file", credential.tokenFile, "--name", "sample"], run.io)).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("exits 1 for a missing output folder without leaving a partial file", async () => {
    const credential = await scratch();
    stub();
    const run = capture();
    const missing = path.join(credential.dir, "no-such-folder", "x.env");
    expect(await deployCommand(["env", "pull", "--control-plane", BASE, "--token-file", credential.tokenFile, "--name", "sample", "--out", missing], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("nothing was written");
    expect(await readdir(credential.dir)).toEqual(["token"]);
  });
});

describe("omega deploy env pull: a name in secretRefs is a secret", () => {
  const OVERLAP = detailOf({ ALPHA: "simple", VAULT_A: "x" }, ["VAULT_A"]);

  it("never copies, writes or lists the env value of a name secretRefs lists, and counts it once, as a secret", async () => {
    const run = await pull(["--out", "{out}"], { detail: OVERLAP });
    expect(run.code).toBe(0);
    const text = await readFile(run.file, "utf8");
    expect(text).not.toMatch(/^VAULT_A=/mu);
    expect(text).not.toContain("=x");
    expect(text).not.toContain("'x'");
    expect(text).not.toContain('"x"');
    expect(text.split("\n").filter((line) => line.includes("VAULT_A"))).toEqual(["# VAULT_A=  (secret on the deployment; its value cannot be read back)"]);
    expect(parseEnvFile(text)).toEqual({ ALPHA: "simple" });
    expect(run.run.out).toEqual([`Wrote 1 variables (1 secrets listed without values) to ${run.file}.`]);
    expect(run.run.err).toEqual([]);
  });

  it("keeps the overlapping name out of --json variables and lists it once under secrets", async () => {
    const run = await pull(["--out", "{out}", "--json"], { detail: OVERLAP });
    expect(run.code).toBe(0);
    const value = JSON.parse(run.run.out.join("\n")) as Record<string, unknown>;
    expect(value).toEqual({
      deployment: { id: ID, name: "sample" }, file: run.file,
      variables: { count: 1, names: ["ALPHA"] }, secrets: { count: 1, names: ["VAULT_A"] }
    });
    expect(JSON.stringify(value)).not.toContain('"x"');
    expect(run.run.err).toEqual([]);
  });
});

/** Values a pulled file must give back unchanged, and that a shell sourcing the file must not expand. */
const ROUND_TRIP: Readonly<Record<string, string>> = {
  SPACED: "a b", HASHED: "a#b", QUOTED: 'say "hi"', NEWLINED: "one\ntwo", EQUALS: "a=b", EMPTY: "", PLAIN_ONE: "abc-123/xyz:1.2",
  SINGLE: "it's", SLASHED: "back\\slash", JSON_VALUE: '{"a":1,"b":"c d","e":["f\\\\g"]}', LITERAL_BACKSLASH_N: "a\\nb",
  COMMAND: "$(touch /tmp/omega-pull-never-runs)", VARIABLES: "${HOME}/x and $PATH", BACKTICK: "`id`", SINGLE_AND_DOLLAR: "it's $HOME and `id`",
  MULTI_LINE: "line one\nline 'two' $(id)\r\nthree \"quoted\"", LEADING: " lead", TRAILING: "trail ", ONLY_SPACES: "   ", CARRIAGE: "a\rb"
};

/** Each NAME=value line of a pulled file (comments and blank lines left out). */
function settingLines(text: string): string[] {
  return text.split("\n").filter((line) => line !== "" && !line.startsWith("#"));
}

describe("omega deploy env pull: quoting that reads back and expands nothing", () => {
  it("round-trips every value through omega's own --env-file parser", async () => {
    const run = await pull(["--out", "{out}"], { detail: detailOf({ ...ROUND_TRIP }, []) });
    expect(run.code).toBe(0);
    expect(parseEnvFile(await readFile(run.file, "utf8"))).toEqual(ROUND_TRIP);
  });

  it("writes no line a POSIX shell would expand: bare safe text, literal single quotes, or double quotes with $ and ` escaped", async () => {
    const run = await pull(["--out", "{out}"], { detail: detailOf({ ...ROUND_TRIP }, []) });
    expect(run.code).toBe(0);
    const lines = settingLines(await readFile(run.file, "utf8"));
    expect(lines).toHaveLength(Object.keys(ROUND_TRIP).length);
    for (const line of lines) {
      const value = line.slice(line.indexOf("=") + 1);
      if (value.startsWith("'")) {
        // Single quotes: the shell takes everything up to the closing quote literally.
        expect(value.length, line).toBeGreaterThanOrEqual(2);
        expect(value.endsWith("'"), line).toBe(true);
        expect(value.slice(1, -1).includes("'"), line).toBe(false);
        continue;
      }
      if (value.startsWith('"')) {
        // Double quotes: every $, ` and " inside is escaped, and the line ends at the closing quote.
        let index = 1, closed = false;
        for (; index < value.length; index += 1) {
          const char = value[index]!;
          if (char === "\\") { index += 1; continue; }
          expect(char === "$" || char === "`", `${line}: unescaped ${char}`).toBe(false);
          if (char === '"') { closed = true; break; }
        }
        expect(closed && index === value.length - 1, line).toBe(true);
        continue;
      }
      expect(value, line).toMatch(/^[A-Za-z0-9_@%+:,./-]+$/u);
    }
  });

  it("writes single quotes around a value that holds no ', carriage return or line feed", async () => {
    const env = { DOLLAR: "$HOME", TICK: "`id`", JSON_VALUE: '{"a":1}', SLASHED: "back\\slash", SPACED: "a b" };
    const run = await pull(["--out", "{out}"], { detail: detailOf(env, []) });
    expect(run.code).toBe(0);
    const text = await readFile(run.file, "utf8");
    for (const line of ["DOLLAR='$HOME'", "TICK='`id`'", `JSON_VALUE='{"a":1}'`, "SLASHED='back\\slash'", "SPACED='a b'"]) expect(text).toContain(`${line}\n`);
  });

  it("writes double quotes, escaping \\ \" line breaks $ and `, only when a value holds ', CR or LF", async () => {
    const env = { SINGLE: "it's $HOME", BROKEN: "a\nb`c`\\\"d\"\re" };
    const run = await pull(["--out", "{out}"], { detail: detailOf(env, []) });
    expect(run.code).toBe(0);
    const text = await readFile(run.file, "utf8");
    expect(text).toContain('SINGLE="it\'s \\$HOME"\n');
    expect(text).toContain('BROKEN="a\\nb\\`c\\`\\\\\\"d\\"\\re"\n');
  });
});

describe("omega deploy --env-file parsing (parseEnvFile)", () => {
  it("unescapes exactly \\\\ \\\" \\n \\r \\$ and \\` inside double quotes, in one pass", () => {
    const file = [
      'A="a\\\\b"', 'B="say \\"hi\\""', 'C="one\\ntwo"', 'D="cr\\rlf"', 'E="\\$HOME \\`id\\`"', 'F="keep \\t and \\x"', 'G="\\\\n"'
    ].join("\n");
    expect(parseEnvFile(file)).toEqual({ A: "a\\b", B: 'say "hi"', C: "one\ntwo", D: "cr\rlf", E: "$HOME `id`", F: "keep \\t and \\x", G: "\\n" });
  });

  it("takes single-quoted text literally and leaves bare values as they are", () => {
    expect(parseEnvFile("S='single \\n \\\\ \\$ \"q\"'\nBARE=a\\nb\n")).toEqual({ S: 'single \\n \\\\ \\$ "q"', BARE: "a\\nb" });
  });
});

describe("omega deploy env pull: the header names the deployment the command was given", () => {
  it("builds the header from --name, so a server-sent name with a line break adds no line", async () => {
    const hostile = { ...DETAIL, name: "sample\nPATH=/evil" };
    const run = await pull(["--out", "{out}"], { detail: hostile });
    expect(run.code).toBe(0);
    const text = await readFile(run.file, "utf8");
    expect(text).not.toMatch(/^PATH=/mu);
    expect(Object.hasOwn(parseEnvFile(text), "PATH")).toBe(false);
    expect(text.split("\n")[0]).toMatch(/^# Settings of deployment sample \(live revision 3\), pulled from 127\.0\.0\.1:43124 at /u);
    expect(settingLines(text)).toEqual(["ALPHA=simple", `ZETA='${PLAIN}'`]);
  });
});
