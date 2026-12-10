// `omega first-run status` names a blocked item's own fix on its Next line, not a command that leaves the item blocked.
// The project's state is unchanged by this: an echo-model project on a host whose sandbox cannot hold network "none" is
// still blocked, exit 1 (lead rulings 238 and 391 Q3). The host is given through its seam; no probe runs here.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { resetSandboxDockerProbeForTests, type SandboxDockerProbe, type SandboxNetworkNoneHostInput } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { firstRunCommand, firstRunNextLine, type FirstRunStatusResult } from "./first-run-command.js";
import { initCommand } from "./init-command.js";

const NO_DOCKER: SandboxDockerProbe = { usable: false, reason: "no docker executable on PATH" };
const REFUSING: SandboxNetworkNoneHostInput = {
  platform: "linux",
  probeNamespace: () => ({
    ok: false as const,
    reason: "an unprivileged network namespace could not be created; this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces",
    restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
  }),
  probeDocker: () => NO_DOCKER
};

const created: string[] = [];
beforeEach(async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-first-run-next-fix-homes-"));
  created.push(directory);
  const homes = ["home", "omega-home", "brain"].map((name) => path.join(directory, name));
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

function capture(): { io: { stdout: { write(chunk: string): void }; stderr: { write(chunk: string): void } }; out: () => string } {
  let out = "";
  return { io: { stdout: { write: (chunk: string) => void (out += chunk) }, stderr: { write: () => undefined } }, out: () => out };
}

it("a blocked item's Next line is that item's own fix; the echo project on a refusing host stays blocked", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-first-run-next-fix-"));
  created.push(directory);
  const target = path.join(directory, "desk");
  expect(await initCommand([target], { ...capture().io, sandboxNetworkHost: REFUSING, pnpmVersion: () => "10.12.1" })).toBe(0);

  const json = capture();
  expect(await firstRunCommand(["status", "--dir", target, "--json"], { ...json.io, sandboxNetworkHost: REFUSING })).toBe(1);
  const result = JSON.parse(json.out()) as FirstRunStatusResult;
  expect(result.state).toBe("blocked");
  const next = result.items.find((item) => item.id === result.nextItemId)!;
  expect(next.state).toBe("blocked");
  expect(next.next.length).toBeGreaterThan(0);

  const text = capture();
  expect(await firstRunCommand(["status", "--dir", target], { ...text.io, sandboxNetworkHost: REFUSING })).toBe(1);
  const lines = text.out().split("\n");
  const at = lines.findIndex((line) => line.startsWith("Next: "));
  expect(at).toBeGreaterThanOrEqual(0);
  expect(lines[at + 1]).toBe(`      ${next.next}`);
  expect(lines[at + 1]).not.toContain("omega validate");
  // The item's own block keeps its next line too: the ruling tests pin it (first-run-status-recorded-verdict.test.ts).
  expect(lines.filter((line) => line.trim() === next.next || line.trim() === `next: ${next.next}`)).toHaveLength(2);
});

it("the Next line prefers a blocked item's host fix, and keeps the command for every other item (lens 14789 B1)", () => {
  const fix = 'Fix: use a docker sandbox with network: "none". See docs/sandbox.md.';
  const command = "export OPENAI_API_KEY=...";
  // A host fix the evaluation supplied wins over the command.
  expect(firstRunNextLine({ state: "blocked", next: fix }, "omega validate")).toBe(fix);
  // Any other blocked item keeps its runnable command; its advice sentence is not a fix.
  expect(firstRunNextLine({ state: "blocked", next: "Set the required environment secret before CLI, server, or worker execution." }, command)).toBe(command);
  // A blocked item with no command still says something; one with nothing to say falls back to the command.
  expect(firstRunNextLine({ state: "blocked", next: "Create a development release only after first-run evidence is captured." }, undefined))
    .toBe("Create a development release only after first-run evidence is captured.");
  expect(firstRunNextLine({ state: "blocked", next: "" }, command)).toBe(command);
  // An item that is not blocked prints its command as before, and nothing when it has none.
  expect(firstRunNextLine({ state: "ready", next: fix }, command)).toBe(command);
  expect(firstRunNextLine({ state: "ready", next: "" }, undefined)).toBeUndefined();
  expect(firstRunNextLine(undefined, command)).toBe(command);
});
