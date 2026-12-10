import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileAgentReleaseRegistry,
  parseAgentSpec,
  resetSandboxDockerProbeForTests,
  type AgentBuilderFirstRunPostureItem,
  type AgentBuilderFirstRunProof,
  type SandboxDockerProbe,
  type SandboxNetworkNoneHostInput
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { firstRunCommand, type FirstRunStatusResult } from "./first-run-command.js";
import { firstRunChecksSummary } from "./first-run-checks.js";
import { initCommand, type InitCommandResult } from "./init-command.js";
import { expectedInitChecksLine } from "./init-checks-line.test-helper.js";

/** Init's Checks line for these items: the helper's line, with the key note where the model credential is not ready. */
function expectedChecks(items: AgentBuilderFirstRunProof["items"]): string {
  const line = expectedInitChecksLine(items);
  return items.some((item) => item.kind === "credential" && item.status !== "ready")
    ? line.replace(" (needed only before you deploy, not to try the agent)", " (set your model's API key to try the agent)")
    : line;
}

// Lead ruling 505 (2), FIRST-RUN-COUNT. At the 4cd UNIT checkpoint, on one machine state, `omega init` printed
// "First-run checks: 2 of 5 ready; to review: model credential, sandbox posture, release packet" while
// `omega first-run status` printed "First-run status: blocked (4/5 ready, 1 complete, 1 blocked)": status counted the items
// that were not blocked, init the items whose check passed, and init left the echo model's credential to review while
// status found it needs no key. Now both count one way, as init did (an item is ready only when its check passed; an
// item still to review, or blocked, is not), both check the echo model's credential the same way, and both word it one
// way: "<n> of <total> ready; to review: <labels>; blocked: <labels>". Both commands run in-process, each given the host
// through its seam (no namespace or docker probe runs here). Outcome-only: the lines, the JSON and the exit codes.
//
// Lead ruling 531.4b: with a hosted model whose key was set in the shell, omega init still recorded the credential to
// review while status found it set, so the same state read "2 of 5" under init and "3 of 5" under status on a refusing
// host (3 and 4 where the host holds network "none"). omega init now records the credential through status's own check
// (checkFirstRunCredential), naming the env var only. Each row runs with a fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR;
// a key "set in the shell" is a placeholder stubbed into this process's environment, never a real one.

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
const NOT_ASKED = (): SandboxDockerProbe => {
  throw new Error("Docker was asked on a host that holds network none");
};

/** Hosts whose sandbox posture omega init records blocked: a local sandbox cannot hold network "none", nor can Docker. */
const REFUSING: ReadonlyArray<readonly [string, SandboxNetworkNoneHostInput]> = [
  ["Ubuntu with AppArmor's user-namespace restriction and no Docker", { platform: "linux", probeNamespace: RESTRICTED, probeDocker: () => NO_DOCKER }],
  ["Ubuntu with AppArmor's user-namespace restriction and a userns-remap daemon (the checkpoint VM)", { platform: "linux", probeNamespace: RESTRICTED, probeDocker: () => REMAP_DAEMON }]
];
const LINUX_HOLDS: SandboxNetworkNoneHostInput = { platform: "linux", probeNamespace: HOLDS, probeDocker: NOT_ASKED };
const ECHO_NEEDS_NO_KEY = "echo model uses the local provider and does not require an external model secret";
const MODEL_KEY = ["OPENAI", "API", "KEY"].join("_");
const PLACEHOLDER_KEY = "placeholder-not-a-real-key";

const created: string[] = [];
/** This row's HOME, OMEGA_HOME and OMEGA_BRAIN_DIR, each fresh and empty. */
let homes: string[] = [];
beforeEach(async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-531-homes-"));
  created.push(directory);
  homes = ["home", "omega-home", "brain"].map((name) => path.join(directory, name));
  await Promise.all(homes.map((home) => mkdir(home, { recursive: true })));
  vi.stubEnv("HOME", homes[0]!);
  vi.stubEnv("OMEGA_HOME", homes[1]!);
  vi.stubEnv("OMEGA_BRAIN_DIR", homes[2]!);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  resetSandboxDockerProbeForTests();
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function project(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-505-first-run-"));
  created.push(directory);
  return path.join(directory, "desk");
}

function capture(): { io: { stdout: { write(chunk: string): void }; stderr: { write(chunk: string): void } }; out: () => string; err: () => string } {
  let out = "";
  let err = "";
  return {
    io: { stdout: { write: (chunk: string) => void (out += chunk) }, stderr: { write: (chunk: string) => void (err += chunk) } },
    out: () => out,
    err: () => err
  };
}

/**
 * omega init, as text and as --json, on the same host. Returns the summary of what init recorded in
 * .omega/first-run.json, worded by the one rule (firstRunChecksSummary), the JSON result and all it printed. Walk 2 S2:
 * init's own `Checks:` line prints only the count of that summary, which is held here.
 */
async function init(target: string, host: SandboxNetworkNoneHostInput, extra: readonly string[] = []): Promise<{ checks: string; json: InitCommandResult; printed: string }> {
  const text = capture();
  expect(await initCommand([target, ...extra], { ...text.io, sandboxNetworkHost: host, pnpmVersion: () => "10.12.1" }), text.err()).toBe(0);
  const recorded = firstRunChecksSummary((JSON.parse(await readFile(path.join(target, ".omega", "first-run.json"), "utf8")) as AgentBuilderFirstRunProof).items);
  expect(text.out().split("\n").filter((entry) => entry.startsWith("Checks: "))).toEqual([
    expectedChecks((JSON.parse(await readFile(path.join(target, ".omega", "first-run.json"), "utf8")) as AgentBuilderFirstRunProof).items)
  ]);
  const json = capture();
  expect(await initCommand([`${target}-json`, ...extra, "--json"], { ...json.io, sandboxNetworkHost: host }), json.err()).toBe(0);
  return { checks: recorded.summary, json: JSON.parse(json.out()) as InitCommandResult, printed: [text.out(), text.err(), json.out(), json.err()].join("\n") };
}

async function status(target: string, host: SandboxNetworkNoneHostInput): Promise<{ code: number; lines: string[]; json: FirstRunStatusResult; jsonCode: number; printed: string }> {
  const text = capture();
  const code = await firstRunCommand(["status", "--dir", target], { ...text.io, sandboxNetworkHost: host });
  const json = capture();
  const jsonCode = await firstRunCommand(["status", "--dir", target, "--json"], { ...json.io, sandboxNetworkHost: host });
  return { code, lines: text.out().split("\n"), json: JSON.parse(json.out()) as FirstRunStatusResult, jsonCode, printed: [text.out(), text.err(), json.out(), json.err()].join("\n") };
}

/** Every file under `root` (dot-directories too) whose bytes contain `needle`, relative to `root`. */
async function filesHolding(root: string, needle: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && (await readFile(full)).includes(needle)) found.push(path.relative(root, full));
    }
  };
  await walk(root);
  return found;
}

/** The text in `First-run status: <state> (<text>)`. */
function header(line: string | undefined): { state: string; text: string } {
  const match = /^First-run status: (\w+) \((.*)\)$/u.exec(line ?? "");
  expect(match, `not a status header: ${line}`).not.toBeNull();
  return { state: match![1]!, text: match![2]! };
}

/** `<n> of <total> ready; to review: <labels>; blocked: <labels>`, read back. */
function parsed(text: string): { ready: number; total: number; review: string[]; blocked: string[] } {
  const match = /^(\d+) of (\d+) ready(?:; to review: ([a-z ]+(?:, [a-z ]+)*))?(?:; blocked: ([a-z ]+(?:, [a-z ]+)*))?$/u.exec(text);
  expect(match, `not a checklist count: ${text}`).not.toBeNull();
  return {
    ready: Number(match![1]),
    total: Number(match![2]),
    review: match![3]?.split(", ") ?? [],
    blocked: match![4]?.split(", ") ?? []
  };
}

/** What a list of items says in omega init's terms, read from the items themselves (not through the shared function). */
function fromItems(items: readonly { readonly status: AgentBuilderFirstRunPostureItem["status"]; readonly label: string }[]) {
  const named = (status: AgentBuilderFirstRunPostureItem["status"]) => items.filter((item) => item.status === status).map((item) => item.label.toLowerCase());
  return { ready: named("ready").length, total: items.length, review: named("needs_review"), blocked: named("blocked") };
}

/** Status's JSON, read back as the same four facts. */
function fromStatusJson(result: FirstRunStatusResult) {
  return fromItems(result.items.map((item) => ({ status: item.checkStatus, label: item.label })));
}

const names = (count: { review: readonly string[]; blocked: readonly string[] }) => [...count.review, ...count.blocked].sort();

/** Rewrites what omega init recorded: each item's status (a stand-in for a recorded state init does not write itself). */
async function recordStatuses(target: string, statuses: Readonly<Record<string, AgentBuilderFirstRunPostureItem["status"]>>): Promise<void> {
  const file = path.join(target, ".omega/first-run.json");
  const firstRun = JSON.parse(await readFile(file, "utf8")) as AgentBuilderFirstRunProof;
  const items = firstRun.items.map((item) => ({ ...item, status: statuses[item.id] ?? item.status }));
  await writeFile(file, `${JSON.stringify({ ...firstRun, items }, null, 2)}\n`, "utf8");
}

describe("omega init and omega first-run status count and word the checklist one way", () => {
  it.each(REFUSING)("a fresh default scaffold on %s (the checkpoint's state): both print the same line", async (_name, host) => {
    const target = await project();
    const { checks, json: initJson } = await init(target, host);
    const now = await status(target, host);

    expect(checks).toBe("3 of 5 ready; to review: release packet; blocked: sandbox posture");
    expect(header(now.lines[0])).toEqual({ state: "blocked", text: checks });
    expect(now.code).toBe(1);
    expect(now.lines[2]).toBe(`Recorded by omega init: ${checks}`);
    // The echo model needs no key: omega init records its credential ready, and status finds it complete, which counts
    // as ready too. Only that step to complete differs, and the line under the item says so.
    expect(initJson.firstRun.items.find((item) => item.id === "model-credential")).toMatchObject({ status: "ready", detail: ECHO_NEEDS_NO_KEY });
    expect(now.json.items.find((item) => item.id === "model-credential")).toMatchObject({
      postureStatus: "ready",
      state: "complete",
      checkStatus: "ready",
      change: { recorded: "ready", now: "complete", reason: ECHO_NEEDS_NO_KEY }
    });
    expect(now.json.items.filter((item) => item.checkStatus !== item.postureStatus)).toEqual([]);

    // The JSON outputs say what the text says.
    const count = parsed(checks);
    expect(fromItems(initJson.firstRun.items)).toEqual(count);
    expect(now.jsonCode).toBe(1);
    expect(now.json).toMatchObject({ state: "blocked", readyItems: 3, reviewItems: 1, blockedItems: 1, totalItems: 5, summary: checks });
    expect(now.json.recorded).toEqual({ readyItems: 3, reviewItems: 1, blockedItems: 1, totalItems: 5, summary: checks });
    expect(fromStatusJson(now.json)).toEqual(count);
  });

  it.each(REFUSING)("a fresh scaffold on %s with a hosted model and no key: the same count and the same item names", async (_name, host) => {
    vi.stubEnv(MODEL_KEY, "");
    const target = await project();
    const { checks, json: initJson } = await init(target, host, ["--model", "openai:gpt-4o-mini"]);
    const now = await status(target, host);

    expect(checks).toBe("2 of 5 ready; to review: model credential, release packet; blocked: sandbox posture");
    const head = header(now.lines[0]);
    // Status knows the missing key blocks the credential's review, and names it under `blocked:`.
    expect(head).toEqual({ state: "blocked", text: "2 of 5 ready; to review: release packet; blocked: model credential, sandbox posture" });
    expect(now.code).toBe(1);
    const initCount = parsed(checks);
    const statusCount = parsed(head.text);
    expect(statusCount.ready).toBe(initCount.ready);
    expect(statusCount.total).toBe(initCount.total);
    expect(names(statusCount)).toEqual(names(initCount));
    expect(now.lines[2]).toBe(`Recorded by omega init: ${checks}`);
    expect(now.lines).toContain("blocked Model Credential");

    expect(fromItems(initJson.firstRun.items)).toEqual(initCount);
    expect(now.jsonCode).toBe(1);
    expect(now.json).toMatchObject({ state: "blocked", readyItems: 2, reviewItems: 1, blockedItems: 2, totalItems: 5, summary: head.text });
    expect(now.json.recorded).toEqual({ readyItems: 2, reviewItems: 2, blockedItems: 1, totalItems: 5, summary: checks });
    expect(fromStatusJson(now.json)).toEqual(statusCount);
  });

  it.each([
    ...REFUSING.map(([name, host]) => [name, host, "blocked", "3 of 5 ready; to review: release packet; blocked: sandbox posture"] as const),
    ["Linux where a local sandbox holds network none", LINUX_HOLDS, "ready", "4 of 5 ready; to review: release packet"] as const
  ])("a hosted model whose key is set in the shell, on %s: both check the credential one way and print the same line, and no file holds the key (lead ruling 531.4b)", async (_name, host, state, line) => {
    vi.stubEnv(MODEL_KEY, PLACEHOLDER_KEY);
    const target = await project();
    const { checks, json: initJson, printed: initPrinted } = await init(target, host, ["--model", "openai:gpt-4o-mini"]);
    const now = await status(target, host);

    expect(checks).toBe(line);
    expect(header(now.lines[0])).toEqual({ state, text: line });
    expect(now.code).toBe(state === "blocked" ? 1 : 0);
    expect(now.lines[2]).toBe(`Recorded by omega init: ${line}`);
    // omega init records the credential ready through status's check, naming the env var and never its value; status
    // finds it complete, which counts as ready, and the line under the item says so.
    expect(initJson.firstRun.items.find((item) => item.id === "model-credential")).toMatchObject({
      status: "ready",
      detail: `${MODEL_KEY} is set where omega init ran; values stay outside AgentSpec`
    });
    expect(now.json.items.find((item) => item.id === "model-credential")).toMatchObject({
      postureStatus: "ready",
      state: "complete",
      checkStatus: "ready",
      change: { recorded: "ready", now: "complete", reason: `${MODEL_KEY} is set` }
    });
    expect(now.lines).toContain(`   omega init recorded ready; now complete: ${MODEL_KEY} is set`);
    expect(now.json.items.filter((item) => item.checkStatus !== item.postureStatus)).toEqual([]);
    // The same items are ready as for the echo model on this host, so the setup progress is the echo model's.
    const echo = await init(await project(), host);
    expect(fromItems(initJson.firstRun.items)).toEqual(fromItems(echo.json.firstRun.items));
    expect(initJson.firstRun.score).toBe(echo.json.firstRun.score);

    // The JSON outputs say what the text says.
    const count = parsed(line);
    expect(fromItems(initJson.firstRun.items)).toEqual(count);
    expect(now.jsonCode).toBe(now.code);
    expect(now.json).toMatchObject({ state, readyItems: count.ready, reviewItems: count.review.length, blockedItems: count.blocked.length, totalItems: 5, summary: line });
    expect(now.json.recorded.summary).toBe(line);
    expect(fromStatusJson(now.json)).toEqual(count);

    // Nothing either command wrote or printed holds the key's value: not the projects, nor HOME, OMEGA_HOME or OMEGA_BRAIN_DIR.
    for (const root of [path.dirname(target), ...homes]) expect(await filesHolding(root, PLACEHOLDER_KEY), root).toEqual([]);
    expect(await filesHolding(path.dirname(target), MODEL_KEY)).not.toEqual([]);
    expect(initPrinted).not.toContain(PLACEHOLDER_KEY);
    expect(now.printed).not.toContain(PLACEHOLDER_KEY);
  });

  it("one item to review and none blocked (the default scaffold where the host holds network none): the same line on both", async () => {
    const target = await project();
    const { checks, json: initJson } = await init(target, LINUX_HOLDS);
    const now = await status(target, LINUX_HOLDS);

    expect(checks).toBe("4 of 5 ready; to review: release packet");
    expect(header(now.lines[0])).toEqual({ state: "ready", text: checks });
    expect(now.lines[2]).toBe(`Recorded by omega init: ${checks}`);
    expect(now.code).toBe(0);
    expect(now.lines).toContain("to review Release Packet");
    expect(now.lines).not.toContain("ready Release Packet");
    expect(now.json.items.find((item) => item.id === "release-packet")).toMatchObject({ postureStatus: "needs_review", state: "ready", checkStatus: "needs_review" });

    expect(fromItems(initJson.firstRun.items)).toEqual(parsed(checks));
    expect(now.jsonCode).toBe(0);
    expect(now.json).toMatchObject({ state: "ready", readyItems: 4, reviewItems: 1, blockedItems: 0, totalItems: 5, summary: checks, recorded: { summary: checks } });
    expect(fromStatusJson(now.json)).toEqual(parsed(checks));
  });

  it("each lifecycle stage counts its items by the same rule: ready only where the item's check passed", async () => {
    const target = await project();
    await init(target, LINUX_HOLDS);
    const holds = await status(target, LINUX_HOLDS);
    const stage = (result: FirstRunStatusResult, id: string) => result.lifecycle.find((entry) => entry.id === id);
    // The release packet is still to review: its stage has no item ready, and none blocked.
    expect(stage(holds.json, "ship")).toMatchObject({ itemIds: ["release-packet"], readyItems: 0, completedItems: 0, blockedItems: 0 });
    // The echo credential (complete) and the sandbox posture (the host holds none) both passed.
    expect(stage(holds.json, "connect")).toMatchObject({ itemIds: ["model-credential", "sandbox-posture"], readyItems: 2, completedItems: 1, blockedItems: 0 });

    const refusing = await project();
    const [, refusingHost] = REFUSING[0]!;
    await init(refusing, refusingHost);
    const refused = await status(refusing, refusingHost);
    expect(stage(refused.json, "connect")).toMatchObject({ readyItems: 1, completedItems: 1, blockedItems: 1 });
    expect(stage(refused.json, "ship")).toMatchObject({ readyItems: 0, blockedItems: 0 });
    for (const result of [holds.json, refused.json]) {
      for (const entry of result.lifecycle) {
        const linked = result.items.filter((item) => entry.itemIds.includes(item.id));
        expect(entry.readyItems, entry.id).toBe(linked.filter((item) => item.checkStatus === "ready").length);
      }
    }
  });

  it("every item passed: both say 5 of 5 ready, and status is ready", async () => {
    const target = await project();
    await init(target, LINUX_HOLDS);
    // omega init always leaves the release packet to review; this stand-in records it ready.
    await recordStatuses(target, { "release-packet": "ready" });
    const recorded = (JSON.parse(await readFile(path.join(target, ".omega/first-run.json"), "utf8")) as AgentBuilderFirstRunProof).items;
    expect(recorded.every((item) => item.status === "ready")).toBe(true);
    const now = await status(target, LINUX_HOLDS);

    expect(header(now.lines[0])).toEqual({ state: "ready", text: "5 of 5 ready" });
    expect(now.lines[2]).toBe("Recorded by omega init: 5 of 5 ready");
    expect(now.code).toBe(0);
    expect(now.jsonCode).toBe(0);
    expect(now.json).toMatchObject({ state: "ready", readyItems: 5, reviewItems: 0, blockedItems: 0, totalItems: 5, summary: "5 of 5 ready" });
    expect(now.json.recorded).toEqual({ readyItems: 5, reviewItems: 0, blockedItems: 0, totalItems: 5, summary: "5 of 5 ready" });
    expect(fromStatusJson(now.json)).toEqual(parsed("5 of 5 ready"));
    expect(fromItems(recorded)).toEqual(parsed("5 of 5 ready"));
  });

  it("a review closes when its item completes: the release made, the release packet counts ready, with the change", async () => {
    const target = await project();
    const { checks } = await init(target, LINUX_HOLDS);
    expect(checks).toBe("4 of 5 ready; to review: release packet");

    await new FileAgentReleaseRegistry(path.join(target, ".omega/releases.json")).createRelease({
      agent: parseAgentSpec(JSON.parse(await readFile(path.join(target, "omega.agent.json"), "utf8")))
    });
    const after = await status(target, LINUX_HOLDS);
    expect(header(after.lines[0])).toEqual({ state: "in_progress", text: "5 of 5 ready" });
    expect(after.lines[2]).toBe(`Recorded by omega init: ${checks}`);
    expect(after.lines).toContain("complete Release Packet");
    expect(after.json.items.find((item) => item.id === "release-packet")).toMatchObject({ checkStatus: "ready", change: { recorded: "needs_review", now: "complete" } });
    expect(after.json).toMatchObject({ readyItems: 5, reviewItems: 0, summary: "5 of 5 ready", recorded: { summary: checks } });
    // Each item status counts differently from what omega init recorded carries the line that says so.
    expect(after.json.items.filter((item) => item.checkStatus !== item.postureStatus).every((item) => item.change !== undefined)).toBe(true);
  });
});
