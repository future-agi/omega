/** The question before a folder that leads to another computer. Which links do so is tested on Windows (far-folder.win32.test.ts); here a link to `on-server` stands for one. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  recordDirectoryTrustDecision,
  resolveDirectoryTrust,
  shouldRunDirectoryTrustCeremony,
} from "./directory-trust.js";
import {
  FAR_FOLDER_QUESTION,
  farFolderWords,
  farNamesOf,
  mayOpenFolder,
  serverMayOpen,
} from "./far-folder.js";

vi.mock("./other-computer.js", async (original) => {
  const { readlinkSync } = await import("node:fs");
  return {
    ...(await original<typeof import("./other-computer.js")>()),
    placeElsewhere: (target: string) => {
      const name = /on-server\/(.*)$/u.exec(readlinkSync(target))?.[1];
      return name === undefined ? undefined : `\\\\server\\share\\${name}`;
    },
  };
});

let root = "";
let folder = "";
let env: NodeJS.ProcessEnv = {};
const link = (name: string, to = `/on-server/${path.basename(name)}`): void => {
  mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
  symlinkSync(to, path.join(folder, name));
};
beforeEach(() => {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-far-folder-")));
  folder = path.join(root, "shop");
  mkdirSync(folder);
  env = { OMEGA_HOME: path.join(root, "home") };
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

/** What a start says and answers; `answer` undefined: nobody is at a terminal. */
async function open(
  answer?: string,
  args: readonly string[] = [],
  run = { json: false, oneShot: false },
) {
  const out: string[] = [];
  const err: string[] = [];
  const questions: string[] = [];
  const isOpen = await mayOpenFolder(
    folder,
    args,
    {
      env,
      stdout: { write: (text: string) => out.push(text) > 0 },
      stderr: { write: (text: string) => err.push(text) > 0 },
      isTty: answer !== undefined,
      ...(answer === undefined
        ? {}
        : {
            readControlLine: async () => {
              questions.push(out.at(-1)!);
              return answer;
            },
          }),
    } as never,
    run,
  );
  return { isOpen, out: out.join(""), err: err.join(""), questions };
}

/** On a real Windows computer: far-folder.win32.test.ts. */
const elsewhere = describe.skipIf(process.platform === "win32");
elsewhere("a folder whose files are links to another computer", () => {
  it("counts the links that are followed at the start, and no other", () => {
    const followed = [
      "AGENTS.md",
      "claude.md",
      "package.json",
      ".claude",
      ".cursor/rules/web/a.md",
      ".github/copilot-instructions.md",
      ".omega/config.json",
      ".omega/skills/deploy/SKILL.md",
    ];
    for (const name of followed) link(name);
    for (const name of ["assets", ".git", ".env", "Makefile", "docs/AGENTS.md", "report.xlsx"])
      link(name);
    for (const name of [".github/workflows/a.yml", ".cursor/mcp.json"]) link(name);
    link("GEMINI.md", "assets.md");
    writeFileSync(path.join(folder, "AGENTS.local.md"), "x\n");
    const names = farNamesOf(folder);
    expect(names.map(({ name }) => name).sort()).toEqual(followed.sort());
    expect(names.find(({ name }) => name === "AGENTS.md")?.place).toBe(
      "\\\\server\\share\\AGENTS.md",
    );
  });

  it("opens without a question when there is none", async () => {
    link("assets");
    expect(await open()).toEqual({ isOpen: true, out: "", err: "", questions: [] });
  });

  it("asks one question in plain words, and a yes for this time leaves nothing to ask", async () => {
    link("AGENTS.md");
    const { isOpen, out, questions } = await open("o");
    expect(isOpen).toBe(true);
    expect(questions).toEqual([expect.stringContaining(FAR_FOLDER_QUESTION)]);
    expect(out).toContain(
      `AGENTS.md in this folder is a link to the computer "server", and Windows signs in there with your name as soon as Omega opens the folder.`,
    );
    expect(out).toContain("AGENTS.md -> \\\\server\\share\\AGENTS.md");
    expect(resolveDirectoryTrust({ workspaceRoot: folder, env }).posture).toBe("reduced");
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot: folder, env })).toBe(false);
  });

  it("trusts the folder for `trust`, and does not ask again", async () => {
    link("AGENTS.md");
    expect((await open("trust")).isOpen).toBe(true);
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot: folder, env })).toBe(false);
    expect(await open()).toEqual({ isOpen: true, out: "", err: "", questions: [] });
  });

  it.each(["", "n", "no", "t", "what?"])("does not open it for %j", async (answer) => {
    link("AGENTS.md");
    const { isOpen, out } = await open(answer);
    expect(isOpen).toBe(false);
    expect(out).toContain("Omega did not open this folder. Remove the link, or trust the folder");
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot: folder, env })).toBe(true);
  });

  it.each([
    ["no terminal", undefined, { json: false, oneShot: false }],
    ["--json", "trust", { json: true, oneShot: false }],
    ["one message as an argument", "trust", { json: false, oneShot: true }],
  ])("says so on stderr where nobody is asked: %s", async (_how, answer, run) => {
    link("AGENTS.md");
    const { isOpen, out, err, questions } = await open(answer, [], run);
    expect([isOpen, out, questions]).toEqual([false, "", []]);
    expect(err).toBe(
      `omega chat: AGENTS.md in this folder is a link to the computer "server", and Windows signs in there with your name as soon as Omega opens the folder. Omega has read nothing here yet. Remove the link, or trust the folder with: omega permissions trust-directory trusted\n`,
    );
  });

  it("opens for `--trust-directory trusted`, and in a folder that is trusted", async () => {
    link("AGENTS.md");
    expect((await open(undefined, ["--trust-directory", "reduced"])).isOpen).toBe(false);
    expect((await open(undefined, ["--trust-directory", "maybe"])).isOpen).toBe(false);
    recordDirectoryTrustDecision({
      workspaceRoot: folder,
      decision: "trusted",
      sessionId: "s",
      env,
    });
    expect(await open()).toEqual({ isOpen: true, out: "", err: "", questions: [] });
  });

  it("is asked by a command that opens chats for others too, at its terminal or not at all", async () => {
    link(".omega");
    const said: string[] = [];
    const io = {
      env,
      stdout: { write: () => true },
      stderr: { write: (text: string) => said.push(text) > 0 },
    };
    expect(await serverMayOpen("omega web", folder, { ...io, isTty: false } as never)).toBe(false);
    expect(said).toEqual([expect.stringMatching(/^omega web: \.omega in this folder is a link /)]);
    const yes = { ...io, isTty: true, readControlLine: async () => "o" };
    expect(await serverMayOpen("omega web", folder, yes as never)).toBe(true);
  });

  it("names several links and computers shortly", () => {
    const names = Array.from({ length: 9 }, (_, n) => ({
      name: `${n}.md`,
      place: `\\\\${n % 2 === 0 ? "server" : "other"}\\share\\${n}.md`,
    }));
    const { sentence, rows } = farFolderWords(names);
    expect(sentence).toContain(
      `9 files or folders here are links to the computers "server", "other", and Windows`,
    );
    expect(rows).toHaveLength(7);
    expect(rows.at(-1)).toBe("and 3 more");
  });
});
