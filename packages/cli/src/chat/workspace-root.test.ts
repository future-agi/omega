import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { chatLaunchWorkspaceRoot, openChatWorkspace } from "./workspace-root.js";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const cannotUse = (workspace: string, cause: string) =>
  `omega chat: the workspace ${workspace} cannot be used: ${cause}. Files, commands and the saved session do not work in this chat. Name a folder you can open with --workspace <dir>.\n`;

describe("the workspace of a chat", () => {
  it("says nothing about a folder that is there, and resolves it", () => {
    const workspace = tempDir("omega-workspace-root-");

    expect(chatLaunchWorkspaceRoot(["--workspace", workspace])).toBe(path.resolve(workspace));
    expect(chatLaunchWorkspaceRoot([`--workspace=${workspace}`])).toBe(process.cwd()); // passed over, as at the launch
    expect(openChatWorkspace(["--workspace", workspace])).toBeUndefined();
    expect(openChatWorkspace([])).toBeUndefined();
  });

  it("creates a missing folder with its parents, and says so once", () => {
    const workspace = path.join(tempDir("omega-workspace-parent-"), "a", "b", "c");

    expect(openChatWorkspace(["--workspace", workspace])).toBe(
      `omega chat: the workspace folder did not exist and was created: ${workspace}\n`,
    );
    expect(statSync(workspace).isDirectory()).toBe(true);
    expect(openChatWorkspace(["--workspace", workspace])).toBeUndefined();
  });

  it("leaves a folder that is there alone, as at the root of a Windows drive", () => {
    // `mkdir` fails for such a root though it exists, so any call for a folder that is there would show up here.
    const root = path.parse(process.cwd()).root;
    const mkdir = vi.spyOn(fs, "mkdirSync").mockImplementation(() => {
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    });
    syncBuiltinESMExports();
    try {
      expect(openChatWorkspace(["--workspace", root])).toBeUndefined();
      const missing = path.join(root, "no-such-folder");
      expect(openChatWorkspace(["--workspace", missing])).toBe(
        cannotUse(missing, "it cannot be created (permission denied)"),
      );
      // A drive that does not exist, and a device that is not ready.
      for (const [code, cause] of [
        ["ENOENT", "the system can create no folder there"],
        ["UNKNOWN", "the system gave no reason"],
      ] as const) {
        mkdir.mockImplementation(() => {
          throw Object.assign(new Error(code), { code });
        });
        expect(openChatWorkspace(["--workspace", missing])).toBe(
          cannotUse(missing, `it cannot be created (${cause})`),
        );
      }
    } finally {
      mkdir.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("creates it in the folder a link leads to", () => {
    const parent = tempDir("omega-workspace-link-");
    mkdirSync(path.join(parent, "real"));
    symlinkSync(path.join(parent, "real"), path.join(parent, "link"));

    expect(openChatWorkspace(["--workspace", path.join(parent, "link", "new")])).toContain(
      "was created",
    );
    expect(existsSync(path.join(parent, "real", "new"))).toBe(true);
  });

  it("names a file, and what stands in the way of creating a folder, and creates nothing", () => {
    const parent = tempDir("omega-workspace-blocked-");
    const file = path.join(parent, "notes.txt");
    const link = path.join(parent, "link");
    writeFileSync(file, "fixture", "utf8");
    symlinkSync(path.join(parent, "gone"), link);
    for (const [workspace, cause] of [
      [file, "it is not a folder"],
      [path.join(file, "new"), `it cannot be created, ${file} is not a folder`],
      [link, `it cannot be created, ${link} is a link to a folder that does not exist`],
      [
        path.join(link, "new"),
        `it cannot be created, ${link} is a link to a folder that does not exist`,
      ],
    ] as const) {
      expect(openChatWorkspace(["--workspace", workspace])).toBe(cannotUse(workspace, cause));
    }
    expect(existsSync(path.join(parent, "gone"))).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "names a folder it has no right to open, or to create a folder in",
    () => {
      const workspace = path.join(tempDir("omega-workspace-rights-"), "closed");
      const inside = path.join(workspace, "new");
      mkdirSync(workspace);
      chmodSync(workspace, 0o000);
      expect(openChatWorkspace(["--workspace", workspace])).toBe(
        cannotUse(workspace, "it cannot be opened (permission denied)"),
      );
      chmodSync(workspace, 0o555);
      expect(openChatWorkspace(["--workspace", workspace])).toBeUndefined();
      expect(openChatWorkspace(["--workspace", inside])).toBe(
        cannotUse(inside, "it cannot be created (permission denied)"),
      );
      chmodSync(workspace, 0o755);
    },
  );
});

describe("omega chat --workspace", () => {
  async function chat(workspace: string, args: readonly string[], ownMemory = false) {
    const home = tempDir("omega-workspace-home-");
    const text = { stdout: "", stderr: "" };
    const code = await chatCommand(
      ["--backend", "echo", "--no-tui", "--no-onboarding", "--workspace", workspace, ...args],
      {
        stdout: { isTTY: false, write: (chunk: string) => ((text.stdout += chunk), true) },
        stderr: { write: (chunk: string) => ((text.stderr += chunk), true) },
        isTty: false,
        env: { HOME: home, OMEGA_HOME: path.join(home, ".omega"), PATH: process.env.PATH },
        ...(ownMemory
          ? {}
          : { memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore() }),
      } as never,
    );
    return { code, ...text };
  }

  it("creates the folder, works in it, and says so on stderr only", async () => {
    const workspace = path.join(tempDir("omega-workspace-chat-"), "new");
    const made = await chat(workspace, ["-p", "hello"]);
    const again = await chat(workspace, ["-p", "hello"]);
    const line = `omega chat: the workspace folder did not exist and was created: ${workspace}\n`;
    expect([made.code, again.code]).toEqual([0, 0]);
    expect(made.stderr).toContain(line);
    expect(made.stdout).not.toContain("did not exist");
    expect(again.stderr).not.toContain("did not exist");
    expect(statSync(workspace).isDirectory()).toBe(true);
  });

  it("still answers when the workspace is a file, and names it on stderr only", async () => {
    const workspace = path.join(tempDir("omega-workspace-chat-"), "notes.txt");
    writeFileSync(workspace, "fixture", "utf8");
    const { code, stdout, stderr } = await chat(workspace, ["-p", "hello"]);
    expect(code).toBe(0);
    expect(stdout).toContain("Echo: hello");
    expect(stdout).not.toContain("cannot be used");
    expect(stderr).toContain(cannotUse(workspace, "it is not a folder"));
  });

  it("answers with its own memory store too, in a workspace that is a file or closed and that nobody trusted", async () => {
    const parent = tempDir("omega-workspace-chat-");
    const file = path.join(parent, "notes.txt");
    const closed = path.join(parent, "closed");
    writeFileSync(file, "fixture", "utf8");
    mkdirSync(closed);
    chmodSync(closed, 0o000);
    vi.stubEnv("OMEGA_HOME", tempDir("omega-workspace-omega-home-"));
    const written = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const rights = process.platform !== "win32" && process.getuid?.() !== 0;
      const places = [file, path.join(file, "new")];
      if (rights) places.push(closed, path.join(closed, "new"));
      if (process.platform !== "win32") {
        symlinkSync(file, path.join(parent, "to-file"));
        places.push(path.join(parent, "to-file"));
      }
      for (const workspace of places) {
        const { code, stdout, stderr } = await chat(workspace, ["-p", "hello"], true);
        expect(code, `${workspace}: ${stderr}`).toBe(0);
        expect(stdout).toContain("Echo: hello");
        expect(stderr).toContain(`the workspace ${workspace} cannot be used`);
        const said = written.mock.calls.map(([text]) => String(text)).join("");
        expect(said, workspace).not.toContain("The memory in"); // one line about the folder is enough
      }
    } finally {
      written.mockRestore();
      vi.unstubAllEnvs();
      chmodSync(closed, 0o755);
    }
  }, 60_000);

  // Windows reports a name that is too long as a folder that is not there.
  it.skipIf(process.platform === "win32")(
    "answers in a workspace whose name is too long or whose links lead in a circle, with one line about it",
    async () => {
      const parent = tempDir("omega-workspace-chat-");
      const link = path.join(parent, "link");
      symlinkSync(link, link);
      const long = path.join(parent, "a".repeat(300));
      vi.stubEnv("OMEGA_HOME", tempDir("omega-workspace-omega-home-"));
      // The line about a memory goes to the process, not to the output of the chat.
      const written = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const saidByProcess = () => written.mock.calls.map(([text]) => String(text)).join("");
      try {
        for (const [workspace, cause] of [
          [long, "the name is too long"],
          [path.join(long, "new"), "the name is too long"],
          [link, "its links lead in a circle"],
          [path.join(link, "new"), "its links lead in a circle"],
        ] as const) {
          const { code, stdout, stderr } = await chat(workspace, ["-p", "hello"], true);
          expect(code, `${workspace}: ${stderr}`).toBe(0);
          expect(stdout).toContain("Echo: hello");
          expect(stderr).toContain(cannotUse(workspace, `it cannot be opened (${cause})`));
          expect(saidByProcess()).not.toContain("The memory in");
        }
      } finally {
        written.mockRestore();
        vi.unstubAllEnvs();
      }
    },
    60_000,
  );

  // Nothing else names a folder that is not the workspace, also when the memory is in the `.omega` of another project.
  it.skipIf(process.platform === "win32")(
    "says once that a memory file somebody named is in a folder that cannot be opened",
    async () => {
      const parent = tempDir("omega-workspace-store-");
      const good = tempDir("omega-workspace-good-");
      const link = path.join(parent, "link");
      symlinkSync(link, link);
      const file = path.join(parent, "notes.txt");
      writeFileSync(file, "fixture", "utf8");
      vi.stubEnv("OMEGA_HOME", tempDir("omega-workspace-omega-home-"));
      const written = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        for (const [folder, cause] of [
          [link, "its links lead in a circle"],
          [path.join(link, ".omega"), "its links lead in a circle"],
          [path.join(parent, "a".repeat(300), ".omega"), "the name is too long"],
          [path.join(file, ".omega"), "a file is in the place of the folder"],
        ] as const) {
          written.mockClear();
          const store = path.join(folder, "chat-memory.json");
          const { code, stdout } = await chat(good, ["--memory-store", store, "-p", "hello"], true);
          expect(code, folder).toBe(0);
          expect(stdout).toContain("Echo: hello");
          const lines = written.mock.calls.map(([text]) => String(text));
          expect(lines.filter((line) => line.includes("The memory in"))).toEqual([
            `[omega] The memory in ${folder} cannot be opened: ${cause}. It is not used: nothing is read from it or saved in it.\n`,
          ]);
        }
      } finally {
        written.mockRestore();
        vi.unstubAllEnvs();
      }
    },
    60_000,
  );

  it("creates nothing for a launch with a wrong flag or an empty prompt", async () => {
    const workspace = path.join(tempDir("omega-workspace-chat-"), "new");
    expect((await chat(workspace, ["-p", ""])).code).not.toBe(0);
    expect((await chat(workspace, ["--no-such-flag", "-p", "hello"])).code).not.toBe(0);
    expect(existsSync(workspace)).toBe(false);
  });
});
