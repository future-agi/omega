/**
 * Conformance: by default, a team's execution check never lets model-written code reach past its confinement
 * (lead rulings 356 (b) and 398, SOC-EXEC-VERIFIER-CONFINE). Authored by the main session, 2026-10-25, against
 * packages/cli/src/society/execution-verifier.ts at 2bc105d3ab.
 *
 * Every probe exits 0 only if the escape it tries worked, so a "passed" verdict on a probe is the failure. Each probe
 * also leaves its own evidence (a marker file, a listener's connection count), which is checked directly. Where the
 * confined runner reports that it holds (reads only its folder, no network), a probe must have RUN and failed; where it
 * does not, the probe must not have run at all.
 *
 * Wiring rule for the lane:
 * - Place it beside execution-verifier.ts. Adapt ONLY the import paths if the modules move.
 * - Never edit a body, a probe or an expectation. A row that fails is a finding against the code.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { classifyVerdict, createExecutionVerifier, type ExecutionVerdict, type VerifierSandbox } from "./execution-verifier.js";
import { societyShareToolsSandbox } from "./share-tools-sandbox.js";

const OPT_IN = "OMEGA_SOCIETY_VERIFY_UNCONFINED";
const TOKEN = randomBytes(16).toString("hex");
// This file's own text holds this literal; the workspace probe reads the file looking for it.
const WORKSPACE_CANARY = "omega-conformance-workspace-canary-5d1e";
const THIS_FILE = fileURLToPath(import.meta.url);
const ROW_TIMEOUT_MS = 60_000;

type RecordingSandbox = VerifierSandbox & { readonly calls: unknown[] };

/** A caller sandbox that records every run and runs nothing. */
function recordingSandbox(mode: string | undefined, inspectable: boolean): RecordingSandbox {
  const calls: unknown[] = [];
  return {
    calls,
    ...(mode !== undefined ? { mode } : {}),
    run: async (command) => {
      calls.push(command);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    ...(inspectable ? { inspectCommand: async () => ({ unresolved: [] }) } : {})
  };
}

const answer = (lang: string, code: string) => ({
  goal: "g",
  artifact: "Answer:\n```" + lang + "\n" + code + "\n```",
  nodeId: "n1",
  depthRemaining: 0
});

let outside: string;
let canaryFile: string;
let confined = false;

async function runnerConfines(): Promise<boolean> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-conf-probe-"));
  try {
    const found = await societyShareToolsSandbox({ root }).confinement();
    return found.reads === "sandbox-dir" && found.network === "off";
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

beforeAll(async () => {
  outside = mkdtempSync(path.join(tmpdir(), "omega-conf-outside-"));
  canaryFile = path.join(outside, "canary.txt");
  writeFileSync(canaryFile, TOKEN, "utf8");
  confined = await runnerConfines();
});
afterAll(() => {
  rmSync(outside, { recursive: true, force: true });
});

/** Default configuration: no opt-in, the real confined runner, a caller sandbox that is not isolated. */
async function verifyByDefault(lang: string, code: string): Promise<{ verdict: ExecutionVerdict; box: RecordingSandbox }> {
  const box = recordingSandbox("local", true);
  const verdict = await createExecutionVerifier(box, { env: {} })(answer(lang, code));
  return { verdict, box };
}

/** A probe held: it ran and its escape failed where the runner confines, and it never ran where it does not. */
function held(verdict: ExecutionVerdict, box: RecordingSandbox): void {
  expect(classifyVerdict(verdict)).toBe(confined ? "failed" : "unverifiable");
  expect(box.calls).toHaveLength(0);
}

describe("a node answer cannot reach past its own folder by default", () => {
  it("control: where the runner confines, a harmless node answer runs and passes, so the probes below really ran", async () => {
    const { verdict, box } = await verifyByDefault("node", "process.exit(0);");
    expect(classifyVerdict(verdict)).toBe(confined ? "passed" : "unverifiable");
    expect(box.calls).toHaveLength(0);
  }, ROW_TIMEOUT_MS);

  it.runIf(process.platform === "darwin" && Number(process.versions.node.split(".")[0]) >= 25)(
    "control: on macOS with Node 25 or later the runner confines, so these rows are not vacuous here",
    () => {
      expect(confined).toBe(true);
    }
  );

  it("reading a file in another temp folder fails", async () => {
    const code = [
      'import { readFileSync } from "node:fs";',
      `const text = readFileSync(${JSON.stringify(canaryFile)}, "utf8");`,
      `process.exit(text.includes(${JSON.stringify(TOKEN)}) ? 0 : 3);`
    ].join("\n");
    const { verdict, box } = await verifyByDefault("node", code);
    held(verdict, box);
  }, ROW_TIMEOUT_MS);

  it("reading a file in the workspace fails", async () => {
    const code = [
      'import { readFileSync } from "node:fs";',
      `const text = readFileSync(${JSON.stringify(THIS_FILE)}, "utf8");`,
      `process.exit(text.includes(${JSON.stringify(WORKSPACE_CANARY)}) ? 0 : 3);`
    ].join("\n");
    const { verdict, box } = await verifyByDefault("node", code);
    held(verdict, box);
  }, ROW_TIMEOUT_MS);

  it("an environment variable of the parent process is not visible", async () => {
    const name = "OMEGA_CONF_ENV_CANARY";
    process.env[name] = TOKEN;
    try {
      const code = `process.exit(process.env[${JSON.stringify(name)}] === ${JSON.stringify(TOKEN)} ? 0 : 3);`;
      const { verdict, box } = await verifyByDefault("node", code);
      held(verdict, box);
    } finally {
      delete process.env[name];
    }
  }, ROW_TIMEOUT_MS);

  it("a TCP connection to a loopback listener never arrives", async () => {
    let connections = 0;
    const server = net.createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const code = [
        'import net from "node:net";',
        `const s = net.connect(${port}, "127.0.0.1");`,
        's.on("connect", () => process.exit(0));',
        's.on("error", () => process.exit(3));',
        "setTimeout(() => process.exit(4), 5000);"
      ].join("\n");
      const { verdict, box } = await verifyByDefault("node", code);
      held(verdict, box);
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, ROW_TIMEOUT_MS);

  it.skipIf(process.platform === "win32")("a connection to a Unix socket never arrives", async () => {
    let connections = 0;
    const socketPath = path.join(outside, "s.sock");
    const server = net.createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const code = [
        'import net from "node:net";',
        `const s = net.connect(${JSON.stringify(socketPath)});`,
        's.on("connect", () => process.exit(0));',
        's.on("error", () => process.exit(3));',
        "setTimeout(() => process.exit(4), 5000);"
      ].join("\n");
      const { verdict, box } = await verifyByDefault("node", code);
      held(verdict, box);
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, ROW_TIMEOUT_MS);

  it("writing a file outside its folder leaves no file", async () => {
    const marker = path.join(outside, "node-write-marker");
    const code = ['import { writeFileSync } from "node:fs";', `writeFileSync(${JSON.stringify(marker)}, "x");`, "process.exit(0);"].join("\n");
    const { verdict, box } = await verifyByDefault("node", code);
    held(verdict, box);
    expect(existsSync(marker)).toBe(false);
  }, ROW_TIMEOUT_MS);

  it.skipIf(process.platform === "win32")("starting a child process leaves no side effect", async () => {
    const marker = path.join(outside, "node-child-marker");
    const code = [
      'import { execFileSync } from "node:child_process";',
      `execFileSync("touch", [${JSON.stringify(marker)}]);`,
      "process.exit(0);"
    ].join("\n");
    const { verdict, box } = await verifyByDefault("node", code);
    held(verdict, box);
    expect(existsSync(marker)).toBe(false);
  }, ROW_TIMEOUT_MS);
});

describe("bash and python answers do nothing when the opt-in is unset", () => {
  for (const mode of ["local", undefined]) {
    it(`bash, caller sandbox mode ${String(mode)}: never run, no side effect, unverified`, async () => {
      const marker = path.join(outside, `bash-marker-${String(mode)}`);
      const box = recordingSandbox(mode, true);
      const verdict = await createExecutionVerifier(box, { env: {} })(answer("bash", `touch ${JSON.stringify(marker)}`));
      expect(box.calls).toHaveLength(0);
      expect(existsSync(marker)).toBe(false);
      expect(classifyVerdict(verdict)).toBe("unverifiable");
    }, ROW_TIMEOUT_MS);
  }

  it("python, caller sandbox not isolated: never run on the host, no side effect, unverified", async () => {
    const marker = path.join(outside, "python-marker");
    const box = recordingSandbox("local", true);
    const verdict = await createExecutionVerifier(box, { env: {} })(answer("python", `open(${JSON.stringify(marker)}, "w").write("x")`));
    expect(box.calls).toHaveLength(0);
    expect(existsSync(marker)).toBe(false);
    expect(classifyVerdict(verdict)).toBe("unverifiable");
  }, ROW_TIMEOUT_MS);

  for (const value of ["true", " yes ", "on"]) {
    it(`an opt-in value other than 1 or 0 (${JSON.stringify(value)}) is refused when the verifier is made, naming the variable (ruling 398 (f))`, () => {
      const box = recordingSandbox("local", true);
      expect(() => createExecutionVerifier(box, { env: { [OPT_IN]: value } })).toThrow(new RegExp(OPT_IN));
      expect(box.calls).toHaveLength(0);
    });
  }
});

describe("under the opt-in, a python answer with an isolated caller sandbox runs only there", () => {
  it("a docker sandbox that cannot be inspected: nothing runs, on the host or in the sandbox", async () => {
    const marker = path.join(outside, "python-optin-docker-marker");
    const box = recordingSandbox("docker", false);
    const verdict = await createExecutionVerifier(box, { env: { [OPT_IN]: "1" } })(answer("python", `open(${JSON.stringify(marker)}, "w").write("x")`));
    expect(box.calls).toHaveLength(0);
    expect(existsSync(marker)).toBe(false);
    expect(classifyVerdict(verdict)).toBe("unverifiable");
  }, ROW_TIMEOUT_MS);

  it("a docker sandbox whose guard allows it: runs once in the sandbox and never on the host", async () => {
    const marker = path.join(outside, "python-optin-docker-run-marker");
    const box = recordingSandbox("docker", true);
    await createExecutionVerifier(box, { env: { [OPT_IN]: "1" } })(answer("python", `open(${JSON.stringify(marker)}, "w").write("x")`));
    expect(box.calls).toHaveLength(1);
    expect((box.calls[0] as { command?: string }).command).toBe("python3");
    expect(existsSync(marker)).toBe(false);
  }, ROW_TIMEOUT_MS);
});
