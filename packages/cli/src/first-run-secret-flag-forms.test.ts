import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resetSandboxDockerProbeForTests, type SandboxDockerProbe, type SandboxNetworkNoneHostInput } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { firstRunCommand, type FirstRunStatusResult } from "./first-run-command.js";
import { initCommand } from "./init-command.js";

// `omega first-run evidence --secret=NAME` was told the argument "looks like a secret", or to
// "provide at least one evidence ref", though it named a variable: the parser reads only `--secret NAME`. The `=` form
// is now refused for what it is, without showing what follows `=`.
// A saved availableSecrets entry that fails the variable-name checks is ignored on read,
// and status showed the model credential blocked with no reason. The credential item now says how many saved names were
// ignored, never which.

const KEY = "sk-proj-Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4Gf6Js0A";
const AWS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
const EQUALS_FORM = "omega first-run: --secret= and --available-secret= (with an equals sign) are not supported. To record a variable name, use omega first-run evidence --secret OMEGA_MODEL_API_KEY or --available-secret OMEGA_MODEL_API_KEY. Nothing was read or written.";
const IGNORED_TWO = "2 saved entries in the first-run evidence file failed the variable-name checks and were ignored (not shown). The saved file is unchanged. For each name shown as missing, set the variable in the environment, or record it with omega first-run evidence --secret NAME (an upper-case name of letters, digits and underscores). Use the same --dir and --evidence options when set. A successful omega first-run evidence call also drops the ignored entries from the file. If status reports \"no credential refs were recorded\", repair the credential configuration; recording availability alone does not resolve that check.";
const HOLDS = () => ({ ok: true as const, executable: "/usr/bin/unshare", args: ["--user", "--map-current-user", "--net", "--"] });
const NOT_ASKED = (): SandboxDockerProbe => {
  throw new Error("Docker was asked on a host that holds network none");
};
const LINUX_HOLDS: SandboxNetworkNoneHostInput = { platform: "linux", probeNamespace: HOLDS, probeDocker: NOT_ASKED };

const created: string[] = [];
beforeEach(async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-first-run-forms-homes-"));
  created.push(directory);
  for (const [name, variable] of [["home", "HOME"], ["omega-home", "OMEGA_HOME"], ["brain", "OMEGA_BRAIN_DIR"]] as const) {
    await mkdir(path.join(directory, name), { recursive: true });
    vi.stubEnv(variable, path.join(directory, name));
  }
});
afterEach(async () => {
  vi.unstubAllEnvs();
  resetSandboxDockerProbeForTests();
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

function capture(): { io: { stdout: { write(chunk: string): void }; stderr: { write(chunk: string): void } }; text(): string } {
  let out = "";
  return {
    io: { stdout: { write(chunk: string) { out += chunk; } }, stderr: { write(chunk: string) { out += chunk; } } },
    text: () => out
  };
}

async function refusal(args: readonly string[]): Promise<{ readonly message: string; readonly output: string }> {
  const run = capture();
  try {
    await firstRunCommand(args, run.io);
  } catch (error) {
    return { message: error instanceof Error ? error.message : String(error), output: run.text() };
  }
  throw new Error("expected a refusal");
}

describe("omega first-run --secret=NAME", () => {
  it("is refused for the form it uses, in evidence (alone or with another ref) and status, without showing what follows =", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-first-run-forms-"));
    created.push(dir);
    for (const [command, args] of [
      ["evidence", ["--secret=OMEGA_MODEL_API_KEY"]],
      ["evidence", ["--secret="]],
      ["evidence", ["--available-secret=OMEGA_MODEL_API_KEY", "--release", "rel-1"]],
      ["evidence", [`--secret=${KEY}`]],
      ["evidence", ["--secret", "OPENAI_API_KEY", `--available-secret=${KEY}`, "--json"]],
      ["status", ["--secret=OMEGA_MODEL_API_KEY"]],
      ["status", [`--available-secret=${KEY}`, "--json"]]
    ] as const) {
      const { message, output } = await refusal([command, "--dir", dir, ...args]);
      expect(message, `${command} ${args.join(" ")}`).toBe(EQUALS_FORM);
      expect(`${message}${output}`).not.toContain(KEY);
      expect(existsSync(path.join(dir, ".omega", "first-run-evidence.json"))).toBe(false);
    }
  });

  it("still records --secret NAME", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-first-run-forms-"));
    created.push(dir);
    const run = capture();
    expect(await firstRunCommand(["evidence", "--dir", dir, "--secret", "OMEGA_MODEL_API_KEY", "--json"], run.io)).toBe(0);
    expect(run.text()).toContain("OMEGA_MODEL_API_KEY");
  });
});

describe("omega first-run status with saved names that fail the variable-name checks", () => {
  async function project(availableSecrets: readonly string[]): Promise<string> {
    const directory = await mkdtemp(path.join(tmpdir(), "omega-first-run-ignored-"));
    created.push(directory);
    const target = path.join(directory, "desk");
    const init = capture();
    expect(await initCommand([target, "--model", "openai:gpt-4o-mini"], { ...init.io, sandboxNetworkHost: LINUX_HOLDS, pnpmVersion: () => "10.12.1" }), init.text()).toBe(0);
    const evidencePath = path.join(target, ".omega", "first-run-evidence.json");
    await mkdir(path.dirname(evidencePath), { recursive: true });
    await writeFile(evidencePath, JSON.stringify({
      availableSecrets,
      receipts: {
        workflowRun: { passed: false, evidenceRefs: [] },
        evalResult: { passed: false, evidenceRefs: [] },
        simulationResult: { passed: false, evidenceRefs: [] },
        release: { passed: false, evidenceRefs: [] }
      }
    }));
    return target;
  }

  async function status(target: string): Promise<{ readonly text: string; readonly json: FirstRunStatusResult; readonly printed: string }> {
    const text = capture();
    await firstRunCommand(["status", "--dir", target], { ...text.io, sandboxNetworkHost: LINUX_HOLDS });
    const json = capture();
    await firstRunCommand(["status", "--dir", target, "--json"], { ...json.io, sandboxNetworkHost: LINUX_HOLDS });
    return { text: text.text(), json: JSON.parse(json.text()) as FirstRunStatusResult, printed: `${text.text()}${json.text()}` };
  }

  it("says how many were ignored, never which, on the blocked credential item", async () => {
    // Saved entries are judged on read by isEnvironmentVariableName, which keeps "lowercase_name"; the two key shapes drop.
    const run = await status(await project([KEY, AWS_KEY_ID, "lowercase_name"]));
    const credential = run.json.items.find((item) => item.id === "model-credential");
    expect(credential?.state).toBe("blocked");
    expect((credential as { readonly notice?: string } | undefined)?.notice).toBe(IGNORED_TWO);
    expect(run.text).toContain(`   ${IGNORED_TWO}\n`);
    expect(run.printed).not.toContain(KEY);
    expect(run.printed).not.toContain(AWS_KEY_ID);
  });

  it("adds nothing when the credential is complete, though a saved entry was ignored", async () => {
    const run = await status(await project([KEY, "OPENAI_API_KEY"]));
    const credential = run.json.items.find((item) => item.id === "model-credential");
    expect(credential?.state).toBe("complete");
    expect((credential as { readonly notice?: string } | undefined)?.notice).toBeUndefined();
    expect(run.printed).not.toContain(KEY);
  });

  it("status leaves the saved file unchanged, and the next evidence write drops the ignored entries", async () => {
    const target = await project([KEY, AWS_KEY_ID, "lowercase_name"]);
    const evidencePath = path.join(target, ".omega", "first-run-evidence.json");
    const before = await readFile(evidencePath, "utf8");
    await status(target);
    expect(await readFile(evidencePath, "utf8")).toBe(before);
    const write = capture();
    expect(await firstRunCommand(["evidence", "--dir", target, "--secret", "OMEGA_MODEL_API_KEY"], write.io)).toBe(0);
    const after = await readFile(evidencePath, "utf8");
    expect(after).not.toContain(KEY);
    expect(after).not.toContain(AWS_KEY_ID);
    expect(after).toContain("lowercase_name");
    expect(after).toContain("OMEGA_MODEL_API_KEY");
  });

  it("adds nothing when every saved name passes", async () => {
    const run = await status(await project(["SOME_OTHER_API_KEY"]));
    const credential = run.json.items.find((item) => item.id === "model-credential");
    expect(credential?.state).toBe("blocked");
    expect((credential as { readonly notice?: string } | undefined)?.notice).toBeUndefined();
    expect(run.text).not.toContain("ignored (not shown)");
  });
});
