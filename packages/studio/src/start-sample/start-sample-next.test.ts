// An empty folder never dead-ends (release walk omega-studio#3 step 3). With its samples, `GET /studio/v1/samples`
// offers to create one in the empty folder, as before. A Studio installed without them answers with the next step
// instead, first words first: where to run the one command (in another terminal, leaving omega dev running; in a new
// Command Prompt window on Windows), the command between the reason's only two backticks, which makes a first agent
// with the omega that started this Studio and installs what it imports (`cd <folder> && omega init . && npm install`
// for an installed CLI, `cd <folder> && node <checkout>/packages/cli/dist/index.js init . && pnpm install` for a
// repository checkout), then when Studio shows the agent, in the words the Add Studio to my code card uses. A folder
// that already has a project (a file `omega init` would replace, an omega.studio.json, agents) gets no command: it is
// pointed at Add Studio to my code, and told what was found. A Studio omega did not start (a test runner, a program
// embedding Studio) names no command. The folders are real temporary folders outside this repository; a Studio without
// samples is a module looked up from a folder that has none, as a bare bundle is.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { currentStudioStart, firstAgentCommand, NO_SAMPLES, STUDIO_SAMPLES_DIR, studioSampleList, type StudioStart } from "./start-sample.js";

const REPO = path.resolve(STUDIO_SAMPLES_DIR, "..", "..", "..");
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function scratch(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  expect(path.relative(REPO, dir).startsWith(".."), "the folder is outside the repository").toBe(true);
  return dir;
}

/** An empty project folder named `name`, outside the repository. */
function emptyProject(name = "scratch"): string {
  const root = path.join(scratch("studio-next-project-"), name);
  mkdirSync(root);
  return root;
}

/** A project folder holding these files (empty), as `omega init` would find it. */
function projectWith(files: readonly string[]): string {
  const root = emptyProject();
  for (const file of files) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    if (file === ".omega/framework") mkdirSync(path.join(root, file));
    else writeFileSync(path.join(root, file), "");
  }
  return root;
}

/** A module of a Studio installed without its samples: no folder beside it, or one up, holds one. */
function samplelessModule(): string {
  const root = path.join(scratch("studio-next-bundle-"), "omega");
  mkdirSync(path.join(root, "chunks"), { recursive: true });
  return pathToFileURL(path.join(root, "chunks", "studio-0000.mjs")).href;
}

/** omega dev started by the installed CLI (npm; install.sh's copy has the same omega.mjs entry). */
const INSTALLED: StudioStart = { entry: "/usr/local/lib/node_modules/@future-agi/omega/omega.mjs", platform: "linux" };
/** The same, on Windows. */
const WINDOWS: StudioStart = { entry: "C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@future-agi\\omega\\omega.mjs", platform: "win32" };
/** omega dev started from a repository checkout's built CLI (bin/omega.mjs points argv[1] at dist/index.js). */
const CHECKOUT_ENTRY = "/home/alice/src/omega/packages/cli/dist/index.js";
const CHECKOUT: StudioStart = { entry: CHECKOUT_ENTRY, platform: "linux" };
/** Not omega: the test runner's own file, as process.argv[1] is under vitest. */
const RUNNER: StudioStart = { entry: "/home/alice/src/omega/node_modules/vitest/vitest.mjs", platform: "linux" };

/** Where the command is to be run: never the terminal running omega dev, which reads keys (o, q), not commands. */
const ANOTHER_TERMINAL = "Run this in another terminal and leave omega dev running:";
const COMMAND_PROMPT = "Run this in a new Command Prompt window and leave omega dev running:";
/** When Studio shows the agent: the Add Studio to my code card's words ("Studio reloads on its own once it is saved."). */
const SHOWS_WHEN = "Studio reloads on its own once the install finishes. While it installs, Studio may say a package is missing; " +
  "that clears when the install is done. If the agent still does not load after that, restart omega dev.";
const nextStep = (command: string, where = ANOTHER_TERMINAL) => `${where} \`${command}\` ${SHOWS_WHEN}`;
/** What a folder that already has a project is told: no command, the card that adds Studio to existing code first. */
const ADD_YOUR_AGENT = "Add your agent to omega.studio.json as shown under Add Studio to my code.";
const alreadyHas = (files: string) => `${ADD_YOUR_AGENT} This folder already has ${files}, which omega init would replace.`;
const HAS_MANIFEST = "Add your agent to the omega.studio.json in this folder, as shown under Add Studio to my code.";
const HAS_AGENTS = `${ADD_YOUR_AGENT} This project already has agents.`;
/** Every file `omega init` writes at a fixed place (packages/cli/src/init-command.ts), and its framework folder. */
const INIT_WRITES = [
  "omega.agent.json", "omega.capabilities.json", "omega.workflow.json", "omega.blueprint.json", "omega.eval.json",
  "omega.simulation.json", ".omega/first-run.json", ".omega/first-run-evidence.json", ".omega/framework", "quickstart.ts",
  "tools.ts", "skills.ts", "scripts/check-scaffold.ts", "sandbox/Dockerfile", "AGENTS.md", "README.md", "package.json",
  "tsconfig.json", ".env.example", ".gitignore"
];

describe("an empty folder never dead-ends", () => {
  it("with samples, the empty folder's card offers a button that creates the sample", () => {
    const root = emptyProject();
    // However this Studio was started, an empty folder can have the sample, so the card offers to create it.
    for (const start of [INSTALLED, CHECKOUT, RUNNER, WINDOWS]) {
      expect(studioSampleList(root, 0, undefined, start)).toMatchObject({
        canCreate: true, reason: null, samples: [{ id: "support-desk", folder: "studio-samples/support-desk" }]
      });
    }
  });

  it("without samples, the card gives the exact command to make a first agent here with a Copy button, and never only says samples are missing", () => {
    const root = emptyProject();
    expect(root, "a temporary folder whose path needs no quoting").toMatch(/^[\w@+:,./-]+$/);
    const sampleless = samplelessModule();
    const list = studioSampleList(root, 0, sampleless, INSTALLED);
    expect(list.samples).toEqual([]);
    expect(list.canCreate).toBe(false);
    // One paste makes the agent and installs what it imports; Studio shows it once the install finishes.
    expect(list.reason).toBe(nextStep(`cd ${root} && omega init . && npm install`));
    expect(list.reason).not.toContain(NO_SAMPLES);
    // The command is between the reason's only two backticks: what the card shows on its own line and copies with
    // Copy command. The words on each side are whole lines: where to run it, then when the agent shows.
    expect(list.reason?.split("`")).toEqual([`${ANOTHER_TERMINAL} `, `cd ${root} && omega init . && npm install`, ` ${SHOWS_WHEN}`]);
    // A folder whose name needs quoting gets it, so the copied command is one paste.
    const spaced = emptyProject("my agents");
    expect(studioSampleList(spaced, 0, sampleless, INSTALLED).reason).toBe(nextStep(`cd '${spaced}' && omega init . && npm install`));
    // omega dev's own list (the route passes no start) reads how this process was started.
    const saved = process.argv[1];
    process.argv[1] = INSTALLED.entry ?? "";
    try {
      expect(currentStudioStart()).toEqual({ entry: INSTALLED.entry, platform: process.platform });
      expect(studioSampleList(root, 0, sampleless).reason).toContain(`\`cd ${root} && omega init . && npm install\` ${SHOWS_WHEN}`);
    } finally {
      process.argv.splice(1, 1, ...(saved === undefined ? [] : [saved]));
    }
  });

  it("without samples, a folder that already has a project gets no command: it is pointed at Add Studio to my code", () => {
    const sampleless = samplelessModule();
    // An existing repository: `omega init` would refuse to overwrite these, and its --force would replace them.
    const repo = emptyProject("my-repo");
    writeFileSync(path.join(repo, "package.json"), "{\"name\": \"my-repo\"}\n");
    writeFileSync(path.join(repo, "README.md"), "# My repo\n");
    for (const start of [INSTALLED, CHECKOUT, RUNNER, WINDOWS]) {
      const list = studioSampleList(repo, 0, sampleless, start);
      expect(list).toEqual({ samples: [], canCreate: false, reason: alreadyHas("README.md and package.json") });
      expect(list.reason).not.toContain("`");
      expect(list.reason).not.toContain("omega init .");
    }
    // Any one file `omega init` writes is enough, and is named.
    for (const file of INIT_WRITES) {
      expect(studioSampleList(projectWith([file]), 0, sampleless, INSTALLED).reason, file).toBe(alreadyHas(file));
    }
    // So is an omega.studio.json (the agent goes in it), or agents omega dev has loaded.
    const manifest = emptyProject();
    writeFileSync(path.join(manifest, "omega.studio.json"), "{\"entries\": []}");
    expect(studioSampleList(manifest, 0, sampleless, INSTALLED).reason).toBe(HAS_MANIFEST);
    expect(studioSampleList(emptyProject(), 2, sampleless, INSTALLED).reason).toBe(HAS_AGENTS);
    // omega dev's own files in the folder (its dev store under .omega/studio/, .omega/.gitignore) leave it empty.
    const used = emptyProject();
    mkdirSync(path.join(used, ".omega", "studio"), { recursive: true });
    writeFileSync(path.join(used, ".omega", ".gitignore"), "*\n");
    writeFileSync(path.join(used, ".omega", "studio", "studio.sqlite"), "");
    expect(studioSampleList(used, 0, sampleless, INSTALLED).reason).toBe(nextStep(`cd ${used} && omega init . && npm install`));
  });

  it("the command matches how this Studio was started", () => {
    const root = "/home/alice/scratch";
    // An installed CLI is the `omega` command, and its projects install with npm: npm's copy and install.sh's.
    expect(firstAgentCommand(root, INSTALLED)).toBe("cd /home/alice/scratch && omega init . && npm install");
    expect(firstAgentCommand(root, { entry: "/home/alice/.local/share/omega/node_modules/@omega/cli/omega.mjs", platform: "darwin" }))
      .toBe("cd /home/alice/scratch && omega init . && npm install");
    // A repository checkout runs its built CLI with node, as the installation guide's omega() does; its projects use pnpm.
    expect(firstAgentCommand(root, CHECKOUT)).toBe(`cd /home/alice/scratch && node ${CHECKOUT_ENTRY} init . && pnpm install`);
    expect(firstAgentCommand(root, { entry: "/home/alice/My Code/omega/packages/cli/dist/index.js", platform: "linux" }))
      .toBe("cd /home/alice/scratch && node '/home/alice/My Code/omega/packages/cli/dist/index.js' init . && pnpm install");
    // Quoting is the shell's: single quotes (a quote inside closed and reopened), double quotes on Windows.
    expect(firstAgentCommand("/home/alice/my agents", INSTALLED)).toBe("cd '/home/alice/my agents' && omega init . && npm install");
    expect(firstAgentCommand("/home/alice/it's", INSTALLED)).toBe(`cd '/home/alice/it'\\''s' && omega init . && npm install`);
    expect(firstAgentCommand("/home/alice/a\\b", INSTALLED)).toBe("cd '/home/alice/a\\b' && omega init . && npm install");
    expect(firstAgentCommand("/home/alice/a&b", INSTALLED)).toBe("cd '/home/alice/a&b' && omega init . && npm install");
    // On Windows, cd /d (Command Prompt's): a plain cd to a folder on another drive would leave omega init in the wrong folder.
    expect(firstAgentCommand("D:\\work\\scratch", WINDOWS)).toBe("cd /d D:\\work\\scratch && omega init . && npm install");
    expect(firstAgentCommand("C:\\Users\\alice\\my agents", { entry: "C:\\src\\omega\\packages\\cli\\dist\\index.js", platform: "win32" }))
      .toBe("cd /d \"C:\\Users\\alice\\my agents\" && node C:\\src\\omega\\packages\\cli\\dist\\index.js init . && pnpm install");
    // Not started by omega: no command (never a guess), and the list says only that there are no samples.
    for (const entry of [undefined, "", RUNNER.entry, "/home/alice/app/server.js", "/home/alice/src/omega/packages/studio/dist/index.js"]) {
      expect(firstAgentCommand(root, { entry, platform: "linux" })).toBeUndefined();
    }
    // The reason marks the command with backticks, so a folder name holding one gets no command.
    expect(firstAgentCommand("/home/alice/`x`", INSTALLED)).toBeUndefined();
    // Through the list: each start gives its own command for the same folder.
    const project = emptyProject();
    const sampleless = samplelessModule();
    expect(studioSampleList(project, 0, sampleless, INSTALLED).reason).toBe(nextStep(`cd ${project} && omega init . && npm install`));
    expect(studioSampleList(project, 0, sampleless, CHECKOUT).reason)
      .toBe(nextStep(`cd ${project} && node ${CHECKOUT_ENTRY} init . && pnpm install`));
    expect(studioSampleList(project, 0, sampleless, RUNNER)).toEqual({ samples: [], canCreate: false, reason: NO_SAMPLES });
  });

  it("without samples the card's heading is an action and its first words are the step", () => {
    // The card's heading is the browser's ("Make a first agent", ux-empty-folder-next.test.tsx); it is given for a reason
    // that holds a command between backticks, or names Add Studio to my code. Here: every reason a Studio without its
    // samples gives for a folder with no agents opens with what to do, never with what is missing.
    const sampleless = samplelessModule();
    const empty = emptyProject();
    const reasons = [
      studioSampleList(empty, 0, sampleless, INSTALLED).reason,
      studioSampleList(empty, 0, sampleless, CHECKOUT).reason,
      studioSampleList(empty, 0, sampleless, WINDOWS).reason
    ];
    for (const reason of reasons) {
      expect(reason?.startsWith("Run this "), reason ?? "").toBe(true);
      expect(reason?.split("`")).toHaveLength(3);
    }
    for (const reason of [
      studioSampleList(projectWith(["README.md", ".gitignore"]), 0, sampleless, INSTALLED).reason,
      studioSampleList(projectWith(["omega.studio.json"]), 0, sampleless, INSTALLED).reason
    ]) {
      expect(reason?.startsWith("Add your agent to "), reason ?? "").toBe(true);
      expect(reason).toContain("as shown under Add Studio to my code");
      reasons.push(reason);
    }
    // The sentence about the missing samples is gone from every next step: the heading and the step say enough.
    for (const reason of reasons) expect(reason).not.toContain(NO_SAMPLES);
    // A Studio omega did not start has no step to give and says only that (the card keeps "Start from a sample").
    expect(studioSampleList(empty, 0, sampleless, RUNNER).reason).toBe(NO_SAMPLES);
  });

  it("the command is to be run in another terminal (Command Prompt on Windows) and the pickup words match Add Studio to my code", () => {
    const sampleless = samplelessModule();
    const root = emptyProject();
    expect(root, "a temporary folder whose path needs no quoting, on either shell").toMatch(/^[\w@+:,./-]+$/);
    // Not "in a terminal": the one running omega dev reads keys (o opens Studio, q stops it), so a paste there runs nothing.
    const posix = studioSampleList(root, 0, sampleless, INSTALLED).reason ?? "";
    expect(posix.startsWith(`${ANOTHER_TERMINAL} \``)).toBe(true);
    expect(posix).not.toContain("Command Prompt");
    // On Windows the command is Command Prompt's (cd /d; PowerShell refuses it), so that is where it is to be run.
    const windows = studioSampleList(root, 0, sampleless, WINDOWS).reason ?? "";
    expect(windows).toBe(nextStep(`cd /d ${root} && omega init . && npm install`, COMMAND_PROMPT));
    expect(windows).not.toContain("another terminal");
    // When the agent shows, in the Add Studio to my code card's words: Studio reloads on its own once the step is done,
    // and restarting omega dev covers the rest (reloads turned off, an install a reload came before). No promise that it
    // shows "as soon as" anything, and no "keep this Studio open".
    for (const reason of [posix, windows]) {
      expect(reason.endsWith(` ${SHOWS_WHEN}`)).toBe(true);
      expect(reason).toContain("Studio reloads on its own once ");
      expect(reason).toMatch(/restart omega dev\.$/);
      expect(reason).not.toMatch(/as soon as|keep this Studio open/);
    }
  });

  it("a folder holding files omega init would replace gets no command and plain words saying so", () => {
    const sampleless = samplelessModule();
    // A fresh clone: what was found is named, in plain words, after the step; no command and no "a project".
    const clone = projectWith(["README.md", ".gitignore"]);
    const reason = studioSampleList(clone, 0, sampleless, INSTALLED).reason ?? "";
    expect(reason).toBe("Add your agent to omega.studio.json as shown under Add Studio to my code. " +
      "This folder already has README.md and .gitignore, which omega init would replace.");
    expect(reason).not.toContain("`");
    expect(reason).not.toMatch(/omega init \.|npm install|Run this|a project/);
    // Up to three files are named, then how many more.
    const three = projectWith(["README.md", "package.json", "tsconfig.json"]);
    expect(studioSampleList(three, 0, sampleless, INSTALLED).reason).toBe(alreadyHas("README.md, package.json and tsconfig.json"));
    const four = projectWith(["README.md", "package.json", "tsconfig.json", ".gitignore"]);
    expect(studioSampleList(four, 0, sampleless, INSTALLED).reason).toBe(alreadyHas("README.md, package.json, tsconfig.json and 1 other file"));
    const five = projectWith(["AGENTS.md", "README.md", "package.json", "tsconfig.json", ".gitignore"]);
    expect(studioSampleList(five, 0, sampleless, WINDOWS).reason).toBe(alreadyHas("AGENTS.md, README.md, package.json and 2 other files"));
    // However omega dev was started: the files decide, not the command it would have given.
    for (const start of [INSTALLED, CHECKOUT, RUNNER, WINDOWS]) {
      expect(studioSampleList(clone, 0, sampleless, start).reason).toBe(reason);
    }
  });
});
