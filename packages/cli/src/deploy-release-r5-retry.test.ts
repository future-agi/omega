// Round 5 of the release command, RED first: the retry command printed after a failed release command carries every flag of the
// invocation that matters to rerun it (--project, --name, --prefix, --port, --no-studio, --secret NAME, --release-command,
// --release-timeout; the keep-secret retry omits --yes, and an exit failure uses '<corrected command>'), and parses back to the same
// arguments; a timeout is retried with twice its limit, at most 3600 (round 6; round 5 proposed 3600); a dropped
// secret is said once (the progress warning), the failure footer only where no warning was shown (--json). The deployer is replaced by
// a mock, as in deploy-release-r4.test.ts; localDockerEnv is delegated to the real reader except where a test arranges a live record.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, parseDeployArgs } from "./deploy-command.js";

const local = vi.hoisted(() => ({ deploy: vi.fn(), env: vi.fn(), envOf: vi.fn(), owned: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  local.envOf.mockImplementation(actual.localDockerEnv);
  // These deployments are this machine's own: the ownership proof (deploy-local-record-proof.ts) holds, so recorded names are printed.
  // The env proof seams (deploy-env.ts asks them before the deployer, which is a seam here): proven.
  return { ...actual, refuseUnprovenLiveEnvChange: async () => undefined, recordedReleaseProvenHere: async () => true, deployLocalDocker: local.deploy, changeLocalDockerEnv: local.env, localDockerEnv: local.envOf, revisionNamesProvenHere: local.owned };
});

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "sample";
const TOKEN = "Tk3_-" + "b".repeat(38);
const RELEASE = { command: "node scripts/migrate.mjs", timeoutS: 300, recordedAt: "2026-11-20T08:30:00.000Z" };
let root: string, directory: string;
function record(extra: Record<string, unknown> = {}) {
  return { schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 43123, volume: "v", studio: false, current: 2,
    revisions: [1, 2].map((n) => ({ revision: n, image: `i${n}`, container: `omega-deploy-sample-r${n}`, createdAt: "2026-11-01T00:00:00Z",
      status: n === 2 ? "live" : "replaced", bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64) })), ...extra };
}
const keep = (extra: Record<string, unknown>) => writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(record(extra)));
function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env } };
}
const actualAgentServer = () => vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
const failure = async (exitCode: number | null, timeoutS: number, command: string | undefined, extra: Record<string, unknown> = {}) => {
  const { ReleaseCommandFailed } = await actualAgentServer();
  const why = exitCode === null ? `timed out after ${timeoutS} s (it printed nothing)` : `failed (exit ${exitCode}, it printed nothing)`;
  return new ReleaseCommandFailed(`Release command ${why} for revision 3; revision 2 keeps serving.`,
    { name: NAME, revision: 3, image: "omega-deploy-sample:r3", exitCode, timeoutS, output: [], ...(command === undefined ? {} : { command }), ...extra } as never);
};
const envArgs = (...rest: string[]) => ["env", ...rest.slice(0, 1), "--local-docker", "--project", root, "--name", NAME, ...rest.slice(1)];

beforeEach(async () => {
  local.envOf.mockReset(); local.envOf.mockImplementation((await actualAgentServer()).localDockerEnv);
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-release-r5-cli-")));
  directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  keep({ release: RELEASE });
  writeFileSync(path.join(directory, "token"), `${TOKEN}\n`, { mode: 0o600 });
  local.deploy.mockReset(); local.env.mockReset(); local.owned.mockReset(); local.owned.mockResolvedValue(true);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** Shell words of a printed line: spaces separate words, '...' quotes a span, '\'' is a quote inside one (a backslash escapes outside quotes). */
function shellWords(line: string): string[] {
  const words: string[] = [];
  let word = "", started = false, quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quoted) { if (char === "'") quoted = false; else word += char; continue; }
    if (char === "'") { quoted = true; started = true; } else if (char === "\\") { word += line[index += 1] ?? ""; started = true; }
    else if (char === " ") { if (started) words.push(word); word = ""; started = false; } else { word += char; started = true; }
  }
  expect(quoted, `unterminated quote in ${line}`).toBe(false);
  if (started) words.push(word);
  return words;
}
const RETRY_LINE = /^(?:Fix the command, then deploy again|Retry with a longer limit|Raise the limit or make the command finish sooner|That is the most a release command may run; make the command finish sooner, then deploy again): omega deploy |^ {2}omega deploy /u;
/** The exit retry is on its own indented line, under this instruction. */
const E_FIX = "Fix the command, then deploy again. Put the corrected command in place of <corrected command> in this line (as printed, it is refused):";
/** The retry command of the printed failure lines, as the arguments after `omega deploy`. */
function retryArgs(err: readonly string[]): string[] {
  const line = err.find((item) => RETRY_LINE.test(item));
  expect(line, `a retry line in ${JSON.stringify(err)}`).toBeDefined();
  const words = shellWords(line!.slice(line!.indexOf("omega deploy ")));
  expect(words.slice(0, 2)).toEqual(["omega", "deploy"]);
  return words.slice(2);
}
const MATTERS = ["target", "name", "projectPath", "prefix", "port", "studio", "secrets", "releaseCommand", "releaseTimeoutSeconds", "yes"] as const;
function matters(args: readonly string[], env: NodeJS.ProcessEnv) {
  const parsed = parseDeployArgs(args, process.cwd(), env) as unknown as Record<string, unknown>;
  return Object.fromEntries(MATTERS.map((key) => [key, parsed[key]]));
}

describe("the retry command carries every flag that matters to rerun the deploy", () => {
  const env = { A: "walk-a-value", B: "walk-b-value" };
  const run = async (error: Error, args: string[], withEnv: NodeJS.ProcessEnv = env) => {
    local.deploy.mockRejectedValue(error);
    const out = capture(withEnv);
    expect(await deployCommand(args, out.io)).toBe(1);
    return out.err;
  };

  it("a deploy with every flag prints them all, in the documented order, and no --yes", async () => {
    const err = await run(await failure(3, 50, "echo boom; exit 3"), ["--local-docker", "--port", "47311", "--no-studio", "--yes", "--prefix", "pfx", "--project", FIXTURE,
      "--name", NAME, "--secret", "B", "--secret", "A", "--release-command", "echo boom; exit 3", "--release-timeout", "50"]);
    expect(err.slice(-2)).toEqual([E_FIX, `  omega deploy --local-docker --project ${FIXTURE} --name sample --prefix pfx --port 47311 --no-studio` +
      ` --secret A --secret B --release-command '<corrected command>' --release-timeout 50`]);
    expect(err.join("\n")).not.toMatch(/walk-a-value|walk-b-value/u);
  });

  it("a minimal deploy prints --project, --name, the command and the limit, and nothing it did not get", async () => {
    const err = await run(await failure(3, 45, "node migrate.js"), ["--local-docker", "--project", FIXTURE, "--name", NAME, "--release-command", "node migrate.js", "--release-timeout", "45"]);
    expect(err.slice(-2)).toEqual([E_FIX,
      `  omega deploy --local-docker --project ${FIXTURE} --name sample --release-command '<corrected command>' --release-timeout 45`]);
    for (const flag of ["--port", "--no-studio", "--yes", "--prefix", "--secret"]) expect(err.at(-1)).not.toContain(flag);
  });

  it("--port and --no-studio each appear only when the original had them; --yes never does", async () => {
    const base = ["--local-docker", "--project", FIXTURE, "--name", NAME, "--release-command", "node migrate.js", "--release-timeout", "45"];
    expect((await run(await failure(3, 45, "node migrate.js"), [...base, "--port", "47312"])).at(-1)).toContain(" --port 47312 --release-command");
    expect((await run(await failure(3, 45, "node migrate.js"), [...base, "--no-studio"])).at(-1)).toContain(" --no-studio --release-command");
    expect((await run(await failure(3, 45, "node migrate.js"), [...base, "--yes"])).at(-1)).toMatch(/ --release-timeout 45$/u);
  });

  it("the retry line parses back to the arguments of the original: minimal", async () => {
    const original = ["--local-docker", "--project", FIXTURE, "--name", NAME, "--release-command", "node migrate.js", "--release-timeout", "45"];
    const err = await run(await failure(null, 45, "node migrate.js"), original);
    expect(matters(retryArgs(err), env)).toEqual({ ...matters(original, env), releaseTimeoutSeconds: 450 });
  });

  it("the retry line parses back to the arguments of the original: every flag, with secrets and a command with a semicolon", async () => {
    const original = ["--local-docker", "--port", "47311", "--no-studio", "--yes", "--prefix", "pfx", "--project", FIXTURE, "--name", NAME,
      "--secret", "A", "--secret", "B", "--release-command", "echo boom; exit 3", "--release-timeout", "50"];
    const err = await run(await failure(null, 50, "echo boom; exit 3"), original);
    const retried = matters(retryArgs(err), env);
    expect(retried).toEqual({ ...matters(original, env), releaseTimeoutSeconds: 500, yes: false });
    expect(retried).toMatchObject({ target: "local-docker", name: NAME, projectPath: FIXTURE, prefix: "pfx", port: 47311, studio: false, secrets: ["A", "B"],
      releaseCommand: "echo boom; exit 3", releaseTimeoutSeconds: 500, yes: false });
  });

  it("the retry line parses back to the arguments of the original: a command with a single quote", async () => {
    const original = ["--local-docker", "--yes", "--project", FIXTURE, "--name", NAME, "--release-command", "echo 'a b' && false", "--release-timeout", "60"];
    const err = await run(await failure(null, 60, "echo 'a b' && false"), original);
    expect(retryArgs(err)).toContain("echo 'a b' && false");
    expect(matters(retryArgs(err), env)).toEqual({ ...matters(original, env), releaseTimeoutSeconds: 600, yes: false });
  });

  it("the retry line parses back to the arguments of the original: a timeout failure, which raises the limit (round 8: to at least 300), drops --yes and keeps the rest", async () => {
    const original = ["--local-docker", "--port", "47311", "--no-studio", "--yes", "--prefix", "pfx", "--project", FIXTURE, "--name", NAME,
      "--secret", "A", "--secret", "B", "--release-command", "sleep 60", "--release-timeout", "5"];
    const err = await run(await failure(null, 5, "sleep 60"), original);
    expect(matters(retryArgs(err), env)).toEqual({ ...matters(original, env), releaseTimeoutSeconds: 300, yes: false });
  });

  it("a deploy with no --project in the working directory prints no --project, and the completed retry parses back the same", async () => {
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(FIXTURE);
    try {
      const original = ["--local-docker", "--name", NAME, "--release-command", "node migrate.js", "--release-timeout", "45"];
      const err = await run(await failure(3, 45, "node migrate.js"), original);
      expect(err.slice(-2)).toEqual([E_FIX, "  omega deploy --local-docker --name sample --release-command '<corrected command>' --release-timeout 45"]);
      expect(matters(retryArgs(err).map((word) => word === "<corrected command>" ? "node migrate.js" : word), env)).toEqual(matters(original, env));
    } finally { cwd.mockRestore(); }
  });

  it("an env set or unset release failure prints a deploy retry with --project, --prefix and the secrets, but not --yes, --port or --no-studio", async () => {
    keep({ release: RELEASE, revisions: [1, 2].map((n) => ({ revision: n, image: `i${n}`, container: `omega-deploy-sample-r${n}`, createdAt: "2026-11-01T00:00:00Z",
      status: n === 2 ? "live" : "replaced", bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64), environment: { env: { E: "1" }, secrets: ["API_KEY", "DB_PASSWORD"] } })) });
    local.env.mockRejectedValue(await failure(3, 60, "node migrate.js"));
    for (const verb of [["set", "E=2"], ["unset", "E"]]) {
      const out = capture();
      expect(await deployCommand(envArgs(verb[0]!, verb[1]!, "--prefix", "pfx", "--yes"), out.io)).toBe(1);
      const line = out.err.find((item) => item.startsWith("  omega deploy "))!;
      expect(line, verb.join(" ")).toBe(`  omega deploy --local-docker --project ${root} --name sample --prefix pfx` +
        " --secret API_KEY --secret DB_PASSWORD --release-command '<corrected command>'"); // round 7: an env set passes no --release-timeout
      expect(out.err[out.err.indexOf(line) - 1], verb.join(" ")).toBe(E_FIX);
      for (const flag of ["--yes", "--port", "--no-studio"]) expect(line).not.toContain(flag);
      const retried = matters(retryArgs(out.err).map((word) => word === "<corrected command>" ? "node migrate.js" : word), { API_KEY: "x", DB_PASSWORD: "y" });
      expect(retried).toMatchObject({ target: "local-docker", name: NAME, projectPath: root, prefix: "pfx", secrets: ["API_KEY", "DB_PASSWORD"],
        releaseCommand: "node migrate.js", yes: false, studio: true });
      expect(retried.port).toBeUndefined();
      expect(retried.releaseTimeoutSeconds).toBeUndefined();
    }
  });
});

describe("a timeout is retried with twice its limit, at most 3600", () => {
  const run = async (error: Error, args: string[] = ["--local-docker", "--project", FIXTURE, "--name", NAME]) => {
    local.deploy.mockRejectedValue(error);
    const out = capture();
    expect(await deployCommand(args, out.io)).toBe(1);
    return out.err;
  };

  it("below 3600 s the line says to raise --release-timeout up to 3600 s and the retry carries twice the old limit, not 3600", async () => {
    const err = await run(await failure(null, 3, "sleep 60"));
    expect(err).toEqual(["Release command timed out after 3 s (it printed nothing) for revision 3; revision 2 keeps serving.",
      // Round 7 (S8): it was killed at its limit; the longer limit is on its own line.
      "Anything it had started, such as a migration, may be partly applied; make sure the command is safe to run again.",
      "See what it did before it was stopped: omega deploy logs --local-docker --name sample --release",
      `Retry with a longer limit: omega deploy --local-docker --project ${FIXTURE} --name sample --release-command 'sleep 60' --release-timeout 300`]);
    expect(err.join("\n")).not.toContain("--release-timeout 3600");
  });

  it("a recorded command over 60 characters is retried by the name and the limit alone, a given one by the placeholder", async () => {
    const long = `node ${"x".repeat(70)}`;
    const repeated = (await run(await failure(null, 5, long))).at(-1)!;
    expect(repeated).toBe(`Retry with a longer limit: omega deploy --local-docker --project ${FIXTURE} --name sample --release-timeout 300`);
    const given = (await run(await failure(null, 5, long, { recorded: null }))).at(-1)!;
    expect(given).toBe(`Retry with a longer limit: omega deploy --local-docker --project ${FIXTURE} --name sample --release-command '<the same command>' --release-timeout 300`);
    expect(`${repeated}${given}`).not.toContain("…");
  });

  it("the shortest recorded retry is `omega deploy --local-docker --name N --release-timeout 300` when the project is the working directory", async () => {
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(FIXTURE);
    try {
      expect((await run(await failure(null, 5, `node ${"x".repeat(70)}`), ["--local-docker", "--name", NAME, "--release-command", `node ${"x".repeat(70)}`, "--release-timeout", "5"])).at(-1))
        .toBe("Retry with a longer limit: omega deploy --local-docker --name sample --release-timeout 300");
    } finally { cwd.mockRestore(); }
  });

  it("at 3600 s the line says it is the most a release command may run and the retry carries 3600", async () => {
    const line = (await run(await failure(null, 3600, "sleep 99999"))).at(-1)!;
    expect(line).toBe(`That is the most a release command may run; make the command finish sooner, then deploy again: omega deploy --local-docker --project ${FIXTURE} --name sample --release-command 'sleep 99999' --release-timeout 3600`);
  });

  it("an exit failure keeps its wording, and its retry carries a placeholder, with no limit it was not given", async () => {
    const err = await run(await failure(3, 45, "node migrate.js"));
    expect(err).toEqual(["Release command failed (exit 3, it printed nothing) for revision 3; revision 2 keeps serving.",
      "Fix the command, then deploy again. Put the corrected command in place of <corrected command> in this line (as printed, it is refused):",
      `  omega deploy --local-docker --project ${FIXTURE} --name sample --release-command '<corrected command>'`, // round 7: no --release-timeout was passed
      "The corrected command gets the default 300 s limit; add --release-timeout 45 to keep 45 s."]);
  });

  it("a timeout failure's retry line says twice the limit, at most 3600: 1000 s and 2000 s are both retried with 3600", async () => {
    for (const [limit, proposed] of [[1000, 3600], [2000, 3600]]) expect((await run(await failure(null, limit!, "sleep 99999"))).at(-1)).toMatch(new RegExp(`^Retry with a longer limit: .* --release-timeout ${proposed}$`, "u"));
  });
});

describe("the dropped-secret footer is said once", () => {
  const WARNING = "  Warning: DROPPED_KEY was a secret of revision 2 and is not passed now; revision 3 will run without it. Pass --secret DROPPED_KEY to keep it.";
  const live = { name: NAME, revision: 2, live: true, recorded: true, env: {}, secrets: ["DROPPED_KEY"] };
  const mentions = (...texts: string[]) => texts.join("\n").split("\n").filter((line) => line.includes("DROPPED_KEY"));
  /** A deployer that writes its drop warning through the log it is given (none under --json), then fails. */
  const failing = (error: () => Promise<Error>) => local.deploy.mockImplementation(async (options: { log?: (line: string) => void }) => {
    options.log?.(WARNING.trim());
    throw await error();
  });
  const run = async (args: string[]) => {
    const out = capture();
    const code = await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--yes", ...args], out.io);
    return { code, out: out.out, err: out.err };
  };
  beforeEach(() => { local.envOf.mockReset(); local.envOf.mockResolvedValue(live); });

  it("a release failure after the progress warning warns of the dropped secret once, then only the retry's secret step names it, and no footer", async () => {
    failing(() => failure(3, 60, "node migrate.js"));
    const { code, out, err } = await run(["--release-command", "node migrate.js", "--release-timeout", "60"]);
    expect(code).toBe(1);
    // Round 7 (S6): the retry keeps the dropped secret, so it is named again in the secret step before the retry (its export, then --secret).
    // Round 11 (S6): no export line with a placeholder value; the full command without it (which names it nowhere) follows its label.
    expect(mentions(...out, ...err)).toEqual([WARNING, "Fix the command, then deploy again. To keep DROPPED_KEY (left out of this deploy), export it in this shell first.",
      `  omega deploy --local-docker --project ${FIXTURE} --name sample --secret DROPPED_KEY --release-command '<corrected command>' --release-timeout 60`,
      "To deploy without DROPPED_KEY again instead, put the corrected command in place of <corrected command> in this line:"]);
    expect([...out, ...err].join("\n")).not.toContain("Not passed to this deploy:");
  });

  it("a plain error after the progress warning prints exactly one line about the dropped secret, and no footer", async () => {
    failing(async () => new Error("The image build failed."));
    const { code, out, err } = await run([]);
    expect(code).toBe(1);
    expect(err[0]).toBe("The image build failed.");
    expect(mentions(...out, ...err)).toEqual([WARNING]);
    expect([...out, ...err].join("\n")).not.toContain("Not passed to this deploy:");
  });

  it("--json has no progress warning, so the footer is printed on stderr exactly once", async () => {
    failing(async () => new Error("The image build failed."));
    const { code, out, err } = await run(["--json"]);
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(mentions(...err)).toEqual(["Not passed to this deploy: DROPPED_KEY (a secret of revision 2). Pass --secret DROPPED_KEY to keep it."]);
  });

  it("--json after a release failure prints the footer once, after the retry line", async () => {
    failing(() => failure(3, 60, "node migrate.js"));
    const { err } = await run(["--json", "--release-command", "node migrate.js", "--release-timeout", "60"]);
    expect(err.filter((line) => line.startsWith("Not passed to this deploy: DROPPED_KEY"))).toHaveLength(1);
    expect(err.findIndex((line) => line.startsWith("Fix the command"))).toBeLessThan(err.findIndex((line) => line.startsWith("Not passed to this deploy:")));
  });
});

describe("the recorded release fallback", () => {
  it("offers a flagless release retry without an image-kept sentence", async () => {
    local.deploy.mockRejectedValue(await failure(3, 45, "node migrate.js", { recorded: "node scripts/migrate.mjs" }));
    const out = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--release-command", "node migrate.js", "--release-timeout", "45"], out.io), out.err.join("\n")).toBe(1);
    expect(out.err.slice(-2)).toEqual(["To deploy with the recorded release command (node scripts/migrate.mjs) instead:",
      `  omega deploy --local-docker --project ${FIXTURE} --name sample`]);
    expect(out.err.join("\n")).not.toContain("is kept for now");
  });
});
