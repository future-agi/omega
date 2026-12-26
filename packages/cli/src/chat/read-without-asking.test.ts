/** What Omega reads in a project without a question is on the list that a line to another branch asks. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INSTRUCTION_FILE_NAMES, loadInstructionFiles } from "../instruction-files.js";
import { loadChatConfig } from "./config.js";
import { buildDirectoryTrustInventory } from "./directory-trust-inventory.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { loadWorkspaceLifecycleHooks } from "./lifecycle-hooks.js";
import { readWithoutAsking } from "./read-without-asking.js";
import { CHAT_PROJECT_SPEC_FILE, chatProjectNetworkSandbox } from "./sandbox-start-line.js";
import { discoverSkillFiles, SKILL_FILE_ROOTS, SKILLS_LOCK_FILENAME } from "./skill-files.js";
import { WORKTREE_SETUP_CONFIG_PATH } from "./worktree-setup.js";

/** Every path that something looks at while `watched.on` is true. */
const watched = vi.hoisted(() => {
  const paths = new Set<string>();
  const state = { on: false };
  const watch = <M extends object>(real: M): M => {
    const made = Object.fromEntries(
      Object.entries(real).map(([name, value]) => [
        name,
        typeof value === "function" && !/^[A-Z]/.test(name)
          ? Object.assign((...args: unknown[]): unknown => {
              const [target] = args;
              if (state.on && (typeof target === "string" || target instanceof Uint8Array))
                paths.add(String(target));
              return (value as (...given: unknown[]) => unknown)(...args);
            }, value)
          : value,
      ]),
    );
    return { ...made, default: made } as unknown as M;
  };
  return { paths, state, watch };
});
vi.mock("node:fs", async (load) => watched.watch(await load<typeof import("node:fs")>()));
vi.mock("node:fs/promises", async (load) =>
  watched.watch(await load<typeof import("node:fs/promises")>()),
);

/** In the tests a folder of this name stands for another computer. */
const here = (place: string): boolean => !place.includes("other-computer");
let top: string;
let root: string;
const write = (file: string, text = "x\n"): void => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
};
beforeEach(() => {
  top = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-reads-")));
  root = path.join(top, "project");
  mkdirSync(root);
});
afterEach(() => rmSync(top, { recursive: true, force: true }));

describe("what Omega reads in a project without a question", () => {
  it("is on the list: every file of the project that its loaders look at", async () => {
    const env = { HOME: path.join(top, "home"), OMEGA_HOME: path.join(top, "omega-home") };
    recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "s", env });
    for (const name of INSTRUCTION_FILE_NAMES) write(name);
    for (const name of ["packages/app/AGENTS.md", ".cursor/rules/a.mdc", ".omega/rules/b.md"])
      write(name);
    for (const folder of [".omega", ".claude", ".agents"])
      write(`${folder}/skills/one/SKILL.md`, "---\nname: one\ndescription: d\n---\nx\n");
    write(".omega/chat.config.json", "{}\n");
    write(".omega/agents/helper.json", "{}\n");
    write(".omega/slash-commands/deploy.json", "{}\n");
    watched.paths.clear();
    watched.state.on = true;
    try {
      await buildDirectoryTrustInventory({ workspaceRoot: root, env });
      loadInstructionFiles({ workspaceRoot: root, cwd: "packages/app", trusted: true }).rulesFor([
        "packages/app/a.ts",
      ]);
      loadChatConfig(root, env);
      loadWorkspaceLifecycleHooks({ workspaceRoot: root, env, trusted: true });
      chatProjectNetworkSandbox(root);
      await discoverSkillFiles({ workspaceRoot: root, env, projectAllowed: true });
    } finally {
      watched.state.on = false;
    }
    const looked = [...watched.paths]
      .map((file) => path.relative(root, file).split(path.sep).join("/"))
      .filter((file) => file !== "" && !file.startsWith("..") && !path.isAbsolute(file));
    expect(looked).toContain(".omega/hooks.json");
    expect(looked).toContain("omega.agent.json");
    const reads = readWithoutAsking(root, here, "")!;
    // Folders on the way to a file of an agent's own are no files that it reads.
    const others = looked.filter(
      (file) => reads(file) === undefined && !/^packages(?:\/app)?$/.test(file),
    );
    expect(others).toEqual([]);
  });

  it("covers what the loaders name", () => {
    const reads = readWithoutAsking(root, here, "")!;
    const folders = SKILL_FILE_ROOTS.filter(({ scope }) => scope === "project").map(({ folder }) =>
      folder.replace("<project>/", ""),
    );
    expect(folders).toHaveLength(3);
    for (const file of [
      ...INSTRUCTION_FILE_NAMES,
      ...folders.map((folder) => `${folder}/one/SKILL.md`),
      SKILLS_LOCK_FILENAME,
      CHAT_PROJECT_SPEC_FILE,
      ".mcp.json",
      ".claude/settings.json",
      ".OMEGA/models.json",
      "docs/Agents.md",
      ".github",
    ])
      expect(reads(file), file).toBeDefined();
    for (const file of [
      "README.md",
      "src/agents.ts",
      "package.json",
      ".github/workflows/ci.yml",
      ".gitignore",
      ".omegarc",
    ])
      expect(reads(file), file).toBeUndefined();
  });

  it("tells what can start programs or allow more from what only says how to work", () => {
    write("AGENTS.md", "@docs/r.md\n");
    mkdirSync(path.join(root, "bin"));
    const reads = readWithoutAsking(root, here, path.join(root, "bin"))!;
    for (const file of [
      ".omega/models.json",
      ".mcp.json",
      "omega.agent.json",
      "skills-lock.json",
      "bin/git",
    ])
      expect(reads(file), file).toBe("starts");
    for (const file of [
      "AGENTS.md",
      "docs/r.md",
      "app/CLAUDE.md",
      ".cursor/rules/a.mdc",
      ".claude/skills/a/SKILL.md",
    ])
      expect(reads(file), file).toBe("tells");
    // A link there would lead both somewhere else.
    expect(reads(".github")).toBe("tells");
  });

  it("goes along with what such a file takes in, through several steps", () => {
    write("AGENTS.md", "Be short.\n@docs/r.md\n@docs/later.md\nmail a@b.c\n @not/this.md\n");
    write("docs/r.md", "@deeper/s.md\r\n@../notes.md\n@../../outside.md\n@../..x/y.md\n");
    write("docs/deeper/s.md", "@s.md\n@t.md\n");
    write(".cursor/rules/a.mdc", "@../style.md\n");
    const reads = readWithoutAsking(root, here, "")!;
    for (const file of [
      "docs/r.md",
      "docs/later.md",
      "docs/deeper/s.md",
      "docs/deeper/t.md",
      "..x/y.md",
      "notes.md",
    ])
      expect(reads(file), file).toBeDefined();
    for (const file of ["docs/other.md", "not/this.md", "outside.md", "b.c"])
      expect(reads(file), file).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "counts the files on the way to the folder it was started in",
    () => {
      write("notes.txt", "@more.txt\n");
      write("packages/a/src/x.ts");
      write("packages/AGENTS.md", "@rules/a.md\n");
      symlinkSync("../../notes.txt", path.join(root, "packages", "a", "AGENTS.md"));
      const from = (folder: string) => readWithoutAsking(root, here, "", path.join(root, folder))!;
      for (const file of ["notes.txt", "packages/a/more.txt", "packages/rules/a.md"]) {
        expect(from("packages/a/src")(file), file).toBeDefined();
        expect(from(".")(file), file).toBeUndefined();
      }
    },
  );

  it.skipIf(process.platform === "win32")("goes along with links, and with programs", () => {
    write("config/models.json");
    write("notes/orders.md");
    write("tools/skill/SKILL.md");
    mkdirSync(path.join(root, ".omega", "skills"), { recursive: true });
    symlinkSync("../config/models.json", path.join(root, ".omega", "models.json"));
    symlinkSync("../../tools/skill", path.join(root, ".omega", "skills", "own"));
    symlinkSync("notes/orders.md", path.join(root, "AGENTS.md"));
    symlinkSync(top, path.join(root, ".claude"));
    mkdirSync(path.join(root, "bin"));
    const reads = readWithoutAsking(root, here, `/usr/bin:${path.join(root, "bin")}`)!;
    for (const file of ["config/models.json", "notes/orders.md", "tools/skill/run.sh", "bin/git"])
      expect(reads(file), file).toBeDefined();
    for (const file of ["config/other.json", "notes/other.md", "src/a.ts"])
      expect(reads(file), file).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("looks at nothing on another computer", () => {
    const away = path.join(top, "other-computer");
    mkdirSync(away);
    writeFileSync(path.join(away, "x.md"), "x\n");
    mkdirSync(path.join(root, ".cursor"));
    for (const name of ["AGENTS.md", ".omega", ".cursor/rules"]) {
      symlinkSync(name === "AGENTS.md" ? path.join(away, "x.md") : away, path.join(root, name));
      // As on Windows, where a link is told by its text.
      const isHere = (place: string): boolean =>
        here(place) && !`${place}${path.sep}`.startsWith(`${path.join(root, name)}${path.sep}`);
      watched.paths.clear();
      watched.state.on = true;
      const reads = readWithoutAsking(root, isHere, away);
      watched.state.on = false;
      expect(reads, name).toBeUndefined();
      rmSync(path.join(root, name));
      expect([...watched.paths].filter((place) => place.includes("other-computer"))).toEqual([]);
    }
    // The same for a file that AGENTS.md takes in.
    write("AGENTS.md", "@docs/far.md\n");
    mkdirSync(path.join(root, "docs"));
    symlinkSync(path.join(away, "x.md"), path.join(root, "docs", "far.md"));
    const asked: string[] = [];
    const isHere = (place: string): boolean => {
      asked.push(place);
      return here(place) && place !== path.join(root, "docs", "far.md");
    };
    expect(readWithoutAsking(root, isHere, "")).toBeUndefined();
    expect(asked).toContain(path.join(root, "docs", "far.md"));
  });

  it("cannot be told where the project has commands of its own, or where its folder holds programs", () => {
    expect(readWithoutAsking(root, here, ["", root].join(path.delimiter))).toBeUndefined();
    for (const name of [".omega/hooks.json", WORKTREE_SETUP_CONFIG_PATH]) {
      write(name, "{}\n");
      expect(readWithoutAsking(root, here, ""), name).toBeUndefined();
      rmSync(path.join(root, name));
    }
    expect(readWithoutAsking(root, here, "")).toBeDefined();
  });
});
