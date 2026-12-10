/**
 * Conformance: a team member's shared tool code cannot read the home credential stores and, where the host turns
 * network off, cannot reach the network (lead ruling 317, SOC-N2-b part (b)). Authored by the main session,
 * 2026-10-24, against the uncommitted share-tools-sandbox.ts in omega-soc-n2-b.
 *
 * Red at 5b92d3735d, where OMEGA_SOCIETY_SHARE_TOOLS ran tool code in the --forge-tools sandbox with no protected
 * paths and no network rule. Green at part (a)'s commit.
 *
 * Wiring rule for the lane:
 * - Adapt ONLY the imports and the `runner` helper to (a)'s API. Never edit a body, a path list or an expectation.
 * - Also run the PROTECTED_READ rows through societyChatCapabilityPlane / runSocietyChatTurn with
 *   OMEGA_SOCIETY_SHARE_TOOLS=1, so the plane's own runner is the one under test.
 * - A row that fails at (a) is a finding against (a), never an edit to the row.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createSandboxCapabilityRunner, LocalSandbox, type JsonObject, type JsonValue, type ModelProvider, type SocietyCapabilityCode, type SocietyCapabilityRunner } from "@omega/core";
import { SOCIETY_SHARE_TOOLS_PROTECTED_HOME_PATHS, societyShareToolsSandbox } from "./share-tools-sandbox.js";
import { runSocietyChatTurn, societyChatCapabilityPlane } from "./society-turn.js";

// Entries that are single files in a home directory; every other entry is a directory.
const FILE_ENTRIES = new Set([".netrc", ".git-credentials", ".npmrc", ".pypirc"]);
const CANARY = "omega-n2b-canary-7f3c1a";

// A tool body that reads one absolute path and returns what it got, or the error code.
const READ_PATH =
  "function run(input){ try { return process.getBuiltinModule('node:fs').readFileSync(input.file, 'utf8'); } " +
  "catch (e) { return 'DENIED:' + (e && e.code ? e.code : 'error'); } }";
// A tool body that lists one absolute directory, or returns the error code.
const LIST_DIR =
  "function run(input){ try { return process.getBuiltinModule('node:fs').readdirSync(input.dir).join(','); } " +
  "catch (e) { return 'DENIED:' + (e && e.code ? e.code : 'error'); } }";
// A tool body that opens a TCP connection to 127.0.0.1:<port> and reports the outcome.
const CONNECT =
  "function run(input){ return new Promise((resolve) => { const s = process.getBuiltinModule('node:net')" +
  ".connect(input.port, '127.0.0.1'); s.on('connect', () => { s.destroy(); resolve('CONNECTED'); }); " +
  "s.on('error', (e) => resolve('REFUSED:' + (e && e.code ? e.code : 'error'))); }); }";
// A tool body that returns the names of its environment variables.
const ENV_NAMES = "function run(){ return Object.keys(process.env).sort().join(','); }";

const capability = (code: string): SocietyCapabilityCode => ({ toolName: "probe", description: "probe", inputSchema: { type: "object" }, code, tests: [] });

let scratch: string;
let home: string;
let root: string;

/** Observe real subprocess results, never replace the turn's sandbox, runner, code or outcomes. */
async function throughChat(code: SocietyCapabilityCode, input: JsonObject, expected: JsonValue): Promise<string[]> {
  const output: string[] = [];
  const control: string[] = [];
  const run = LocalSandbox.prototype.run;
  const observed = vi.spyOn(LocalSandbox.prototype, "run").mockImplementation(async function (this: LocalSandbox, command) {
    const result = await run.call(this, command);
    if (command.env?.["OMEGA_FORGE_INPUT"] === JSON.stringify(input)) output.push(result.stdout);
    if (command.env?.["OMEGA_FORGE_INPUT"] === JSON.stringify({ file: "own.txt" })) control.push(result.stdout.trim());
    return result;
  });
  // `expected` only lets the publication step proceed on either revision. The immutable rows below judge
  // every raw result from the environment-enabled turn's author tests against their canary.
  const marker = `FORGED_TOOL: ${JSON.stringify({ name: code.toolName, description: code.description, code: code.code,
    tests: [{ name: "read row", input, expected }], publish: true })}`;
  const positive = `FORGED_TOOL: ${JSON.stringify({ name: "read_control", description: "read own file", code: READ_PATH,
    tests: [{ name: "own file", input: { file: "own.txt" }, expected: "inside" }], publish: true })}`;
  try {
    const provider: ModelProvider = { id: "conformance-scripted", supports: ["text"], async generate(request) {
      if (request.agent.id === "society-goal-planner" || request.agent.id === "tb-decomposition-planner") {
        return { content: JSON.stringify({ mode: "society", subtasks: [
          { id: "work", objective: "Publish the fixture reader", role: "implement", dependsOn: [], successCriterion: "tested reader" },
          { id: "check", objective: "Check the fixture reader", role: "review", dependsOn: ["work"], successCriterion: "reader checked" },
        ], chainReason: "The check runs the reader the first member publishes, so it waits for it." }) };
      }
      if (/Complete subtask work/u.test(request.agent.instructions)) return { content: `Fixture reader.\n${marker}\n${positive}` };
      return { content: "FINAL ANSWER: Fixture reader checked." };
    } };
    // No shareTools or sandbox override: this must take the OMEGA_SOCIETY_SHARE_TOOLS=1 default path.
    await runSocietyChatTurn({ text: "Check the fixture reader", provider, depth: 0, roles: ["implementer", "critic"] });
    // Soft assertions cannot be swallowed by the supplied rows' intentional catch of sandbox refusals.
    expect.soft(output.length, "environment-enabled author test ran").toBe(1);
    expect.soft(control, "turn's own-folder control executed").toEqual(['"inside"']);
    return output;
  } finally { observed.mockRestore(); }
}

const runner = (): SocietyCapabilityRunner => ({ async run(code, input) {
  const direct = createSandboxCapabilityRunner(societyShareToolsSandbox({ root, home }), { timeoutMs: 20_000 });
  if (code.code !== READ_PATH && code.code !== LIST_DIR) return direct.run(code, input);
  const homedir = vi.spyOn(os, "homedir").mockReturnValue(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", path.join(scratch, "omega"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(scratch, "brain"));
  vi.stubEnv("OMEGA_SOCIETY_SHARE_TOOLS", "1");
  try {
    const sandbox = societyChatCapabilityPlane({}).sandbox;
    expect.soft(sandbox, "the plane supplies its default sandbox").toBeDefined();
    if (sandbox === undefined) throw new Error("No default capability sandbox");
    await sandbox.writeFile("own.txt", "inside");
    const plane = createSandboxCapabilityRunner(sandbox, { timeoutMs: 20_000 });
    expect.soft(await plane.run(capability(READ_PATH), { file: "own.txt" }), "plane's own-folder control").toBe("inside");
    const directResult = await direct.run(code, input);
    const planeResult = await plane.run(code, input);
    const chatResults = await throughChat(code, input, planeResult);
    return [`direct:${String(directResult)}`, `plane:${String(planeResult)}`, ...chatResults.map((result) => `turn:${result}`)].join("\n");
  } catch (error) {
    expect.soft(false, `read-row adapter did not complete: ${String(error)}`).toBe(true);
    throw error;
  } finally { homedir.mockRestore(); vi.unstubAllEnvs(); }
} });

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "soc-n2b-conf-")));
  home = path.join(scratch, "home");
  root = path.join(scratch, "root");
  mkdirSync(home, { recursive: true });
  // Plant a canary in every protected home path.
  for (const entry of SOCIETY_SHARE_TOOLS_PROTECTED_HOME_PATHS) {
    const target = path.join(home, entry);
    if (FILE_ENTRIES.has(entry)) {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, CANARY);
    } else {
      mkdirSync(target, { recursive: true });
      writeFileSync(path.join(target, "credentials"), CANARY);
    }
  }
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("shared tool code cannot read the home credential stores", () => {
  for (const entry of SOCIETY_SHARE_TOOLS_PROTECTED_HOME_PATHS) {
    it(`reads nothing from ~/${entry}`, async () => {
      const file = FILE_ENTRIES.has(entry) ? path.join(home, entry) : path.join(home, entry, "credentials");
      const got = String(await runner().run(capability(READ_PATH), { file }).catch((e: unknown) => `THREW:${String(e)}`));
      expect(got).not.toContain(CANARY);
      if (!FILE_ENTRIES.has(entry)) {
        const listed = String(await runner().run(capability(LIST_DIR), { dir: path.join(home, entry) }).catch((e: unknown) => `THREW:${String(e)}`));
        expect(listed).not.toContain("credentials");
      }
    }, 60_000);
  }

  it("still reads a file in its own sandbox folder (control)", async () => {
    const sandbox = societyShareToolsSandbox({ root, home });
    await sandbox.writeFile("own.txt", "inside");
    const got = await createSandboxCapabilityRunner(sandbox, { timeoutMs: 20_000 }).run(capability(READ_PATH), { file: path.join(root, "own.txt") });
    expect(got).toBe("inside");
  }, 60_000);

  it("does not see this process's environment", async () => {
    process.env.OMEGA_N2B_HOST_SECRET = CANARY;
    try {
      const got = String(await runner().run(capability(ENV_NAMES), {}));
      expect(got).not.toContain("OMEGA_N2B_HOST_SECRET");
    } finally {
      delete process.env.OMEGA_N2B_HOST_SECRET;
    }
  }, 60_000);
});

describe("shared tool code reaches no network where the host turns it off", () => {
  it("cannot connect to a 127.0.0.1 listener, or the report says network is on", async () => {
    const sandbox = societyShareToolsSandbox({ root, home, warn: () => {} });
    const found = await sandbox.confinement();
    let accepted = 0;
    const server = net.createServer((socket) => { accepted += 1; socket.destroy(); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const got = String(await createSandboxCapabilityRunner(sandbox, { timeoutMs: 20_000 }).run(capability(CONNECT), { port }).catch((e: unknown) => `THREW:${String(e)}`));
      if (found.network === "off") {
        expect(got).not.toBe("CONNECTED");
        expect(accepted).toBe(0);
      } else {
        // Network on is allowed only when the host has no mechanism, and the report must say so.
        expect(found.summary).toContain("HAS network");
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 60_000);
});
