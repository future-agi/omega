import { realpathSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initCommand, type InitCommandResult, initSmallerDirPath } from "./init-command.js";

// Walk 2 grade, S2 (init 3.20): the human summary was 19 lines, used "blocked:" for an informational check, said
// "every run waits at Policy approval" while `omega run` answered at once, and skipped `omega run` in its next steps.
// RC walk 3 grade, R2 (init 3.80): the template goes in the Created line, each next step says what it does (omega dev:
// Studio, where workflow runs wait for approval; omega run: this terminal). RC walk E1 then shortened the Checks line
// to the count, what is not ready yet and where the details are (no other templates). 8 lines for the default project. The --json result is unchanged (init-command-next-steps.test.ts holds
// its fields and commands). Nothing printed runs.
// P2 wording: the template moves to its own Template line (what kind of agent, whether its workflow asks for approval,
// and the smaller Python starter); a linked checkout adds a Not portable line; the pnpm install note depends on the
// user's pnpm (io.pnpmVersion); the Checks line counts deploy checks and says they are not needed to try the agent.
// 10 lines for the default project in link mode.
// Verifier follow-up: the Template line names its flag (--category) and the smaller Python starter is its own line, a
// command into `<dir>-py` (relative to the current folder); the install line always carries pnpm's notices, and where
// the user's pnpm has another major (or is missing) a `corepack enable` step comes before it. 11 lines for the default project in link mode.

const SIMULATED_HOST = { platform: "darwin" as const, hasExecutable: () => true };
// RC walk 4 R3 and E1: pnpm's own notices on that install are named as harmless, on the install line itself.
// P2: the note depends on the user's pnpm, read through io.pnpmVersion (the pinned 10.12.1 needs no instructions).
const PNPM_INSTALL = "  pnpm install        its build-script notices are safe to ignore";
// Verifier follow-up: where the user's pnpm has another major, a corepack step before the install names the pin.
const COREPACK_OTHER = (found: string): string =>
  `  corepack enable     needs pnpm 10.12.1, found ${found} (no corepack? see the pnpm step in the Installation guide)`;
const COREPACK_NONE = "  corepack enable     needs pnpm 10.12.1, no pnpm found (no corepack? see the pnpm step in the Installation guide)";
const TEMPLATE_ENTERPRISE = "Template: enterprise (--category), a support agent whose workflow asks for your approval.";
const TEMPLATE_RESEARCH = "Template: research (--category), a research agent.";
/** The smaller-starter line: a command into `<target>-py`, as a shell word relative to the current folder. */
function smallerLine(target: string): string {
  const relative = initSmallerDirPath(target);
  const dir = relative.startsWith("-") ? `./${relative}` : relative;
  const word = /^[A-Za-z0-9_./:@%+][A-Za-z0-9_./:=@%+-]*$/u.test(dir) ? dir : `'${dir.replace(/'/g, "'\\''")}'`;
  return `Smaller, in Python (6 files): omega init ${word} --template langgraph-python`;
}
const NOT_PORTABLE = "Not portable: package.json links this machine's Omega checkout by absolute path, so it installs only here, and only that checkout's omega serves it.";
const CHECKS_DETAILS = "Details: omega first-run status";

/** P2 Checks line after a passed framework check: the deploy-check count, and why it can wait when some are not ready. */
function expectedChecksLine(items: readonly { readonly status: string }[]): string {
  const ready = items.filter((item) => item.status === "ready").length;
  return ready === items.length
    ? `Checks: ${ready} of ${items.length} deploy checks ready. ${CHECKS_DETAILS}`
    : `Checks: ${ready} of ${items.length} deploy checks ready (needed only before you deploy, not to try the agent). ${CHECKS_DETAILS}`;
}
// RC walk R3: after the install, omega dev is marked as the next step.
const DEV_APPROVAL = "  omega dev           next: opens Studio; workflow runs wait for your approval under \"Waiting for you\"";
const DEV_PLAIN = "  omega dev           next: opens Studio in your browser (or prints a link)";
const RUN = "  omega run --spec omega.agent.json --input \"hello\"    runs the agent in this terminal";

// The tests never read the VM's real pnpm: io.pnpmVersion answers with the pinned version unless a test says otherwise.
async function init(
  args: readonly string[],
  pnpmVersion: () => string | null | undefined = () => "10.12.1"
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await initCommand([...args, "--id", "greeter", "--name", "Greeter"], {
    stdout: { write: (chunk: string) => void (stdout += chunk) },
    stderr: { write: (chunk: string) => void (stderr += chunk) },
    sandboxNetworkHost: SIMULATED_HOST,
    pnpmVersion
  } as Parameters<typeof initCommand>[1]);
  expect(code, stderr).toBe(0);
  return { stdout, stderr };
}


describe("omega init prints a short summary (walk 2 S2, RC walk 3 R2)", () => {
  let directory: string;

  beforeEach(async () => {
    directory = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-init-summary-")));
    // Link mode (the checkout CLI links its own packages), whatever the caller's environment says.
    vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  it("the default project: Created line, Template and Smaller lines, Not portable line, Next with what each step does (pnpm's notices on the install line), one Sandbox and one Checks line, 11 lines", async () => {
    const target = path.join(directory, "greeter");
    const result = JSON.parse((await init([path.join(directory, "greeter-json"), "--json"])).stdout) as InitCommandResult;
    const lines = (await init([target])).stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(11);
    // P2 row 4: the template is off the Created line and on its own Template line; the smaller starter on the next.
    expect(lines[0]).toBe(`Created greeter in ${target} (${result.files.length} files, echo model).`);
    expect(lines[1]).toBe(TEMPLATE_ENTERPRISE);
    expect(lines[2]).toBe(smallerLine(target));
    // P2 row 8: link mode says the project installs only on this machine.
    expect(lines[3]).toBe(NOT_PORTABLE);
    expect(lines.slice(4, 9)).toEqual(["Next:", `  cd '${target}'`, PNPM_INSTALL, DEV_APPROVAL, RUN]);
    expect(lines[9]).toMatch(/^Sandbox: /u);
    // P2 row 3: deploy checks, needed only before you deploy; no not-ready names.
    expect(lines[10]).toBe(expectedChecksLine(result.firstRun.items));
    expect(lines[10]).toContain(" deploy checks ready");
    expect(lines[10]).toContain("(needed only before you deploy, not to try the agent). Details: omega first-run status");
    expect(lines[10]).not.toContain("launch checks");
    expect(lines[10]).not.toContain(" (not yet: ");
    expect(lines[10]).not.toContain("first-run checks");
    for (const name of ["sandbox posture", "release packet", "proof gates", "model credential"]) expect(lines[10]).not.toContain(name);
    expect((lines[10] ?? "").length).toBeLessThanOrEqual(200);
  });

  it("P2 row 8: Not portable comes right after the Template and Smaller lines in link mode, and not at all when the core is pinned", async () => {
    const linked = (await init([path.join(directory, "linked")])).stdout.trimEnd().split("\n");
    expect(linked.filter((line) => line.startsWith("Not portable"))).toEqual([NOT_PORTABLE]);
    expect(linked[2]).toBe(smallerLine(path.join(directory, "linked")));
    expect(linked.indexOf(NOT_PORTABLE)).toBe(3);
    expect(linked[4]).toBe("Next:");
    vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", "workspace:*");
    const pinned = (await init([path.join(directory, "pinned")])).stdout.trimEnd().split("\n");
    expect(pinned.some((line) => line.includes("Not portable"))).toBe(false);
    expect(pinned[1]).toBe(TEMPLATE_ENTERPRISE);
    expect(pinned[2]).toBe(smallerLine(path.join(directory, "pinned")));
    expect(pinned[3]).toBe("Next:");
  });

  it("P2 row 5: a corepack step before the install follows the user's pnpm (io.pnpmVersion): the pin or its major, another major, none, unknown", async () => {
    // The install line always carries pnpm's notices; where the user's pnpm has another major, `corepack enable` comes right before it.
    const installLines = async (name: string, pnpmVersion: () => string | null | undefined): Promise<readonly string[]> => {
      const { stdout } = await init([path.join(directory, name)], pnpmVersion);
      expect(stdout).not.toContain("newer-pnpm");
      expect(stdout).not.toContain("npm install -g");
      const lines = stdout.trimEnd().split("\n");
      const install = lines.indexOf(PNPM_INSTALL);
      expect(install, stdout).toBeGreaterThan(0);
      expect(lines.filter((line) => line.startsWith("  pnpm install ")), stdout).toEqual([PNPM_INSTALL]);
      expect(lines.filter((line) => line.startsWith("  corepack ")).length, stdout).toBeLessThanOrEqual(1);
      return lines[install - 1]!.startsWith("  corepack ") ? [lines[install - 1]!, PNPM_INSTALL] : [PNPM_INSTALL];
    };
    expect(await installLines("match", () => "10.12.1")).toEqual([PNPM_INSTALL]);
    expect(await installLines("other", () => "9.15.0")).toEqual([COREPACK_OTHER("9.15.0"), PNPM_INSTALL]);
    // Finding 10: a pnpm with the pin's major switches itself to the pin, so it gets no step.
    expect(await installLines("same major", () => "10.18.3")).toEqual([PNPM_INSTALL]);
    expect(await installLines("newer major", () => "11.0.0")).toEqual([COREPACK_OTHER("11.0.0"), PNPM_INSTALL]);
    expect(await installLines("none", () => null)).toEqual([COREPACK_NONE, PNPM_INSTALL]);
    // A version that could not be read is not a known mismatch: no step (the walk's own pnpm 10.12.1 read as unknown).
    expect(await installLines("unknown", () => undefined)).toEqual([PNPM_INSTALL]);
    // Finding 14: the corepack step's no-corepack way points to the Installation guide's pnpm step, within 130 too.
    for (const line of [PNPM_INSTALL, COREPACK_OTHER("11.0.0"), COREPACK_NONE]) {
      expect(line.length, line).toBeLessThanOrEqual(130);
    }
  });

  it("P2 row 5: io.pnpmVersion is asked once without --json, and not at all with --json", async () => {
    let asked = 0;
    await init([path.join(directory, "human")], () => (asked += 1, "10.12.1"));
    expect(asked).toBe(1);
    asked = 0;
    await init([path.join(directory, "json"), "--json"], () => (asked += 1, "10.12.1"));
    expect(asked).toBe(0);
  });

  it("RC walk R1/R3, E1: each Next step is one line, and omega dev, right after the install, is marked next", async () => {
    const lines = (await init([path.join(directory, "greeter")])).stdout.trimEnd().split("\n");
    const next = lines.slice(lines.indexOf("Next:") + 1, lines.findIndex((line) => line.startsWith("Sandbox: ")));
    // No continuation line: every line under Next: is a command at the two-space indent.
    for (const line of next) expect(line, line).toMatch(/^ {2}\S/u);
    const install = next.findIndex((line) => line.startsWith("  pnpm install "));
    expect(next[install + 1]).toBe(DEV_APPROVAL);
    expect(next.filter((line) => line.includes("next: "))).toEqual([DEV_APPROVAL]);
    expect(lines.filter((line) => line.includes("safe to ignore"))).toEqual([PNPM_INSTALL]);
  });

  it("no blocked wording, no every-run-waits line, one Template line and no Advanced commands block; those commands are in the README", async () => {
    const target = path.join(directory, "greeter");
    const { stdout } = await init([target]);
    expect(stdout).not.toContain("blocked");
    expect(stdout).not.toContain("every run waits");
    expect(stdout).not.toContain("Advanced commands");
    // P2 row 4: exactly one Template line (it replaces ", enterprise template" on the Created line).
    expect(stdout.split("\n").filter((line) => line.startsWith("Template:"))).toEqual([TEMPLATE_ENTERPRISE]);
    expect(stdout).not.toContain("enterprise template");
    expect(stdout).not.toContain("First-run checks:");
    expect(stdout).not.toContain("Framework check:");
    expect(stdout).not.toContain("Omega project initialized");
    const readme = await readFile(path.join(target, "README.md"), "utf8");
    const run = readme.slice(readme.indexOf("## Run"));
    for (const command of ["pnpm start", "pnpm typecheck", "omega validate --spec omega.agent.json --json", "omega workflow validate omega.workflow.json --json"]) {
      expect(run).toContain(command);
    }
  });

  it("a template with no approval step: omega dev's note names no approval, and the Checks line names what is not ready within 200 characters", async () => {
    const { stdout } = await init([path.join(directory, "lab"), "--category", "research"]);
    const lines = stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^Created greeter in .*lab \(\d+ files, echo model\)\.$/u);
    // P2 row 4: a research agent, and no approval clause (its workflow has no approval step).
    expect(lines[1]).toBe(TEMPLATE_RESEARCH);
    expect(lines[2]).toBe(smallerLine(path.join(directory, "lab")));
    expect(lines).toContain(DEV_PLAIN);
    // P2 row 3: the deploy-check count and where the details are; the not-ready names are no longer printed.
    expect(lines.at(-1)).toBe(
      "Checks: 3 of 5 deploy checks ready (needed only before you deploy, not to try the agent). Details: omega first-run status"
    );
    expect(lines.at(-1)).not.toContain("proof gates");
    expect(lines.at(-1)!.length).toBeLessThanOrEqual(200);
    expect(stdout).not.toContain("approval");
  });

  it("a hosted model: the Created line names it, and Next has no omega run line (plain omega run has only the echo model)", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const target = path.join(directory, "hosted");
    const { stdout } = await init([target, "--model", "openai:gpt-4o-mini"]);
    const lines = stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^Created greeter in .*hosted \(\d+ files, openai:gpt-4o-mini model\)\.$/u);
    // P2 row 4: the model does not change the template line.
    expect(lines[1]).toBe(TEMPLATE_ENTERPRISE);
    expect(lines[2]).toBe(smallerLine(target));
    expect(lines[3]).toBe(NOT_PORTABLE);
    expect(lines.slice(4, 8)).toEqual(["Next:", `  cd '${target}'`, PNPM_INSTALL, DEV_APPROVAL]);
    expect(lines.some((line) => line.includes("omega run"))).toBe(false);
    // With no key the agent cannot answer, so the Checks line says to set it, not that the checks can wait.
    expect(lines.at(-1)).toMatch(/^Checks: \d of 5 deploy checks ready \(set your model's API key to try the agent\)\. Details: omega first-run status$/u);
    expect(stdout).not.toContain("not to try the agent");
  });

  it("the Next lines stay within 130 characters, the corepack step too", async () => {
    // RC walk E1: the pnpm install line carries its notices, so the bound moved from 120 to 130. Another pnpm major
    // adds the corepack step before the install; finding 14: its no-corepack way points to the Installation guide's
    // pnpm step instead of a bare npm i -g.
    const lines = (await init([path.join(directory, "greeter")], () => "9.15.0")).stdout.trimEnd().split("\n");
    expect(lines).toContain(COREPACK_OTHER("9.15.0"));
    expect(lines).toContain(PNPM_INSTALL);
    for (const line of lines.filter((entry) => entry.startsWith("  ") && !entry.startsWith("  cd "))) {
      expect(line.length, line).toBeLessThanOrEqual(130);
    }
  });
});

// RC walk 3 grade, R1: synopsis, one sentence, an example (the clone caveat is the Requirements block below). P2 row 7: then an Options block, one
// flag per line with what it does and its default, every line within 120 characters.
const HELP_OPTIONS = [
  "Options:",
  "  --model echo                             the model id (default: echo, a built-in model that needs no API key)",
  "  --category enterprise|personal|realtime|engineering|research",
  "                                           the kind of agent (default: from --brief or the folder name, else enterprise,",
  "                                           a support agent)",
  "  --dir <path>                             where to write the project (same as [dir]; default: this folder)",
  "  --name \"Agent Name\"                      the agent's display name (default: from the folder name)",
  "  --id <agent-id>                          the agent's id (default: the name, lowercase with dashes)",
  "  --brief \"...\"                            one sentence on what the agent does; picks its kind, tools and workflow",
  "  --sandbox local|auto|docker|none|remote  where shell commands run (default: local; docker if local can't run here)",
  "  --sandbox-provider e2b|daytona           with --sandbox remote: the sandbox provider (default: e2b)",
  "  --template langgraph-python              a Python LangGraph starter instead (takes only --dir, --force and --json)",
  "  --force                                  replace files that already exist",
  "  --yes, -y                                accepted for scripts that pass it; omega init asks nothing",
  "  --json                                   print the result as JSON instead of this summary"
];

// Repair 2 (A4): the clone caveat moves out of the top into a Requirements block after the options, wrapped at a space
// so every line is within 120 characters, with an example that names the core package.
const REQUIREMENT_SENTENCE =
  "From a published CLI (@future-agi/omega), omega init writes a project pinned to published @future-agi/omega* npm " +
  "packages (override with OMEGA_INIT_CORE_DEPENDENCY). With OMEGA_OFFLINE=1, it writes a declared agent (omega.agent.json, no npm packages); --brief, --category and --sandbox remote then need an Omega clone or OMEGA_INIT_CORE_DEPENDENCY.";
const REQUIREMENT_EXAMPLE = "  Example: OMEGA_INIT_CORE_DEPENDENCY=file:/path/to/omega-core.tgz omega init demo --model echo";
const REQUIREMENT_LINES = [
  "Requirements:",
  "  From a published CLI (@future-agi/omega), omega init writes a project pinned to published @future-agi/omega* npm",
  "  packages (override with OMEGA_INIT_CORE_DEPENDENCY). With OMEGA_OFFLINE=1, it writes a declared agent",
  "  (omega.agent.json, no npm packages); --brief, --category and --sandbox remote then need an Omega clone or",
  "  OMEGA_INIT_CORE_DEPENDENCY.",
  REQUIREMENT_EXAMPLE
];

describe("omega init --help: three lines, an Options block, then a Requirements block (RC walk 3 R1, P2 row 7, repair 2)", () => {
  it("synopsis, what it does, an example, then one option per line, then the clone requirement wrapped within 120", async () => {
    let stdout = "";
    expect(await initCommand(["--help"], { stdout: { write: (chunk: string) => void (stdout += chunk) } })).toBe(0);
    const lines = stdout.trimEnd().split("\n");
    expect(lines.slice(0, 3)).toEqual([
      "omega init [dir] [--model echo] [--category enterprise|personal|realtime|engineering|research] [--force] [--json]",
      "Scaffold an agent project (agent spec, workflow, eval, quickstart) in [dir], or this folder, ready for pnpm install and omega dev.",
      "Example: omega init demo --model echo"
    ]);
    expect(lines.indexOf("Options:")).toBe(3);
    expect(lines.slice(3, 3 + HELP_OPTIONS.length)).toEqual(HELP_OPTIONS);
    const requirements = lines.slice(3 + HELP_OPTIONS.length);
    expect(requirements[0]).toBe("Requirements:");
    expect(requirements.at(-1)).toBe(REQUIREMENT_EXAMPLE);
    const wrapped = requirements.slice(1, -1);
    for (const line of wrapped) expect(line, line).toMatch(/^ {2}\S/u);
    expect(wrapped.map((line) => line.slice(2)).join(" ")).toBe(REQUIREMENT_SENTENCE);
    expect(requirements).toEqual(REQUIREMENT_LINES);
    expect(lines).toHaveLength(3 + HELP_OPTIONS.length + REQUIREMENT_LINES.length);
    expect(stdout).not.toContain("Other options:");
    for (const line of lines.slice(0, 3)) expect(line.startsWith("From a CLI installed"), line).toBe(false);
    for (const line of lines.slice(3)) expect(line.length, line).toBeLessThanOrEqual(120); // Options and Requirements; lines 1-3 are unchanged
  });

  it("the Options block: one flag per line, descriptions at column 43, a long flag alone with its description below, in the same column", async () => {
    let stdout = "";
    expect(await initCommand(["--help"], { stdout: { write: (chunk: string) => void (stdout += chunk) } })).toBe(0);
    const lines = stdout.trimEnd().split("\n");
    const at = lines.indexOf("Options:");
    expect(at).toBe(3);
    const options = lines.slice(at + 1, lines.indexOf("Requirements:"));
    expect(options).toHaveLength(HELP_OPTIONS.length - 1);
    const flags = options.filter((line) => line.startsWith("  --")).map((line) => line.trim().split(/\s+/u)[0]);
    expect(flags).toEqual(["--model", "--category", "--dir", "--name", "--id", "--brief", "--sandbox", "--sandbox-provider", "--template", "--force", "--yes,", "--json"]);
    for (const line of options) {
      if (line.startsWith("  --") && line.trim().length > 40 && !/\s{2}/u.test(line.trim())) {
        // A flag longer than 40 characters sits alone; its description is on the next lines, in the same column as the
        // others, wrapped so the --category default (finding 13) stays within 120 characters.
        expect(options[options.indexOf(line) + 1], line).toMatch(/^ {43}\S/u);
      } else if (line.startsWith("  --")) {
        expect(line.slice(0, 43), line).toMatch(/^ {2}--\S.* {2,}$/u);
        expect(line[43], line).toMatch(/\S/u);
      } else {
        expect(line, line).toMatch(/^ {43}\S/u);
        expect(line.length, line).toBeLessThanOrEqual(120);
      }
    }
  });
});

// J21-002's intent: where the first run needs a provisioning step (a Docker image to build or pull), the Next block
// lists that step, the install, then the generated start command, which runs the agent in that sandbox.
describe("omega init's next steps provision the sandbox before the start command (J21-002, walk 2 S2 round 2)", () => {
  let directory: string;

  beforeEach(async () => {
    directory = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-init-summary-provision-")));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("a host where Docker holds network none: docker pull, the install, pnpm start, then omega dev and omega run", async () => {
    const target = path.join(directory, "greeter");
    let stdout = "";
    expect(await initCommand([target, "--id", "greeter", "--name", "Greeter"], {
      stdout: { write: (chunk: string) => void (stdout += chunk) },
      stderr: { write: () => undefined },
      sandboxNetworkHost: { platform: "win32", probeDocker: () => ({ usable: true, serverVersion: "29.2.1" }) },
      pnpmVersion: () => "10.12.1"
    } as Parameters<typeof initCommand>[1])).toBe(0);
    const lines = stdout.split("\n");
    const at = lines.indexOf("Next:");
    expect(lines.slice(at + 1, at + 7)).toEqual([
      `  cd '${target}'`,
      "  docker pull node:22-bookworm",
      PNPM_INSTALL,
      "  pnpm start",
      DEV_APPROVAL,
      RUN
    ]);
  });

  it("no provisioning step: no start command in the next steps", async () => {
    let stdout = "";
    expect(await initCommand([path.join(directory, "plain"), "--id", "greeter", "--name", "Greeter"], {
      stdout: { write: (chunk: string) => void (stdout += chunk) },
      stderr: { write: () => undefined },
      sandboxNetworkHost: SIMULATED_HOST,
      pnpmVersion: () => "10.12.1"
    } as Parameters<typeof initCommand>[1])).toBe(0);
    expect(stdout).not.toContain("  pnpm start");
  });
});
