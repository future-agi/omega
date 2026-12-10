// The Project structure page: what `omega init` writes, what its .gitignore keeps out of git, how
// --sandbox changes the spec, and the validate, run, eval and first-run commands on the scaffold.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { describeSandboxNetworkNoneHost } from "@omega/core";
import { initSandboxFixLine, initSandboxRefusedLines } from "../../../packages/cli/src/init-wording.ts";
import { freshDir, omega } from "./omega-cli.ts";

function files(dir: string, root = dir): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path, root) : [relative(root, path)];
  });
}

const SCAFFOLD = [
  ".env.example",
  ".gitignore",
  ".npmrc",
  ".omega/first-run-evidence.json",
  ".omega/first-run.json",
  ".omega/framework/greeter/agents/greeter.json",
  ".omega/framework/greeter/evals/greeter-framework-greeter-agent-eval.json",
  ".omega/framework/greeter/omega.framework.json",
  ".omega/framework/greeter/optimizations/greeter-framework-greeter-agent-optimization.json",
  ".omega/framework/greeter/optimizations/greeter-framework-greeter-workflow-workflow-optimization.json",
  ".omega/framework/greeter/workflow-evals/greeter-framework-greeter-workflow-workflow-eval.json",
  ".omega/framework/greeter/workflows/greeter-workflow.json",
  "AGENTS.md",
  "README.md",
  "omega.agent.json",
  "omega.blueprint.json",
  "omega.capabilities.json",
  "omega.eval.json",
  "omega.simulation.json",
  "omega.workflow.json",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "quickstart.ts",
  "scripts/check-scaffold.ts",
  "skills.ts",
  "tools.ts",
  "tsconfig.json"
];

test("omega init greeter writes 28 files, and its .gitignore keeps runtime state out of git", (t) => {
  const home = freshDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const init = omega(["init", "greeter"], { cwd: home });
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /^Created greeter in .*greeter \(28 files, /m);
  // The Template line names the --category flag; the line under it is the smaller Python starter as a command, next to it.
  assert.match(init.stdout, /^Template: enterprise \(--category\), a support agent whose workflow asks for your approval\.$/m);
  assert.match(init.stdout, /^Smaller, in Python \(6 files\): omega init greeter-py --template langgraph-python$/m);
  const project = join(home, "greeter");
  assert.deepEqual(files(project).sort(), [...SCAFFOLD].sort());
  assert.equal(
    readFileSync(join(project, ".gitignore"), "utf8"),
    ".omega/*\n!.omega/first-run.json\n!.omega/first-run-evidence.json\n!.omega/framework/\nnode_modules/\ndist/\n.env\n"
  );
  // Check git's semantics, not just the pattern: nested conversation records must stay ignored.
  const env = { ...process.env, HOME: home, OMEGA_HOME: join(home, ".omega"), OMEGA_BRAIN_DIR: join(home, "brain"), GIT_CONFIG_NOSYSTEM: "1" };
  execFileSync("git", ["init", "--quiet", project], { env });
  const ignored = [".omega/chat-sessions.v2/records/run.json", ".omega/chat-memory.json", ".omega/workspace/file"];
  assert.deepEqual(execFileSync("git", ["-C", project, "check-ignore", "--no-index", ...ignored], { env, encoding: "utf8" }).trim().split("\n"), ignored);
  const spec = JSON.parse(readFileSync(join(project, "omega.agent.json"), "utf8"));
  assert.equal(spec.model, "echo");
  // The default is the local sandbox with no network wherever a local sandbox can hold that. Where it
  // cannot (Ubuntu 24.04's default, Windows) and Docker answers, it is
  // a Docker sandbox with no network; the one Sandbox: line says which.
  const host = describeSandboxNetworkNoneHost();
  const onDocker = !host.enforceable && host.docker?.usable === true;
  const sandboxLines = init.stdout.split("\n").filter((line) => line.startsWith("Sandbox:"));
  assert.equal(sandboxLines.length, 1);
  // The policy as written: no secretEnv, so commands never see the model key; locally, no container image.
  assert.deepEqual(spec.sandbox, {
    mode: onDocker ? "docker" : "local",
    ...(onDocker ? { image: "node:22-bookworm" } : {}),
    root: ".omega/workspace",
    network: "none",
    timeoutMs: 60000,
    inheritEnv: false,
    commandAllowlist: ["node", "python3"]
  });
  const refusedHere = !onDocker && !host.enforceable;
  // Where the host refuses: the cause line, then why Docker can't take over, then this host's one fix.
  const refused = refusedHere ? initSandboxRefusedLines(host) : undefined;
  assert.match(sandboxLines[0]!, onDocker ? /^Sandbox: docker \(node:22-bookworm\), network none: / : host.enforceable ? /^Sandbox: local \(host-local; / : /^Sandbox: the agent's shell commands can't run here: .+\.$/);
  if (refused) {
    assert.equal(sandboxLines[0], refused[0], init.stdout);
    // The two refused lines start the Sandbox section, the fix line comes third, then the Checks line follows.
    const lines = init.stdout.split("\n");
    const at = lines.indexOf(sandboxLines[0]!);
    const abs = `'${join(home, "greeter").replace(/'/g, "'\\''")}'`;
    assert.deepEqual(lines.slice(at, at + 2), [...refused], init.stdout);
    assert.equal(lines[at + 2], initSandboxFixLine(host, `omega init ${abs} --force`, `omega init ${abs} --sandbox none --force`), init.stdout);
    assert.match(lines[at + 3]!, /^Checks: /);
    // The sysctl fix stays in the README; stdout never prints it.
    assert.doesNotMatch(init.stdout, /sudo/);
  }
  // Where the host refuses the local sandbox's commands, the reason and the fix are in the README (and in --json).
  if (refusedHere) assert.match(readFileSync(join(project, "README.md"), "utf8"), /^Sandbox: local, network none cannot be enforced on this host .* Fix: /m);
  // There the README gives one cause and one fix for each sandbox, safest first: none first, the local one omega init wrote last.
  if (refusedHere) {
    const readme = readFileSync(join(project, "README.md"), "utf8");
    assert.match(readme, /\nOne cause and one fix for each sandbox, safest first for this host\. /);
    const section = readme.slice(readme.indexOf("\n## Sandbox\n"), readme.indexOf("\n## ", readme.indexOf("\n## Sandbox\n") + 1));
    const bullets = section.split("\n").filter((line) => line.startsWith("- **"));
    assert.ok(bullets[0]?.startsWith("- **none**"), section);
    assert.match(bullets.at(-1)!, /^- \*\*local\*\* \(what `omega init` wrote\): .+/);
    assert.doesNotMatch(section, /safer/i);
    assert.doesNotMatch(readme, /Pick one fix, safest first/);
  }
  // omega init creates the sandbox root, owner-only, so the first command has a directory to run in.
  const workspace = statSync(join(project, ".omega", "workspace"));
  assert.ok(workspace.isDirectory());
  assert.equal(workspace.mode & 0o777, 0o700);
});

test("validate, run and eval pass on the scaffold with the echo model, and first-run status reports the verdict omega init recorded", (t) => {
  const home = freshDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(omega(["init", "greeter"], { cwd: home }).status, 0);
  const project = join(home, "greeter");

  const validate = omega(["validate", "--spec", "omega.agent.json"], { cwd: project, home });
  assert.equal(validate.status, 0);
  assert.equal(validate.stdout.trim(), "AgentSpec valid: omega.agent.json");

  const run = omega(["run", "--spec", "omega.agent.json", "--input", "hello"], { cwd: project, home });
  assert.equal(run.status, 0);
  assert.equal(run.stdout.trim(), "Echo: hello");

  const evaluation = omega(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json"], { cwd: project, home });
  assert.equal(evaluation.status, 0);
  assert.match(evaluation.stdout, /^Result: passed \(6\/6 cases, score 1\.000\)$/m);

  // omega first-run status reports the verdict omega init recorded: where this host refuses network
  // "none" for the local sandbox and Docker cannot hold it, init kept that sandbox and recorded it blocked, and status
  // says blocked and exits 1; everywhere else it is ready.
  const host = describeSandboxNetworkNoneHost();
  const refused = !host.enforceable && host.docker?.usable !== true;
  const status = omega(["first-run", "status"], { cwd: project, home });
  assert.equal(status.status, refused ? 1 : 0, status.stdout);
  assert.match(
    status.stdout,
    refused
      ? /^First-run status: blocked \(3 of 5 ready; to review: release packet; blocked: sandbox posture\)$/m
      : /^First-run status: ready \(4 of 5 ready; to review: release packet\)$/m
  );
  assert.match(status.stdout, refused ? /^blocked Sandbox Posture$/m : /^ready Sandbox Posture$/m);
  // One count rule: on the same host, status's first line counts what omega init's "Checks:" line counts.
  // The Checks line is the count of deploy checks ready, that they are needed only before a deploy, then where the details are.
  const again = omega(["init", "greeter-again"], { cwd: home });
  assert.equal(/^First-run status: \w+ \((\d+ of \d+) ready/m.exec(status.stdout)?.[1], /^Checks: (\d+ of \d+) deploy checks ready(?: \(needed only before you deploy, not to try the agent\))?\. Details: omega first-run status$/m.exec(again.stdout)?.[1], again.stdout);

  // Running the agent wrote nothing that git would pick up: validate, run and eval keep no state here.
  assert.deepEqual(files(project).sort(), [...SCAFFOLD].sort());
});

test("--sandbox chooses the sandbox the spec asks for", (t) => {
  const home = freshDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sandboxOf = (mode: string) => {
    assert.equal(omega(["init", `agent-${mode}`, "--sandbox", mode], { cwd: home }).status, 0);
    return JSON.parse(readFileSync(join(home, `agent-${mode}`, "omega.agent.json"), "utf8")).sandbox;
  };
  assert.deepEqual(sandboxOf("none"), { mode: "none" });
  const local = sandboxOf("local");
  assert.equal(local.mode, "local");
  assert.equal(local.root, ".omega/workspace");
  assert.equal(local.network, "none");
  const docker = sandboxOf("docker");
  assert.equal(docker.mode, "docker");
  // root is the host directory in the project; the container sees it at containerWorkspaceRoot.
  assert.equal(docker.root, ".omega/workspace");
  assert.equal(docker.containerWorkspaceRoot, "/workspace");
  assert.equal(docker.network, "full");
  assert.equal(docker.image, "omega-agent-sandbox:latest");
  // auto keeps the sandbox the brief compiler chose; for this brief that is the Docker sandbox.
  assert.deepEqual(sandboxOf("auto"), docker);
  const remote = omega(["init", "agent-remote", "--sandbox", "remote", "--sandbox-provider", "daytona"], { cwd: home });
  assert.equal(remote.status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(home, "agent-remote", "omega.agent.json"), "utf8")).sandbox, { mode: "remote", provider: "daytona", network: "full", timeoutMs: 60000, commandAllowlist: ["node", "python3"] });
  const refused = omega(["init", "agent-bad", "--sandbox", "remote", "--sandbox-provider", "nope"], { cwd: home });
  assert.equal(refused.status, 1);
  assert.match(refused.stdout + refused.stderr, /Invalid --sandbox-provider value "nope"/);
});

test("omega run registers only echo: a spec naming a vendor model is refused unless --backend names one", (t) => {
  const home = freshDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(
    join(home, "omega.agent.json"),
    JSON.stringify({ id: "helper", name: "Helper", instructions: "Answer in one sentence.", model: "openai:gpt-4o-mini" })
  );
  const refused = omega(["run", "--spec", "omega.agent.json", "--input", "hello"], { cwd: home });
  assert.equal(refused.status, 1);
  assert.match(refused.stdout + refused.stderr, /^omega run: no provider for model openai:gpt-4o-mini; pass --backend openai --model gpt-4o-mini, or set the spec's model to echo for a local check\.$/m);

  const onEcho = omega(["run", "--spec", "omega.agent.json", "--input", "hello", "--backend", "echo"], { cwd: home });
  assert.equal(onEcho.status, 0, onEcho.stderr);
  assert.equal(onEcho.stdout.trim(), "Echo: hello");
});
