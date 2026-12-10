// Every command a local deployment's CLI output prints for the user to paste must be one line that the shell parses as printed, with
// nothing after it: not a trailing "(uses X from your environment)" note, not a stray ellipsis, not an unquoted word. The scenarios
// below drive deployCommand through each place the CLI prints a command (the secrets refusal's "Run:" line and its export hint, the
// rollback's "To undo:" and "To keep ...:" lines, the release failure's retry lines, the refused rollback's "Roll back to rN:" line),
// pull each command out of its printed line, and give every one of them to `bash -n` (parse only, nothing runs).
//
// Evidence class: deterministic seams. The @omega/agent-server deployers are replaced by seams that refuse or succeed as the real ones
// do (agent-server's own tests cover those), and the per-revision proof (revisionNamesProvenHere: secrets MAC and Docker ownership) is a
// seam answering true or false; nothing here touches Docker.
// The teardown refusal's --yes sentence is prose, not a command line, and is not covered here.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

const local = vi.hoisted(() => ({ rollback: vi.fn(), scale: vi.fn(), change: vi.fn(), envOf: vi.fn(), deploy: vi.fn(), owned: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  // The env proof seams (deploy-env.ts asks them before the deployer, which is a seam here): proven.
  return { ...actual, refuseUnprovenLiveEnvChange: async () => undefined, recordedReleaseProvenHere: async () => true, rollbackLocalDocker: local.rollback, scaleLocalDocker: local.scale, changeLocalDockerEnv: local.change, localDockerEnv: local.envOf,
    deployLocalDocker: local.deploy, revisionNamesProvenHere: local.owned };
});

const API_VALUE = "sentinel-api-value-4417", DB_VALUE = "sentinel-db-value-9082";
const RECORDED = ["API_KEY", "DB_PASSWORD"];
const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
let root: string;

beforeEach(() => {
  // A project directory whose path needs quoting (a space and an apostrophe), holding a record with a live revision 4.
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega printed 'commands' ")));
  const directory = path.join(root, ".omega", "deploy", "local", "sample");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const revision = (n: number, status: string) => ({ revision: n, image: `omega-deploy-sample:r${n}`, container: `omega-deploy-sample-r${n}`,
    createdAt: "2026-11-01T00:00:00Z", status, bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64) });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: "sample", prefix: "omega-deploy", port: 43123,
    volume: "v", studio: false, current: 4, revisions: [revision(1, "replaced"), revision(2, "replaced"), revision(3, "failed"), revision(4, "live")] }));
  for (const seam of Object.values(local)) seam.mockReset();
  local.owned.mockResolvedValue(true);
  local.envOf.mockImplementation(async (options: { revision?: number }) => ({ name: "sample", revision: options.revision ?? 3, live: options.revision === undefined, recorded: true,
    env: { A: "1", GREETING: "hello" }, secrets: options.revision === 1 ? ["API_KEY"] : RECORDED }));
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const done = (revision: number, previousRevision: number) => ({ name: "sample", revision, previousRevision, url: "http://127.0.0.1:18761", port: 18761,
  container: `omega-deploy-sample-r${revision}`, image: `omega-deploy-sample:r${revision}`, volume: "omega-deploy-sample-runs", tokenFile: "/tmp/token", studioUrl: null, entries: [] });

/** Refuse as the deployers do: the recorded secrets not supplied are missing (the headline and the base command are the deployer's own). */
async function refuseUnlessSupplied(headline: string, base: Record<string, unknown>, supplied: Record<string, string> | undefined, revision: number): Promise<void> {
  const actual = await vi.importActual<Record<string, unknown>>("@omega/agent-server");
  const Needed = actual.LocalSecretsNeededError as new (...args: unknown[]) => Error;
  const missing = RECORDED.filter((key) => !Object.hasOwn(supplied ?? {}, key));
  if (missing.length > 0) throw new Needed(headline, missing, RECORDED, base, {}, revision);
}
function refusingDeployers(): void {
  local.rollback.mockImplementation(async (options: { revision: number; secrets?: Record<string, string> }) => {
    await refuseUnlessSupplied(`Revision ${options.revision} of sample needs its secrets again`, { verb: ["rollback", String(options.revision)], name: "sample", prefix: "omega-deploy" }, options.secrets, options.revision);
    return done(options.revision, 3);
  });
  local.scale.mockImplementation(async (options: { secrets?: Record<string, string> }) => {
    await refuseUnlessSupplied("Scaling sample starts a new revision, which needs its secrets again", { verb: ["scale"], name: "sample", prefix: "omega-deploy", args: ["--memory", "768m"] }, options.secrets, 4);
    return done(4, 3);
  });
  local.change.mockImplementation(async (options: { set: Record<string, string>; unset: string[]; secrets?: Record<string, string> }) => {
    const unsetting = Object.keys(options.set).length === 0;
    await refuseUnlessSupplied("Changing the settings of sample starts a new revision, which needs its secrets again",
      { verb: ["env", unsetting ? "unset" : "set"], name: "sample", prefix: "omega-deploy", args: unsetting ? options.unset : Object.entries(options.set).map(([k, v]) => `${k}=${v}`) }, options.secrets, 4);
    return done(4, 3);
  });
}

async function run(args: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<string[]> {
  const lines: string[] = [];
  await deployCommand(args, { print: (line: string) => { lines.push(line); }, printError: (line: string) => { lines.push(line); }, env });
  return lines.flatMap((line) => line.split("\n"));
}
const at = (dir: string) => ["--local-docker", "--project", dir, "--name", "sample"];

async function releaseFailure(exitCode: number | null, timeoutS: number, command: string, extra: Record<string, unknown> = {}): Promise<Error> {
  const { ReleaseCommandFailed } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return new ReleaseCommandFailed(`Release command ${exitCode === null ? `timed out after ${timeoutS} s` : `failed (exit ${exitCode})`} for revision 3; revision 2 keeps serving.`,
    { name: "sample", revision: 3, image: "omega-deploy-sample:r3", exitCode, timeoutS, command, output: ["checking schema", "schema is behind"], ...extra } as never);
}

type Kind = "run" | "export" | "undo" | "keep" | "rollback-to" | "fix" | "raise" | "most" | "logs" | "without" | "recorded";
interface Extracted { readonly kind: Kind; readonly line: string; readonly command: string }
/** What every extracted command of a kind must end with: nothing may follow it on its line. */
const ENDS: Readonly<Record<Kind, RegExp>> = { run: / --yes$/, export: /='<value>'$/, undo: / --yes$/, keep: / --yes$/, "rollback-to": / --yes$/,
  // The correction template carries --release-timeout only when the failed deploy passed it.
  fix: / --release-command '<corrected command>'(?: --release-timeout \d+)?$/, raise: / --release-timeout \d+$/, most: / --release-timeout \d+$/, logs: / --release$/,
  // Round 11 (S6): the full command that deploys without the left-out secrets again carries --yes.
  without: / --yes$/, recorded: /^(?!.* --(?:release-command|release-timeout|yes)(?: |$))omega deploy .*$/ };
const LABELLED: ReadonlyArray<readonly [Kind, RegExp]> = [
  ["undo", /^To undo: (omega deploy .*)$/], ["keep", /^To keep [^:]+: (omega deploy .*)$/], ["rollback-to", /^Roll back to r\d+: (omega deploy .*)$/],
  ["raise", /^Retry with a longer limit: (omega deploy .*)$/],
  ["most", /^That is the most a release command may run; make the command finish sooner, then deploy again: (omega deploy .*)$/],
  ["logs", /^All of it: (omega deploy .*)$/], ["logs", /^See what it did before it was stopped: (omega deploy .*)$/]];

/**
 * The commands in printed lines: after a label, the indented line after "then run:", the export in the "Set them ..." hint, and a release
 * retry's secret step, correction template, and recorded-command alternative.
 */
function extract(lines: readonly string[]): Extracted[] {
  const found: Extracted[] = [];
  lines.forEach((line, index) => {
    for (const [kind, pattern] of LABELLED) { const match = pattern.exec(line); if (match !== null) found.push({ kind, line, command: match[1]! }); }
    const exported = /^Set them in your environment first \((export .*)\), then run:$/.exec(line);
    if (exported !== null) found.push({ kind: "export", line, command: exported[1]! });
    const own = /^ {2}(export [A-Za-z_][A-Za-z0-9_]*='<value>')$/.exec(line);
    if (own !== null) found.push({ kind: "export", line, command: own[1]! });
    if (/^To deploy without .+ again instead(?:, put the corrected command in place of <corrected command> in this line)?:$/.test(line)) {
      const next = lines[index + 1] ?? "", match = /^ {2}(omega deploy .*)$/.exec(next);
      expect(match, `the command after "${line}"`).not.toBeNull();
      found.push({ kind: "without", line: next, command: match![1]! });
    }
    if (/^To deploy with the recorded release command \(.*\) instead:$/.test(line)) {
      const next = lines[index + 1] ?? "", match = /^ {2}(omega deploy .*)$/.exec(next);
      expect(match, `the recorded-command retry after "${line}"`).not.toBeNull();
      found.push({ kind: "recorded", line: next, command: match![1]! });
    }
    if (/(^|\. )Put the corrected command in place of <corrected command> in this line \(as printed, it is refused\):$/.test(line)) {
      const next = lines[index + 1] ?? "", match = /^ {2}(omega deploy .*)$/.exec(next);
      expect(match, `the retry after "${line}"`).not.toBeNull();
      found.push({ kind: "fix", line: next, command: match![1]! });
    }
    // The proven refusal ends its prose with "then run:"; the unproven one with "for each secret it needs." (it names no recorded secret).
    if (/ then run:$/.test(line) || /for each secret it needs\.$/.test(line)) {
      const next = lines[index + 1] ?? "", match = /^ {2}(omega deploy .*)$/.exec(next);
      expect(match, `the line after "${line}"`).not.toBeNull();
      found.push({ kind: "run", line: next, command: match![1]! });
    }
  });
  return found;
}

describe("every command the local deploy CLI prints parses as printed", () => {
  it("extracts each printed command from its line and gives all of them to bash -n", async () => {
    const extracted: Extracted[] = [], printed: string[] = [];
    const take = (lines: readonly string[]) => { printed.push(...lines); extracted.push(...extract(lines)); };
    const refusals: ReadonlyArray<readonly string[]> = [["rollback", "1"], ["scale", "--memory", "768m"], ["env", "set", "A=1"], ["env", "unset", "A"], ["env", "set", "GREETING=it's a $HOME"]];

    // 1. The secrets refusal: nothing given and nothing exported, so the first refusal prints its export hint and the Run: line. First with
    //    the record proven this machine's (every recorded name is in the command), then not proven (only names this invocation supplied).
    for (const owned of [true, false]) {
      for (const args of refusals) {
        refusingDeployers(); local.owned.mockResolvedValue(owned);
        take(await run([...args, ...at(root), "--yes"]));
        take(await run([...args, "--local-docker", "--name", "sample", "--yes"]));
      }
    }
    // The same refusal after one name was received: the "Received API_KEY" form, with --secret on the command line.
    refusingDeployers(); local.owned.mockResolvedValue(true);
    take(await run(["rollback", "1", ...at(root), "--secret", "API_KEY", "--prefix", "~x", "--yes"], { API_KEY: API_VALUE }));

    // 2. A rollback that succeeds: "To keep ...:" (it loses limits) and "To undo:", the environment note on its own line below each.
    for (const owned of [true, false]) {
      local.owned.mockResolvedValue(owned);
      local.rollback.mockResolvedValue({ ...done(1, 3), limitChanges: [{ limit: "memory", was: "768m", serves: null }, { limit: "cpus", was: 1.5, serves: null }] });
      take(await run(["rollback", "1", ...at(root), "--yes"], { API_KEY: API_VALUE }));
      take(await run(["rollback", "1", "--local-docker", "--name", "sample", "--prefix", "~x", "--yes"], { API_KEY: API_VALUE }));
    }

    // 3. A release command that failed, as the deploy, env set and scale print it: the retry line, its variants and the logs line.
    local.owned.mockResolvedValue(true);
    const deployArgs = (...more: string[]) => ["--local-docker", "--project", FIXTURE, "--name", "sample", ...more];
    const failures: ReadonlyArray<readonly [Error, readonly string[], NodeJS.ProcessEnv?]> = [
      [await releaseFailure(3, 300, "node migrate.js"), deployArgs("--release-command", "node migrate.js")],
      [await releaseFailure(3, 300, "node migrate.js", { streamed: true, recorded: "node migrate-safe.js" }), deployArgs("--release-command", "node migrate.js")],
      [await releaseFailure(null, 5, "sleep 60"), deployArgs("--release-command", "sleep 60", "--release-timeout", "5")],
      [await releaseFailure(null, 3600, "sleep 60"), deployArgs("--release-command", "sleep 60", "--release-timeout", "3600")],
      [await releaseFailure(3, 300, "echo 'it''s' \"quoted\" $HOME; exit 3"), deployArgs("--release-command", "echo 'it''s' \"quoted\" $HOME; exit 3")],
      [await releaseFailure(3, 300, `node scripts/migrate.mjs --long-argument-one --long-argument-two --long-argument-three`),
        deployArgs("--release-command", "node scripts/migrate.mjs --long-argument-one --long-argument-two --long-argument-three")],
      [await releaseFailure(null, 20, `node scripts/migrate.mjs --long-argument-one --long-argument-two --long-argument-three`),
        deployArgs("--release-command", "node scripts/migrate.mjs --long-argument-one --long-argument-two --long-argument-three", "--release-timeout", "20")],
      // The deploy's own secret value inside the command: masked, so the retry carries the placeholder, never the value.
      [await releaseFailure(3, 300, `node migrate.js --token ${DB_VALUE}`), deployArgs("--release-command", `node migrate.js --token ${DB_VALUE}`, "--secret", "DB_PASSWORD"), { DB_PASSWORD: DB_VALUE }],
      // A deploy that drops a recorded secret under --yes retries without --yes (it asks again); with --secret NAME the retry names it.
      [await releaseFailure(3, 300, "node migrate.js"), deployArgs("--release-command", "node migrate.js", "--yes")],
      [await releaseFailure(3, 300, "node migrate.js"), deployArgs("--release-command", "node migrate.js", "--secret", "API_KEY", "--prefix", "~x", "--yes"), { API_KEY: API_VALUE }]];
    for (const [error, args, env] of failures) {
      local.deploy.mockReset(); local.deploy.mockRejectedValue(error);
      // Only a deploy with --yes may drop the live revision's recorded secret (without it the deploy is refused before it starts).
      local.envOf.mockResolvedValue({ name: "sample", revision: 3, live: true, recorded: true, env: {}, secrets: args.includes("--yes") && !args.includes("--secret") ? ["API_KEY"] : [] });
      take(await run(args, env));
    }
    local.change.mockReset(); local.scale.mockReset();
    local.change.mockRejectedValue(await releaseFailure(3, 300, "node migrate.js"));
    take(await run(["env", "set", "A=2", ...at(root), "--yes"]));
    local.scale.mockRejectedValue(await releaseFailure(null, 5, "sleep 60"));
    take(await run(["scale", "--memory", "512m", ...at(root), "--yes"]));

    // 4. A refused rollback (the live revision, and a revision that never served): the line naming the nearest revision to roll back to.
    const { LocalDeployError } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
    local.rollback.mockReset();
    local.rollback.mockRejectedValueOnce(new LocalDeployError("Revision 4 of sample is already live; there is nothing to roll back."));
    take(await run(["rollback", "4", ...at(root), "--yes"]));
    local.rollback.mockRejectedValueOnce(new LocalDeployError("Revision 3 of sample never served, so it cannot be rolled back to."));
    take(await run(["rollback", "3", ...at(root), "--prefix", "~x", "--yes"]));

    // Not vacuous: a good many commands were pulled out, and every kind of printed command is among them.
    expect(extracted.length).toBeGreaterThanOrEqual(40);
    const count = (kind: Kind) => extracted.filter((item) => item.kind === kind).length;
    const minimum: Readonly<Record<Kind, number>> = { run: 20, export: 0, undo: 4, keep: 4, "rollback-to": 2, fix: 6, raise: 3, most: 1, logs: 4, without: 1, recorded: 1 };
    for (const kind of Object.keys(minimum) as Kind[]) expect(count(kind), `${kind} commands extracted`).toBeGreaterThanOrEqual(minimum[kind]);

    // No printed line carries a command this test did not extract (a new kind of command line would otherwise escape it).
    const extractedLines = new Set(extracted.map((item) => item.line));
    for (const line of printed) if (/(^|: )omega deploy /.test(line.trimStart() === line ? line : line.trimStart())) expect(extractedLines.has(line), `unextracted command line: ${line}`).toBe(true);

    // Every command parses, its line ends with it, and it carries no environment note or secret value.
    for (const { kind, line, command } of extracted) {
      // The export hint is a parenthesised part of a sentence, so only its own text is checked; every other line is the command to its end.
      expect(kind === "export" && line.endsWith(", then run:") ? line.endsWith(`(${command}), then run:`) : line.endsWith(command), line).toBe(true);
      expect(command, line).toMatch(ENDS[kind]);
      expect(command, line).not.toContain("(uses ");
      expect(command, line).not.toContain("…");
      const parsed = spawnSync("bash", ["-n", "-c", command], { encoding: "utf8" });
      expect(parsed.status, `bash -n rejected: ${command}\n${parsed.stderr}`).toBe(0);
    }
    const everything = printed.join("\n");
    for (const value of [API_VALUE, DB_VALUE]) expect(everything).not.toContain(value);
    // The environment note is its own line, and only for names the record proved.
    expect(printed.filter((line) => line.includes("(uses "))).toSatisfy((notes: string[]) => notes.length > 0 && notes.every((note) => /^ {2}\(uses [A-Z_, ]+ from your environment\)$/.test(note)));
  }, 60_000);
});
