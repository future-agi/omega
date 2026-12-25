// Executes the Python bridge fixtures the docs include, each at its bound pins (a venv from its hash lock, made by
// setup-venvs.sh), through its own driver and model stand-in: no key and no model network. The included file of each
// is named below; the driver runs the real project around it. Run after `pnpm build` (the bridge's dist assets).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const DIST = path.join(REPO, "packages/studio-adapter-bridge/dist");
const VENVS = process.env.OMEGA_PYTHON_FIXTURE_VENVS;
const at = (file) => path.join(REPO, file);
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const langgraphBoundArgs = (script, report) => (out) => [
  script, "--bridge-root", DIST,
  "--bootstrap", path.join(DIST, "omega_bridge/bootstrap.py"), "--fixture", at("sdks/python/omega_bridge/fixtures/langgraph-python"),
  "--registry-sha256", sha256(path.join(DIST, "omega_bridge/registry.py")),
  "--bootstrap-sha256", sha256(path.join(DIST, "omega_bridge/bootstrap.py")),
  "--adapter-sha256", sha256(path.join(DIST, "omega_bridge/adapters/langgraph.py")),
  "--out", path.join(out, report),
];

// Each case: the included file, then the driver command, run with the fixture's own venv Python. A unittest driver
// must also report exactly its `ran` tests and a plain OK, so zero discovered or skipped tests can never pass.
const CASES = [
  { name: "google-adk", included: "sdks/python/omega_bridge/fixtures/google-adk/project/my_agent/agent.py", ran: 8,
    args: () => ["sdks/python/omega_bridge/fixtures/google-adk/test_google_adk_bridge.py", "-v"] },
  { name: "openai-agents", included: "sdks/python/omega_bridge/fixtures/openai-agents/project/quickstart.py",
    args: (out) => ["sdks/python/omega_bridge/fixtures/openai-agents/tests/test_openai_agents.py", "--bridge-root", at("sdks/python"),
      "--bootstrap", at("sdks/python/omega_bridge/bootstrap.py"), "--out", path.join(out, "openai-agents.json")] },
  { name: "autogen", included: "sdks/python/omega_bridge/fixtures/autogen/project/quickstart.py", bridgeInSitePackages: true, ran: 15,
    env: (out) => ({ P53_OUTPUT: path.join(out, "autogen") }),
    args: () => ["-m", "unittest", "discover", "-s", at("sdks/python/omega_bridge/fixtures/autogen"), "-p", "test_agentchat.py", "-v"] },
  { name: "strands", included: "sdks/python/omega_bridge/fixtures/strands/project/quickstart/agent.py",
    args: () => ["sdks/python/omega_bridge/fixtures/strands/test_strands.py"] },
  { name: "langgraph-python", included: "sdks/python/omega_bridge/fixtures/langgraph-python/project/quickstart.py",
    args: (out) => ["sdks/python/omega_bridge/fixtures/langgraph-python/tests/test_langgraph.py", "--bridge-root", DIST,
      "--bootstrap", path.join(DIST, "omega_bridge/bootstrap.py"), "--out", path.join(out, "langgraph.json")] },
  // The Command envelope rows (goto, update pairs, refusals) against the same venv; the driver binds the installed bridge by sha256.
  { name: "langgraph-python", label: "langgraph-command-goto", included: "sdks/python/omega_bridge/fixtures/langgraph-python/project/quickstart.py",
    args: langgraphBoundArgs("sdks/python/omega_bridge/test_langgraph_command_goto.py", "langgraph-command-goto.json") },
  { name: "langgraph-python", label: "langgraph-run-parity", included: "sdks/python/omega_bridge/fixtures/langgraph-python/project/quickstart.py",
    title: "LangGraph runs respect native input, state, and resource lifetimes", ran: 4,
    args: langgraphBoundArgs("sdks/python/omega_bridge/test_langgraph_parity.py", "langgraph-parity.json") },
  { name: "langgraph-python", label: "error-text", included: "sdks/python/omega_bridge/fixtures/langgraph-python/project/quickstart.py",
    title: "an error names the field and the expectation, not the value", ran: 26,
    args: () => ["sdks/python/omega_bridge/test_error_text.py"] },
];
// Shown on their pages as inline code, not includes: reported as NOT_RUN with the reason, never counted as passing.
const NOT_RUN = {
  "claude-agent-sdk-python": "not included by the page; its real-runtime proof needs a read-only, network-less container",
  "pydantic-ai": "not included by the page"
};

/** Output is kept on failure only, tail-bounded, so a pass prints nothing a reader must scan. */
function run(python, args, env, cwd = REPO) {
  const result = spawnSync(python, ["-I", "-B", ...args], { cwd, env: { PATH: process.env.PATH, HOME: env.HOME, ...env }, encoding: "utf8", timeout: 900_000 });
  return { status: result.status, tail: `${result.stdout ?? ""}${result.stderr ?? ""}`.slice(-4000) };
}

test("every fixture case names an included file that exists, and the venvs were prepared", () => {
  assert.ok(VENVS, "OMEGA_PYTHON_FIXTURE_VENVS must name the directory setup-venvs.sh filled; absence is NOT_RUN, never a pass");
  for (const fixture of CASES) assert.ok(existsSync(at(fixture.included)), fixture.included);
  assert.ok(existsSync(at("sdks/python/omega_bridge/fixtures/callable/omega.studio.json")));
  assert.ok(existsSync(path.join(DIST, "runtimes.js")), "run `pnpm build` first");
});

for (const fixture of CASES) {
  test(`${fixture.label ?? fixture.name}: ${fixture.title ?? "the real project runs through the bridge with its stand-in model"}`, () => {
    const python = path.join(VENVS ?? "", fixture.name, "bin/python");
    assert.ok(existsSync(python), `${fixture.name} venv (setup-venvs.sh)`);
    const out = mkdtempSync(path.join(tmpdir(), `omega-pyfx-${fixture.label ?? fixture.name}-`));
    try {
      if (fixture.bridgeInSitePackages) {
        // The fixture's own recipe installs the checked-out bridge package unchanged into site-packages.
        const site = run(python, ["-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"], { HOME: out }).tail.trim();
        cpSync(at("sdks/python/omega_bridge"), path.join(site, "omega_bridge"), { recursive: true });
      }
      const result = run(python, fixture.args(out), { HOME: out, ...(fixture.env?.(out) ?? {}) });
      assert.equal(result.status, 0, `${fixture.name} exited ${result.status}:\n${result.tail}`);
      if (fixture.ran) assert.match(result.tail, new RegExp(`^Ran ${fixture.ran} tests? in [^\\n]*\\n+OK\\s*$`, "m"), result.tail);
    } finally { rmSync(out, { recursive: true, force: true }); }
  });
}

for (const [name, reason] of Object.entries(NOT_RUN)) test(`${name}: NOT_RUN`, { skip: `NOT_RUN: ${reason}` }, () => {});

test("callable: the included omega.studio.json command serves the agent and replays the first turn", async () => {
  const { bridgeEntryKind, startBridge } = await import(path.join(DIST, "index.js"));
  const root = mkdtempSync(path.join(tmpdir(), "omega-pyfx-callable-"));
  cpSync(at("sdks/python/omega_bridge/fixtures/callable"), root, { recursive: true });
  const manifest = JSON.parse(readFileSync(path.join(root, "omega.studio.json"), "utf8"));
  // The image path of the installed package is this checkout's built package; node is this Node.
  const argv = manifest.bridge.command.map((part) => part === "node" ? process.execPath
    : part.replace("/srv/omega/node_modules/@omega/studio-adapter-bridge/dist", DIST));
  const started = await startBridge({ source: { id: "bridge", module: "./omega.studio.json#bridge", argv, cwd: root, env: [] },
    root, dataRoot: path.join(root, ".omega/bridge"), timeoutMs: 20_000, environment: { PATH: process.env.PATH }, output: () => undefined });
  try {
    assert.equal(started.ok, true, "the callable bridge started");
    const body = bridgeEntryKind.load(started.values[0]);
    await body.fixture.app.runWorkflow(body.workflow, "My name is Ada.", { sessionId: "t" });
    const second = await body.fixture.app.runWorkflow(body.workflow, "What did I say first?", { sessionId: "t" });
    assert.deepEqual(second.output, { first: "My name is Ada.", current: "What did I say first?" });
  } finally {
    if (started.ok) { started.process.stop(); await started.process.exited; }
    rmSync(root, { recursive: true, force: true });
  }
});
