// Local deploy with declared LangGraph env names and an explicit --env-file, through the CLI with Docker mocked.
// The file's values go through the secret channel and are masked in container output.
// Every value is synthetic. A JSON witness of everything printed and handed over is written for the rig's value-free
// check (OMEGA_DOTENV_WITNESS_DIR), which scans it without this test's code.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(),
  deployLocalDocker: vi.fn(),
  readLocalRecord: vi.fn(() => undefined)
}));
const server = await import("@omega/agent-server");
const { deployCommand } = await import("./deploy-command.js");

const ALPHA = "synthetic-dotenv-alpha-value-31";
const BETA = "synthetic-dotenv-beta-value-32";
const dirs: string[] = [];
let root = "";

beforeEach(() => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-deploy-dotenv-")));
  dirs.push(dir);
  root = path.join(dir, "project");
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeLangGraph({ ALPHA: "", BETA: "" });
  writeFileSync(path.join(root, "agent.mjs"), "export const graph = {};\n");
  writeFileSync(path.join(root, "config/prod.vars"), `ALPHA=${ALPHA}\nBETA=${BETA}\n`);
  vi.mocked(server.deployLocalDocker).mockReset();
});
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function writeLangGraph(env: string | Record<string, string>): void {
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: "./agent.mjs:graph" }, env }));
}

describe("omega deploy --json and a langgraph.json refusal", () => {
  it("prints the refusal envelope on stdout under --json, with exit 1 and nothing on stderr", async () => {
    writeLangGraph("config/prod.vars");
    const out: string[] = [], err: string[] = [];
    const io = { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} };
    expect(await deployCommand(["--local-docker", "--project", root, "--json"], io)).toBe(1);
    expect(err).toEqual([]);
    expect(out).toHaveLength(1);
    const refusal = (JSON.parse(out[0]!) as { refusal: Record<string, unknown> }).refusal;
    expect(refusal).toMatchObject({ kind: "input", code: "DEPLOY_LANGGRAPH_JSON_INVALID", next: "change langgraph.json as above, then run omega deploy again." });
    expect(String(refusal.cause)).toContain("langgraph.json env names the dotenv file whose path is not shown (16 chars)");
    expect(server.deployLocalDocker).not.toHaveBeenCalled();
  });
});

describe("omega deploy --local-docker and LangGraph env declarations", () => {
  it("refuses a dotenv path before Docker, but allows an archive export without the file", async () => {
    writeLangGraph("config/prod.vars");
    const out: string[] = [], err: string[] = [];
    const io = { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} };
    expect(await deployCommand(["--local-docker", "--project", root], io)).toBe(1);
    expect(err).toEqual([
      'langgraph.json env names the dotenv file whose path is not shown (16 chars), which a local Docker bundle does not carry (it may hold secrets), so the deployed graphs cannot start. Fix: replace "env": "<path>" with an inline map that declares each name, for example "env": {"OPENAI_API_KEY": ""}, then pass the values with --env NAME=value or --secret NAME.',
      "Next: change langgraph.json as above, then run omega deploy again."
    ]);
    expect(server.deployLocalDocker).not.toHaveBeenCalled();
    expect(out).toEqual([]);

    expect(await deployCommand(["bundle", "--project", root, "--out", path.join(path.dirname(root), "project.tar.gz"), "--json"], io)).toBe(0);
    const bundle = JSON.parse(out.join("\n"));
    expect(bundle.files).not.toContain("config/prod.vars");
    expect(bundle.excluded).toContainEqual({ path: "config/prod.vars", reason: "secret" });
  });

  it.each([
    [undefined, [], {}],
    ['{"telemetry":false}', [], { OMEGA_TELEMETRY: "0" }],
    ['{"telemetry":false}', ["--env", "OMEGA_TELEMETRY=1"], {}],
  ])("hands the project's telemetry switch over as a default: %s %j", async (text, flags, expected) => {
    mkdirSync(path.join(root, ".omega"));
    if (text !== undefined) writeFileSync(path.join(root, ".omega/chat.config.json"), text);
    vi.mocked(server.deployLocalDocker).mockRejectedValueOnce(new server.LocalDeployError("stop here"));
    const err: string[] = [];
    await deployCommand(["--local-docker", "--project", root, ...flags], { print: () => {}, printError: (line: string) => { err.push(line); }, env: {} });
    const handed = vi.mocked(server.deployLocalDocker).mock.calls[0]![0];
    expect(handed.settingDefaults).toEqual(expected);
    expect(handed.env?.["OMEGA_TELEMETRY"]).toBe(flags.length === 0 ? undefined : "1");
    expect(err.filter((line) => line.startsWith("telemetry is off")).length).toBe(Object.keys(expected).length);
  });

  it("passes explicit file values only through the secret channel", async () => {
    vi.mocked(server.deployLocalDocker).mockRejectedValueOnce(new server.LocalDeployError("Revision 1 of demo did not become healthy: timeout", `booting with ${ALPHA}\n`));
    const out: string[] = [], err: string[] = [];
    const args = ["--local-docker", "--project", root, "--env-file", path.join(root, "config/prod.vars"), "--env", "MODE=fast"];
    const code = await deployCommand(args, { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} });
    expect(code).toBe(1);
    const handed = vi.mocked(server.deployLocalDocker).mock.calls[0]![0] as { secrets?: Record<string, string>; env?: Record<string, string> };
    expect(handed.secrets).toEqual({ ALPHA, BETA });
    expect(handed.env).toEqual({ MODE: "fast" });
    const text = [...out, ...err].join("\n");
    expect(err).toContain("sending keys: ALPHA, BETA (from config/prod.vars)");
    for (const value of [ALPHA, BETA]) {
      expect(text).not.toContain(value);
      expect(args.join(" ")).not.toContain(value);
      expect(JSON.stringify(handed.env)).not.toContain(value);
    }
    const witnessDir = process.env.OMEGA_DOTENV_WITNESS_DIR;
    if (witnessDir !== undefined && witnessDir !== "") {
      mkdirSync(witnessDir, { recursive: true });
      // The printed lines, argv and settings, which must hold no value; the secret channel is left out on purpose.
      writeFileSync(path.join(witnessDir, "dotenv-witness.json"), JSON.stringify({ printed: text, argv: args, settings: handed.env }, null, 1));
    }
  });
});
