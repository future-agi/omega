// The agent process Studio starts (fi-security review surface): no shell, a working directory inside the project, and
// an environment built by name only. These are the checks before anything starts, and what the process is given.
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BRIDGE_DATA_VARIABLE, BRIDGE_PORT_VARIABLE, BRIDGE_PROTOCOL_VARIABLE, BRIDGE_SERDE_RESTRICTED_VARIABLE, BRIDGE_TOKEN_VARIABLE } from "./protocol.js";
import { bridgeCommandProblem, bridgeEnvironment, bridgeVariableProblem, BRIDGE_PASSED_VARIABLES, startBridgeProcess, BridgeCommandError } from "./process.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function project(): string {
  const root = mkdtempSync(path.join(tmpdir(), "bridge-process-"));
  roots.push(root);
  mkdirSync(path.join(root, "agent"));
  return root;
}

describe("before the process starts", () => {
  it("takes an argument list, a working directory inside the project and variable names", () => {
    const root = project();
    expect(bridgeCommandProblem({ argv: ["python3", "-I", "server.py"], cwd: path.join(root, "agent"), env: ["ANTHROPIC_API_KEY"] }, root)).toBeUndefined();
    expect(bridgeCommandProblem({ argv: [], cwd: root, env: [] }, root)).toContain("1 to 64 items");
    expect(bridgeCommandProblem({ argv: ["python3", "a\u0000b"], cwd: root, env: [] }, root)).toContain("without NUL");
    expect(bridgeCommandProblem({ argv: ["python3"], cwd: path.dirname(root), env: [] }, root)).toContain("outside the project");
    expect(bridgeCommandProblem({ argv: ["python3"], cwd: path.join(root, "missing"), env: [] }, root)).toContain("does not exist");
  });

  it("refuses a working directory that leaves the project through a symlink", () => {
    const root = project();
    symlinkSync(tmpdir(), path.join(root, "out"));
    expect(bridgeCommandProblem({ argv: ["python3"], cwd: path.join(root, "out"), env: [] }, root)).toContain("outside the project");
  });

  it("never passes an Omega or Future AGI variable by name", () => {
    expect(bridgeVariableProblem("OPENAI_API_KEY")).toBeUndefined();
    for (const name of ["OMEGA_SERVE_TOKEN", "omega_managed_bearer", "FI_API_KEY", "fi_secret_key"]) expect(bridgeVariableProblem(name)).toContain("never given");
    expect(bridgeVariableProblem("NOT-A-NAME")).toContain("not a variable name");
  });
});

describe("what the process is given", () => {
  it("only the passed and named variables that are set, and the five OMEGA_BRIDGE_* ones, in a null-prototype object", () => {
    const from = Object.assign(Object.create({ INHERITED: "from-prototype" }) as Record<string, string>, {
      PATH: "/usr/bin", HOME: "/home/node", ANTHROPIC_API_KEY: "sk-ant-test-0000", UNLISTED: "no", OMEGA_SERVE_TOKEN: "sha256:x", FI_API_KEY: "no"
    });
    const env = bridgeEnvironment({ argv: ["x"], cwd: "/", env: ["ANTHROPIC_API_KEY", "INHERITED", "NOT_SET"] }, from, { port: 41234, token: "t".repeat(64) }, "/data/bridge/process");
    expect(Object.getPrototypeOf(env)).toBeNull();
    expect(Object.keys(env).sort()).toEqual(["ANTHROPIC_API_KEY", "HOME", BRIDGE_DATA_VARIABLE, BRIDGE_PORT_VARIABLE, BRIDGE_PROTOCOL_VARIABLE, BRIDGE_SERDE_RESTRICTED_VARIABLE, BRIDGE_TOKEN_VARIABLE, "PATH"].sort());
    expect(env[BRIDGE_PORT_VARIABLE]).toBe("41234");
    expect(env[BRIDGE_PROTOCOL_VARIABLE]).toBe("omega-bridge/1");
    expect(env[BRIDGE_DATA_VARIABLE]).toBe("/data/bridge/process");
    expect(env[BRIDGE_SERDE_RESTRICTED_VARIABLE]).toBe("1");
    expect(BRIDGE_PASSED_VARIABLES).toEqual(["PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR"]);
  });

  it("refuses to start a command the checks refuse, running nothing", async () => {
    const root = project();
    await expect(startBridgeProcess({
      command: { argv: ["python3"], cwd: path.dirname(root), env: [] }, root, dataDir: path.join(root, ".omega", "bridge", "process"), environment: {}
    })).rejects.toBeInstanceOf(BridgeCommandError);
  });

  it("many processes at once add one exit listener, which ends every one that is left", async () => {
    const root = project(), before = process.listeners("exit"), added = () => process.listeners("exit").filter((listener) => !before.includes(listener));
    const start = () => startBridgeProcess({
      command: { argv: [process.execPath, "-e", "setInterval(() => undefined, 1000)"], cwd: root, env: [] },
      root, dataDir: path.join(root, ".omega", "bridge", "process"), environment: {}
    });
    const started = [];
    for (let count = 0; count < 11; count++) started.push(await start());
    expect(added()).toHaveLength(1);
    started[0]!.stop();
    await started[0]!.exited;
    expect(added()).toHaveLength(1);
    if (process.platform !== "win32") added()[0]!(0);
    else for (const each of started) each.stop();
    for (const each of started.slice(1)) if (process.platform !== "win32") expect((await each.exited).signal).toBe("SIGKILL");
    await Promise.all(started.map((each) => each.exited));
    expect(added()).toHaveLength(0);
  }, 30_000);

  it("ROW28-S06 closes the output sink after both child pipes drain, even for a nonzero exit", async () => {
    const root = project();
    let seen = "";
    let closed = 0;
    const started = await startBridgeProcess({
      command: { argv: [process.execPath, "-e", 'process.stdout.write("stdout-tail"); process.stderr.write("stderr-tail"); process.exitCode = 7;'], cwd: root, env: [] },
      root, dataDir: path.join(root, ".omega", "bridge", "process"), environment: {},
      output: (text) => { expect(closed).toBe(0); seen += text; },
      outputClosed: () => {
        expect(seen).toContain("stdout-tail");
        expect(seen).toContain("stderr-tail");
        closed += 1;
      }
    });
    expect((await started.exited).code).toBe(7);
    expect(closed).toBe(1);
  });

  it("ROW28-R07 decodes interleaved UTF-8 chunks independently per pipe and flushes decoder tails", async () => {
    const root = project();
    const seen = { stdout: "", stderr: "" };
    let closed = false;
    const script = `
      process.stdout.write(Buffer.from([0xe2, 0x82]));
      setTimeout(() => {
        process.stderr.write("diagnostic ");
        process.stderr.write(Buffer.from([0xe2, 0x98]));
        setTimeout(() => {
          process.stdout.write(Buffer.from([0xac]));
          process.stderr.write(Buffer.from([0x83, 0xe2]));
        }, 40);
      }, 40);
    `;
    const started = await startBridgeProcess({
      command: { argv: [process.execPath, "-e", script], cwd: root, env: [] },
      root, dataDir: path.join(root, ".omega", "bridge", "process"), environment: {},
      output: (text, pipe = "stdout") => { expect(closed).toBe(false); seen[pipe] += text; },
      outputClosed: () => { closed = true; }
    });
    expect((await started.exited).code).toBe(0);
    expect(seen).toEqual({ stdout: "€", stderr: "diagnostic ☃�" });
    expect(closed).toBe(true);
  });

  it("runs the program itself, never through a shell: shell syntax in an argument is just text", async () => {
    const root = project();
    const seen: string[] = [];
    const started = await startBridgeProcess({
      command: { argv: [process.execPath, "-e", "process.stdout.write(process.argv[1] + '\\n' + Object.keys(process.env).sort().join(','))", "$(echo hi); exit 3"], cwd: root, env: [] },
      root, dataDir: path.join(root, ".omega", "bridge", "process"), environment: { PATH: process.env.PATH ?? "/usr/bin", SECRET_NOT_LISTED: "x" },
      output: (text) => { seen.push(text); }
    });
    const exit = await started.exited;
    expect(exit.code).toBe(0);
    const [argument, names] = seen.join("").split("\n");
    expect(argument).toBe("$(echo hi); exit 3");
    expect(names!.split(",")).not.toContain("SECRET_NOT_LISTED");
    expect(names!.split(",")).toContain(BRIDGE_TOKEN_VARIABLE);
    expect(started.lastLine()).toContain(BRIDGE_TOKEN_VARIABLE);
  });
});
