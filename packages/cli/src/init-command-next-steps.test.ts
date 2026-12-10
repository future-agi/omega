import { realpathSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initCommand, type InitCommandResult } from "./init-command.js";

const heading = "Next:\n";
const projectCommands = [
  "pnpm install",
  "pnpm start",
  "pnpm typecheck",
  "omega first-run evidence --workflow-run trace_id --eval-result eval_id --simulation-result simulation_id --release release_id --json",
  "omega first-run status --json",
  "omega validate --spec omega.agent.json --json",
  "omega workflow validate omega.workflow.json --json",
  "omega framework check .omega/framework/greeter/omega.framework.json --json",
  "omega framework commands .omega/framework/greeter/omega.framework.json --script"
];
// P2 row 6: the README's Run block is the JSON commands minus every `omega first-run` and `omega framework` command;
// those move to the README's Release section, needed only before a deploy.
const readmeRunCommands = projectCommands.filter(
  (command) => !command.startsWith("omega first-run") && !command.startsWith("omega framework")
);
/** P2 row 6: the README's Release section, exact, from its heading to the next heading. */
function releaseSection(id: string): string {
  return [
    "## Release",
    "",
    "Needed only before you deploy, not to try the agent. Check what is still missing:",
    "",
    "```bash",
    "omega first-run status --json",
    `omega framework check .omega/framework/${id}/omega.framework.json --json`,
    `omega framework commands .omega/framework/${id}/omega.framework.json --script`,
    "```",
    "",
    "After a workflow run, an eval and a simulation, record their ids. Replace `trace_id`, `eval_id`, `simulation_id` and `release_id` with yours; never pass a credential as an id:",
    "",
    "```bash",
    "omega first-run evidence --workflow-run trace_id --eval-result eval_id --simulation-result simulation_id --release release_id --json",
    "```",
    "",
    "`omega first-run status` lists each deploy check and what is still missing.",
    "",
    "## First Run Posture",
    ""
  ].join("\n");
}
/** P2 row 4: the Template line, right under the Created line, with the flag that picks it. */
const enterpriseTemplateLine = "Template: enterprise (--category), a support agent whose workflow asks for your approval.";
const researchTemplateLine = "Template: research (--category), a research agent.";
/** P2 row 4: under it, the smaller starter as a command, into `<dir>-py` next to the new project (cwd-relative). */
const smallerLine = (dir: string): string => `Smaller, in Python (6 files): omega init ${dir}-py --template langgraph-python`;
/** P2 row 8: printed only when package.json links this machine's checkout; these tests pin the core dependency. */
const notPortableLine = "Not portable: package.json links this machine's Omega checkout by absolute path, so it installs only here, and only that checkout's omega serves it.";
/** P2 row 3: the Checks line, with or without the deploy-only parenthetical. */
const checksLine = /^Checks: \d of \d deploy checks ready( \(needed only before you deploy, not to try the agent\))?\. Details: omega first-run status$/u;
// Walk 2 S2 and RC walk 3 R2: the human next steps are the install, omega dev and one omega run, each with what it
// does; the project's other commands are in the README's Run block, not printed. RC walk 4 R3: under the install, a
// line names pnpm's two harmless notices. RC walk R1/R3 and E1: that note is on the install line itself, one line per
// step, and omega dev, the step after the install, says it is next. P2 row 5: init() injects the pinned pnpm
// (io.pnpmVersion), so the note only names the build-script notices.
const humanCommands = [
  "pnpm install        its build-script notices are safe to ignore",
  "omega dev           next: opens Studio; workflow runs wait for your approval under \"Waiting for you\"",
  "omega run --spec omega.agent.json --input \"hello\"    runs the agent in this terminal"
];
/** omega dev's note for a template with no approval step. */
const plainDev = "omega dev           next: opens Studio in your browser (or prints a link)";
const advancedCommands = [
  "pnpm start",
  "pnpm typecheck",
  "omega validate --spec omega.agent.json --json",
  "omega workflow validate omega.workflow.json --json"
];

// These tests only inspect output and scaffold files; none of the printed commands is executed.
describe("init next commands use the generated project's directory (DX-07)", () => {
  let previousCwd: string;
  let directory: string;

  beforeEach(async () => {
    previousCwd = process.cwd();
    // Resolve macOS's /var -> /private/var alias so an absolute current-directory input is exact.
    directory = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-init-next-steps-")));
    process.chdir(directory);
    vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", "workspace:*");
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  it("prints a single-quoted cd before every existing next step for a path with a space and apostrophe", async () => {
    const stdout = await init(["team space/it's agent"]);
    const quotedParent = directory.replaceAll("'", "'\\''");
    // POSIX: close the single quote, backslash-escape one apostrophe, then reopen the quote.
    const cd = `cd '${quotedParent}/team space/it'\\''s agent'`;
    expect(nextCommands(stdout)).toEqual([cd, ...humanCommands]);
    expect(process.cwd()).toBe(directory);
  });

  it("includes cd in JSON commands without changing its fields or adding an absolute path to the scaffold README", async () => {
    const target = path.join(directory, "team space", "it's agent");
    const result = JSON.parse(await init(["--dir", target, "--json"])) as InitCommandResult;
    const quotedParent = directory.replaceAll("'", "'\\''");
    expect(result.commands).toEqual([`cd '${quotedParent}/team space/it'\\''s agent'`, ...projectCommands]);
    expect(result.targetDir).toBe(target);
    expect(Object.keys(result).sort()).toEqual([
      "action", "agentId", "category", "commands", "files", "firstRun", "frameworkCheck", "guardrails",
      "sandbox", "signals", "targetDir", "tools", "workflowApproval" // fw119: the scaffold's approval step (absent when it has none)
    ]);
    expect(result.firstRun.commands.some((command) => command.startsWith("cd "))).toBe(false);
    const readme = await readFile(path.join(target, "README.md"), "utf8");
    // P2 row 6: the Run block keeps the try-it commands; the release commands are in the Release section.
    expect(readme).toContain(`## Run\n\n\`\`\`bash\n${readmeRunCommands.join("\n")}\n\`\`\`\n`);
    expect(readme).toContain(releaseSection("greeter"));
    expect(readme).toContain("intended job.\n\n## Release\n");
    expect(readme).not.toContain("Use `omega first-run evidence");
    expect(readme.split("\n").filter((line) => line.startsWith("## "))).toEqual([
      "## Install", "## Run", "## What Was Created", "## Release", "## First Run Posture", "## Lifecycle Workplan"
    ]);
    expect(readme).not.toContain(target);
    expect(process.cwd()).toBe(directory);
  });

  it.each(["omitted", "dot", "absolute", "normalized"] as const)(
    "leaves human and JSON commands unchanged for the current directory (%s)",
    async (form) => {
      const args = form === "omitted" ? [] : form === "dot" ? ["."]
        : form === "absolute" ? ["--dir", directory] : ["--dir", "child/.."];
      expect(nextCommands(await init(args))).toEqual(humanCommands);
      const result = JSON.parse(await init([...args, "--force", "--json"])) as InitCommandResult;
      expect(result.commands).toEqual(projectCommands);
      expect(result.targetDir).toBe(directory);
      expect(process.cwd()).toBe(directory);
    }
  );
});

// omega init's output for the default project, read as the lines a person sees, top to bottom.
describe("omega init leads with the Studio path", () => {
  let previousCwd: string;
  let directory: string;

  beforeEach(async () => {
    previousCwd = process.cwd();
    directory = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-init-studio-first-")));
    process.chdir(directory);
    vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", "workspace:*");
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  it("next three commands first", async () => {
    const lines = (await init(["greeter"])).split("\n");
    // P2 row 4: the template moved off the Created line to its own line.
    expect(lines[0]).toMatch(/^Created greeter in .* \(\d+ files, echo model\)\.$/u);
    expect(lines[0]?.startsWith(`Created greeter in ${path.join(directory, "greeter")} (`)).toBe(true);
    expect(lines[1]).toBe(enterpriseTemplateLine);
    expect(lines[2]).toBe(smallerLine("greeter"));
    // P2 row 8: OMEGA_INIT_CORE_DEPENDENCY is pinned here, so nothing links this checkout: no Not portable line.
    expect(lines.some((line) => line.startsWith("Not portable"))).toBe(false);
    expect(lines).not.toContain(notPortableLine);
    expect(lines.slice(3, 8)).toEqual([
      heading.trimEnd(),
      `  cd '${directory.replaceAll("'", "'\\''")}/greeter'`,
      ...humanCommands.map((command) => `  ${command}`)
    ]);
  });

  it("no '<runId>' approve command", async () => {
    const stdout = await init(["greeter"]);
    expect(stdout).not.toContain("<runId>");
    expect(stdout).not.toContain("omega workflow approve");
    const lines = stdout.split("\n");
    // omega dev's note says Studio workflow runs wait for approval; no Workflow: line.
    expect(lines.filter((line) => line.startsWith("Workflow:"))).toEqual([]);
    // P2 row 4: the Template line says the workflow asks for approval; the omega dev note says where.
    expect(lines.filter((line) => line.includes("approval"))).toEqual([enterpriseTemplateLine, `  ${humanCommands[1]}`]);
    // A template with no approval step names no approval at all.
    const research = await init(["lab", "--category", "research"]);
    expect(research).not.toContain("approval");
    expect(research).not.toContain("<runId>");
    expect(research.split("\n").slice(1, 3)).toEqual([researchTemplateLine, smallerLine("lab")]);
    expect(nextCommands(research)).toContain(plainDev);
  });

  it("no advanced commands block: those commands are in the README's Run block", async () => {
    const stdout = await init(["greeter"]);
    const lines = stdout.trimEnd().split("\n");
    expect(stdout).not.toContain("Advanced commands");
    // The Checks line is the end of the output.
    // P2 row 3: deploy checks, said to be needed only before a deploy; no not-ready names.
    expect(lines.at(-1)).toMatch(checksLine);
    expect(stdout).not.toContain("launch checks");
    expect(stdout).not.toContain("not yet:");
    for (const command of advancedCommands) expect(lines.some((line) => line.includes(command))).toBe(false);
    expect(lines.some((line) => line.includes("omega first-run evidence") || line.includes("omega framework"))).toBe(false);
    const readme = await readFile(path.join(directory, "greeter", "README.md"), "utf8");
    for (const command of advancedCommands) expect(readme).toContain(command);
    // P2 row 6: the README's Run block has exactly the try-it commands; release commands live under ## Release.
    expect(readme).toContain(`## Run\n\n\`\`\`bash\n${readmeRunCommands.join("\n")}\n\`\`\`\n`);
    expect(readme).toContain(releaseSection("greeter"));
  });
});

async function init(args: readonly string[]): Promise<string> {
  let stdout = "";
  const code = await initCommand([...args, "--id", "greeter", "--name", "Greeter"], {
    stdout: { write: (chunk: string) => void (stdout += chunk) },
    stderr: { write: () => undefined },
    // Simulated host: no real confinement probe, Docker invocation or provider call.
    sandboxNetworkHost: { platform: "darwin", hasExecutable: () => true },
    // P2 row 5: the user's pnpm is the pinned one, never the VM's real pnpm.
    pnpmVersion: () => "10.12.1"
  });
  expect(code).toBe(0);
  return stdout;
}

/** The indented command lines directly under the "Next commands" heading, without their indent. */
function nextCommands(stdout: string): string[] {
  expect(stdout).toContain(heading);
  const after = stdout.slice(stdout.indexOf(heading) + heading.length).split("\n");
  const end = after.findIndex((line) => !line.startsWith("  "));
  return (end === -1 ? after : after.slice(0, end)).map((line) => line.slice(2));
}
