import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  resetSandboxDockerProbeForTests,
  type AgentBuilderFirstRunProof,
  type SandboxDockerProbe,
  type SandboxNetworkNoneHostInput
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { firstRunCommand, type FirstRunStatusResult } from "./first-run-command.js";
import { firstRunChecksSummary } from "./first-run-checks.js";
import { initCommand } from "./init-command.js";
import { expectedInitChecksLine } from "./init-checks-line.test-helper.js";

// Lead ruling 238 (M1), FIRST-RUN-STATUS: a release blocker of the ruling 232 class. At c854dfa34 `omega init` on a host
// that refuses network "none" for a local sandbox recorded the sandbox-posture item `blocked` in .omega/first-run.json and
// printed "First-run checks: 2 of 5 ready; to review: ..., sandbox posture, ...", while `omega first-run status`
// re-evaluated that item from the spec alone and printed "First-run status: ready (5/5 ready, ...)" and
// "ready Sandbox Posture". Now status reports the verdict init recorded, re-evaluates the sandbox with init's own host
// check through the same host seam, and shows a change from the recorded verdict only with what was recorded and why.
// Both commands run in-process, each given the host through its seam (no namespace or docker probe runs here).

const RESTRICTED = () => ({
  ok: false as const,
  reason: "an unprivileged network namespace could not be created; this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces",
  restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
});
const HOLDS = () => ({ ok: true as const, executable: "/usr/bin/unshare", args: ["--user", "--map-current-user", "--net", "--"] });
const NO_DOCKER: SandboxDockerProbe = { usable: false, reason: "no docker executable on PATH" };
const REMAP_DAEMON: SandboxDockerProbe = {
  usable: false,
  reason: "this Docker daemon remaps user namespaces, so the container cannot write its owner-only root",
  serverVersion: "29.2.1",
  userNamespaceRemap: true
};
const DOCKER_ANSWERS: SandboxDockerProbe = { usable: true, serverVersion: "29.2.1" };
const NOT_ASKED = (): SandboxDockerProbe => {
  throw new Error("Docker was asked on a host that holds network none");
};

const UBUNTU_NO_DOCKER: SandboxNetworkNoneHostInput = { platform: "linux", probeNamespace: RESTRICTED, probeDocker: () => NO_DOCKER };
const UBUNTU_REMAP: SandboxNetworkNoneHostInput = { platform: "linux", probeNamespace: RESTRICTED, probeDocker: () => REMAP_DAEMON };
const LINUX_HOLDS: SandboxNetworkNoneHostInput = { platform: "linux", probeNamespace: HOLDS, probeDocker: NOT_ASKED };
const UBUNTU_DOCKER: SandboxNetworkNoneHostInput = { platform: "linux", probeNamespace: RESTRICTED, probeDocker: () => DOCKER_ANSWERS };

const REFUSING: ReadonlyArray<readonly [string, SandboxNetworkNoneHostInput]> = [
  ["Ubuntu with AppArmor's user-namespace restriction and no Docker", UBUNTU_NO_DOCKER],
  ["Ubuntu with AppArmor's user-namespace restriction and a userns-remap daemon", UBUNTU_REMAP]
];
const HEALTHY: ReadonlyArray<readonly [string, SandboxNetworkNoneHostInput]> = [
  ["Linux where a local sandbox holds network none", LINUX_HOLDS],
  ["Ubuntu where Docker answers (omega init writes a docker sandbox)", UBUNTU_DOCKER]
];

const SEE_DOCS = " See docs/public-docs/get-started/project-structure.md#the-launch-checklist.";
const ECHO_COMPLETE = "echo model uses the local provider and does not require an external model secret";
const HOLDS_SUMMARY = 'network "none": a local sandbox enforces it on this host (linux-network-namespace)';

const created: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  resetSandboxDockerProbeForTests();
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function project(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-238-first-run-"));
  created.push(directory);
  return path.join(directory, "desk");
}

async function init(target: string, host: SandboxNetworkNoneHostInput, extra: readonly string[] = []): Promise<string> {
  let stdout = "";
  let stderr = "";
  const code = await initCommand([target, ...extra], {
    stdout: { write: (chunk: string) => void (stdout += chunk) },
    stderr: { write: (chunk: string) => void (stderr += chunk) },
    sandboxNetworkHost: host,
    // The pinned pnpm, so the human summary never asks the machine's own pnpm.
    pnpmVersion: () => "10.12.1"
  });
  expect(code, stderr).toBe(0);
  return stdout;
}

async function status(target: string, host: SandboxNetworkNoneHostInput): Promise<{ code: number; text: string; lines: string[] }> {
  let text = "";
  const code = await firstRunCommand(["status", "--dir", target], {
    stdout: { write: (chunk: string) => void (text += chunk) },
    stderr: { write: () => undefined },
    sandboxNetworkHost: host
  });
  return { code, text, lines: text.split("\n") };
}

async function statusJson(target: string, host: SandboxNetworkNoneHostInput): Promise<{ code: number; result: FirstRunStatusResult }> {
  let text = "";
  const code = await firstRunCommand(["status", "--dir", target, "--json"], {
    stdout: { write: (chunk: string) => void (text += chunk) },
    stderr: { write: () => undefined },
    sandboxNetworkHost: host
  });
  return { code, result: JSON.parse(text) as FirstRunStatusResult };
}

async function evidence(target: string, args: readonly string[]): Promise<void> {
  const code = await firstRunCommand(["evidence", "--dir", target, ...args, "--json"], {
    stdout: { write: () => undefined },
    stderr: { write: () => undefined }
  });
  expect(code).toBe(0);
}

async function recordedFirstRun(target: string): Promise<AgentBuilderFirstRunProof> {
  return JSON.parse(await readFile(path.join(target, ".omega/first-run.json"), "utf8")) as AgentBuilderFirstRunProof;
}

/**
 * What omega init recorded in `target`'s .omega/first-run.json, worded by the one rule (firstRunChecksSummary). Walk 2
 * S2: init's own `Checks:` line in `stdout` prints only its count, which is held here.
 */
function initChecks(stdout: string, target: string): string {
  const items = (JSON.parse(readFileSync(path.join(target, ".omega", "first-run.json"), "utf8")) as AgentBuilderFirstRunProof).items;
  const recorded = firstRunChecksSummary(items);
  expect(stdout.split("\n").filter((entry) => entry.startsWith("Checks: "))).toEqual([expectedInitChecksLine(items)]);
  return recorded.summary;
}

/** The lines printed under an item, up to the next item line. */
function linesUnder(lines: readonly string[], itemLine: string): string[] {
  const at = lines.indexOf(itemLine);
  expect(at, `no line "${itemLine}"`).toBeGreaterThan(-1);
  const under: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (!line.startsWith("   ")) break;
    under.push(line);
  }
  return under;
}

const item = (result: FirstRunStatusResult, id: string) => result.items.find((entry) => entry.id === id)!;

describe("omega first-run status reports the verdict omega init recorded (lead ruling 238 M1)", () => {
  it.each(REFUSING)("on %s: blocked, with init's reason and fix, and the counts omega init printed (ready at c854dfa34)", async (_name, host) => {
    const target = await project();
    const printed = await init(target, host);
    const firstRun = await recordedFirstRun(target);
    const posture = firstRun.items.find((entry) => entry.id === "sandbox-posture")!;
    expect(posture.status).toBe("blocked");

    const { code, text, lines } = await status(target, host);
    expect(lines[0]).toBe("First-run status: blocked (3 of 5 ready; to review: release packet; blocked: sandbox posture)");
    expect(code).toBe(1);
    expect(lines).toContain(`Setup progress: ${firstRun.score}%`);
    expect(lines).toContain(`Recorded by omega init: ${initChecks(printed, target)}`);
    expect(initChecks(printed, target)).toBe("3 of 5 ready; to review: release packet; blocked: sandbox posture");
    expect(text).not.toContain("ready Sandbox Posture");
    expect(linesUnder(lines, "blocked Sandbox Posture")).toEqual([
      `   omega init recorded blocked: ${posture.detail}`,
      `   next: ${posture.next}${SEE_DOCS}`,
      "   missing: network \"none\" enforcement on this host (kernel.apparmor_restrict_unprivileged_userns=1 restricts unprivileged user namespaces)"
    ]);

    const json = await statusJson(target, host);
    expect(json.code).toBe(1);
    expect(json.result).toMatchObject({
      state: "blocked",
      score: firstRun.score,
      readyItems: 3,
      reviewItems: 1,
      blockedItems: 1,
      totalItems: 5,
      recorded: { readyItems: 3, reviewItems: 1, blockedItems: 1, totalItems: 5, summary: initChecks(printed, target) },
      nextItemId: "sandbox-posture"
    });
    expect(item(json.result, "sandbox-posture")).toMatchObject({
      postureStatus: "blocked",
      state: "blocked",
      detail: posture.detail,
      next: `${posture.next}${SEE_DOCS}`
    });
    expect(item(json.result, "sandbox-posture").change).toBeUndefined();
    // Every item status counts blocked is one init recorded blocked, and the other way round.
    expect(json.result.items.filter((entry) => entry.state === "blocked").map((entry) => entry.id))
      .toEqual(firstRun.items.filter((entry) => entry.status === "blocked").map((entry) => entry.id));
    expect(json.result.lifecycle.find((stage) => stage.id === "connect")).toMatchObject({ state: "blocked", blockedItems: 1 });
  });

  it.each(HEALTHY)("control on %s: ready, as at c854dfa34", async (_name, host) => {
    const target = await project();
    await init(target, host);
    const { code, lines } = await status(target, host);
    expect(code).toBe(0);
    expect(lines[0]).toBe("First-run status: ready (4 of 5 ready; to review: release packet)");
    expect(lines).toContain("ready Sandbox Posture");
    expect(linesUnder(lines, "ready Sandbox Posture")).toEqual([]);
    const json = await statusJson(target, host);
    expect(item(json.result, "sandbox-posture")).toMatchObject({ postureStatus: "ready", state: "ready" });
    expect(item(json.result, "sandbox-posture").change).toBeUndefined();
  });

  it.each([...HEALTHY, ...REFUSING])("on %s: prints the line omega init printed, from what it recorded", async (_name, host) => {
    const target = await project();
    const printed = await init(target, host);
    const { lines } = await status(target, host);
    expect(lines[2]).toBe(`Recorded by omega init: ${initChecks(printed, target)}`);
    const json = await statusJson(target, host);
    expect(json.result.recorded.summary).toBe(initChecks(printed, target));
  });

  it("a changed host: recorded blocked, and this host now holds network none: ready, with what init recorded and why", async () => {
    const target = await project();
    const printed = await init(target, UBUNTU_NO_DOCKER);
    const { code, lines } = await status(target, LINUX_HOLDS);
    expect(linesUnder(lines, "ready Sandbox Posture")).toEqual([`   omega init recorded blocked; now ready: ${HOLDS_SUMMARY}`]);
    expect(code).toBe(0);
    expect(lines[0]).toBe("First-run status: ready (4 of 5 ready; to review: release packet)");
    expect(lines).toContain(`Recorded by omega init: ${initChecks(printed, target)}`);
    const json = await statusJson(target, LINUX_HOLDS);
    expect(item(json.result, "sandbox-posture").change).toEqual({ recorded: "blocked", now: "ready", reason: HOLDS_SUMMARY });
    expect(json.result).toMatchObject({ state: "ready", blockedItems: 0, recorded: { blockedItems: 1 } });
  });

  it("a changed host: recorded ready, and this host now refuses network none: blocked, with the host's reason and fix", async () => {
    const target = await project();
    await init(target, LINUX_HOLDS);
    const { code, lines } = await status(target, UBUNTU_NO_DOCKER);
    expect(lines[0]).toBe("First-run status: blocked (3 of 5 ready; to review: release packet; blocked: sandbox posture)");
    expect(code).toBe(1);
    const json = await statusJson(target, UBUNTU_NO_DOCKER);
    const posture = item(json.result, "sandbox-posture");
    expect(posture.change).toMatchObject({ recorded: "ready", now: "blocked" });
    expect(posture.change?.reason).toMatch(
      /^network "none": a local sandbox cannot enforce it on this host \(kernel\.apparmor_restrict_unprivileged_userns=1 restricts unprivileged user namespaces\), so its shell commands will be refused\. Fix: /u
    );
    expect(posture.next).toBe(
      "Fix: install Docker and re-run omega init (without --sandbox local), which then writes a docker sandbox, " +
        "or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, " +
        'or opt in to full network by setting "network": "full" in omega.agent.json.' +
        SEE_DOCS
    );
    expect(linesUnder(lines, "blocked Sandbox Posture")[0]).toBe(`   omega init recorded ready; now blocked: ${posture.change?.reason}`);
  });

  it("a host where Docker now answers keeps the recorded local sandbox blocked, with the fix that re-runs omega init", async () => {
    const target = await project();
    await init(target, UBUNTU_NO_DOCKER);
    const json = await statusJson(target, UBUNTU_DOCKER);
    expect(item(json.result, "sandbox-posture")).toMatchObject({
      state: "blocked",
      next: "Fix: re-run omega init (without --sandbox local), which then writes a docker sandbox (Docker answers on this host), " +
        "or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, " +
        'or opt in to full network by setting "network": "full" in omega.agent.json.' +
        SEE_DOCS
    });
    expect(item(json.result, "sandbox-posture").change).toBeUndefined();
    expect(json.code).toBe(1);
  });
});

// Lead ruling 391 Q3: on a host whose kernel restricts unprivileged user namespaces (Ubuntu 24.04's default AppArmor
// setting) and that has no Docker, exit 1 is accepted, and the message names the cause, the remedy and the docs line.
describe("omega first-run status on a host that restricts user namespaces and has no Docker (lead ruling 391 Q3)", () => {
  it("exits 1 and names the cause, both remedies and the page that explains them", async () => {
    const target = await project();
    await init(target, UBUNTU_NO_DOCKER);
    const { code, lines } = await status(target, UBUNTU_NO_DOCKER);
    expect(code).toBe(1);
    const under = linesUnder(lines, "blocked Sandbox Posture");
    expect(under).toContain(
      '   missing: network "none" enforcement on this host (kernel.apparmor_restrict_unprivileged_userns=1 restricts unprivileged user namespaces)'
    );
    const next = under.find((line) => line.startsWith("   next: ")) ?? "";
    expect(next).toContain("or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0");
    expect(next).toContain("install Docker and re-run omega init (without --sandbox local), which then writes a docker sandbox");
    expect(next.endsWith(SEE_DOCS)).toBe(true);
  });
});

describe("progress after omega init shows as a change from the recorded verdict (lead ruling 238 M1)", () => {
  it("the echo model's credential: recorded ready (it needs no key; lead ruling 505 (2)), now complete, and why", async () => {
    const target = await project();
    await init(target, LINUX_HOLDS);
    const { lines } = await status(target, LINUX_HOLDS);
    expect(linesUnder(lines, "complete Model Credential")).toEqual([`   omega init recorded ready; now complete: ${ECHO_COMPLETE}`]);
  });

  it("a credential added: blocked while missing (no change: its review is open), then complete as a change", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const target = await project();
    await init(target, LINUX_HOLDS, ["--model", "openai:gpt-4o-mini"]);
    const before = await statusJson(target, LINUX_HOLDS);
    expect(item(before.result, "model-credential")).toMatchObject({
      postureStatus: "needs_review",
      state: "blocked",
      missing: ["OPENAI_API_KEY environment value or availability proof"]
    });
    expect(item(before.result, "model-credential").change).toBeUndefined();
    await evidence(target, ["--secret", "OPENAI_API_KEY"]);
    const after = await statusJson(target, LINUX_HOLDS);
    expect(item(after.result, "model-credential").change).toEqual({
      recorded: "needs_review",
      now: "complete",
      reason: "OPENAI_API_KEY availability recorded"
    });
    const { lines } = await status(target, LINUX_HOLDS);
    expect(linesUnder(lines, "complete Model Credential")).toEqual([
      "   omega init recorded needs_review; now complete: OPENAI_API_KEY availability recorded"
    ]);
  });

  it("a trace recorded and the proof gates run: complete, each as a change with its receipts", async () => {
    const target = await project();
    await init(target, LINUX_HOLDS);
    const firstRun = await recordedFirstRun(target);
    await writeFile(path.join(target, ".omega/workflow-runs.json"), `${JSON.stringify([{
      id: "wfrun_238_1",
      workflowId: "desk-workflow",
      traceId: "trace_238_1",
      status: "succeeded",
      createdAt: "2026-10-24T00:00:00.000Z",
      updatedAt: "2026-10-24T00:00:00.000Z",
      workflow: { id: "desk-workflow" },
      input: "hello",
      run: { steps: [], checkpoints: [] },
      streamEvents: []
    }], null, 2)}\n`, "utf8");
    await mkdir(path.join(target, ".omega/results"), { recursive: true });
    await writeFile(path.join(target, ".omega/results/eval.json"), "{\"passed\":true}\n", "utf8");
    await writeFile(path.join(target, ".omega/results/simulation.json"), "{\"passed\":true}\n", "utf8");
    await evidence(target, ["--workflow-run", "trace_238_1", "--eval-result", ".omega/results/eval.json", "--simulation-result", ".omega/results/simulation.json"]);

    const { result } = await statusJson(target, LINUX_HOLDS);
    const recordedStatus = (id: string) => firstRun.items.find((entry) => entry.id === id)!.status;
    expect(item(result, "trace-path").change).toEqual({ recorded: recordedStatus("trace-path"), now: "complete", reason: "workflow receipt trace_238_1" });
    expect(item(result, "proof-gates").change).toMatchObject({ recorded: recordedStatus("proof-gates"), now: "complete" });
    expect(item(result, "proof-gates").change?.reason).toMatch(/proof receipts \.omega\/results\/eval\.json, \.omega\/results\/simulation\.json$/u);
    expect(item(result, "sandbox-posture").change).toBeUndefined();
    expect(result).toMatchObject({ state: "in_progress", changedItems: 3, recorded: { summary: "4 of 5 ready; to review: release packet" } });
    const { lines } = await status(target, LINUX_HOLDS);
    expect(linesUnder(lines, "complete Trace Path")[0]).toBe(`   omega init recorded ${recordedStatus("trace-path")}; now complete: workflow receipt trace_238_1`);
  });
});
