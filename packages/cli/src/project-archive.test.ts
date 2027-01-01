import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  exportProjectArchive,
  exportWholeProject,
  importProjectArchive,
  projectArchiveCommand,
  projectArchiveHelp,
} from "./project-archive.js";

const session = (workspace: string) => ({
  id: "record-1",
  agent: {
    id: "chat",
    name: "Chat",
    instructions: "Use the local workspace",
    model: "echo",
    skills: ["private-skill"],
  },
  input: {
    input: "",
    sessionId: "session-1",
    userId: "alice",
    workspaceId: path.basename(workspace),
  },
  status: "running",
  sessionId: "session-1",
  traceId: "trace-1",
  createdAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-20T00:00:00.000Z",
  checkpoints: [],
  metadata: {
    chatSessionId: "session-1",
    chatSessionProtocol: "omega-chat-session-transcript/v0",
    projectId: path.basename(workspace),
    userId: "alice",
    transcript: [{ role: "user", content: "Keep this local conversation" }],
    backgroundTasks: [
      {
        id: "task-1",
        target: "coder",
        task: "work",
        status: "running",
        startedAt: "2026-12-20T00:00:00.000Z",
        carriedTurns: 0,
        worktree: {
          path: path.join(workspace, ".omega", "worktrees", "task-1"),
          branch: "task-1",
          baseRef: "main",
          createdAt: "2026-12-20T00:00:00.000Z",
        },
      },
    ],
    backgroundArtifacts: [
      {
        id: "artifact-1",
        taskId: "task-1",
        agent: "coder",
        scope: "all",
        task: "work",
        result: "done",
        createdAt: "2026-12-20T00:00:00.000Z",
        carriedTurns: 0,
        worktree: {
          path: path.join(workspace, ".omega", "worktrees", "task-1"),
          branch: "task-1",
          baseRef: "main",
          createdAt: "2026-12-20T00:00:00.000Z",
        },
      },
    ],
  },
});

describe("project archive", () => {
  it("round-trips allowlisted local state, remaps paths, recovers tasks, and omits secrets/worktrees", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-project-archive-"));
    const source = path.join(root, "source");
    const target = path.join(root, "relocated");
    await Promise.all([
      writeFile(path.join(root, ".keep"), "fixture"),
      writeFile(path.join(root, "unused"), "fixture"),
    ]);
    await mkdir(path.join(source, ".omega"), { recursive: true });
    await mkdir(target, { recursive: true });
    await writeFile(
      path.join(source, ".omega", "chat-sessions.json"),
      `${JSON.stringify([session(source)], null, 2)}\n`,
    );
    await writeFile(
      path.join(source, ".omega", "chat.config.json"),
      JSON.stringify({
        backend: "echo",
        model: "echo",
        tokenBudget: 1000,
        apiKey: "sk-this-must-not-travel",
        mcpServers: [{ name: "connector", command: "secret-tool" }],
        memoryStore: ".omega/memory.json",
        setup: { sandboxRoots: [path.join(source, "src")] },
      }),
    );

    const archive = path.join(root, "project.omega.json");
    await exportProjectArchive(archive, source);
    const archiveText = await readFile(archive, "utf8");
    expect(archiveText).not.toContain("sk-this-must-not-travel");
    expect(archiveText).not.toContain("mcpServers");
    expect(archiveText).not.toContain("worktree");
    expect(archiveText).toContain("$OMEGA_WORKSPACE/src");

    const imported = await importProjectArchive(archive, target);
    expect(imported.sessions).toBe(1);
    expect(imported.staleTasks).toBe(1);
    const restored = JSON.parse(
      await readFile(path.join(target, ".omega", "chat-sessions.json"), "utf8"),
    ) as {
      input: Record<string, unknown>;
      metadata: Record<string, unknown>;
      status: string;
    }[];
    expect(restored[0]!.input.userId).toBe("alice");
    expect(restored[0]!.metadata.projectId).toBe(path.basename(target));
    expect(restored[0]!.metadata.userId).toBe("alice");
    expect(restored[0]!.status).toBe("failed");
    expect(restored[0]!.metadata.backgroundTasks).toMatchObject([{ status: "stale" }]);
    expect(JSON.stringify(restored)).not.toContain("worktree");
    const config = JSON.parse(
      await readFile(path.join(target, ".omega", "chat.config.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(config).toEqual({
      backend: "echo",
      model: "echo",
      tokenBudget: 1000,
      setup: { sandboxRoots: [path.join(target, "src")] },
    });
    await rm(root, { recursive: true, force: true });
  });

  it("refuses an existing managed target without changing it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-project-archive-target-"));
    const source = path.join(root, "source");
    const target = path.join(root, "target");
    await mkdir(path.join(source, ".omega"), { recursive: true });
    await mkdir(path.join(target, ".omega"), { recursive: true });
    await writeFile(path.join(source, ".omega", "chat-sessions.json"), "[]\n");
    const archive = path.join(root, "project.omega.json");
    await exportProjectArchive(archive, source);
    const existing = "do not overwrite";
    await writeFile(path.join(target, ".omega", "chat.config.json"), existing);
    await expect(importProjectArchive(archive, target)).rejects.toThrow(
      "refusing to overwrite existing .omega/chat.config.json",
    );
    expect(await readFile(path.join(target, ".omega", "chat.config.json"), "utf8")).toBe(existing);
    await rm(root, { recursive: true, force: true });
  });

  it("documents the project snapshot commands and owns command help", async () => {
    expect(projectArchiveHelp()).toContain("omega project import <archive>");
    const lines: string[] = [];
    expect(await projectArchiveCommand(["--help"], { print: (line) => lines.push(line) })).toBe(0);
    expect(lines[0]).toBe(projectArchiveHelp());
  });

  it("uses the captured regex helper for secret-value sanitization", async () => {
    const source = await readFile(new URL("./project-archive.ts", import.meta.url), "utf8");
    expect(source).toContain("regExpTest(SECRET_VALUE, remapped)");
    expect(source).not.toContain("SECRET_VALUE.test(");
  });
});

describe("an archive with everything of a project", () => {
  const SECRET = "sk-this-must-not-travel-0123456789";
  async function project() {
    const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "omega-whole-project-")));
    const source = path.join(base, "source"), target = path.join(base, "elsewhere"), archive = path.join(base, "project.json");
    const checkout = path.join(os.tmpdir(), "omega-chat-worktrees", path.basename(base), "task-1");
    onTestFinished(async () => {
      await rm(base, { recursive: true, force: true });
      await rm(path.dirname(checkout), { recursive: true, force: true });
    });
    await mkdir(path.join(source, ".omega", "skills", "review"), { recursive: true });
    await mkdir(target);
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
    git(source, "init", "-q");
    await writeFile(path.join(source, "app.txt"), "one\n");
    git(source, "add", "app.txt");
    git(source, "commit", "-qm", "one");
    await mkdir(path.dirname(checkout), { recursive: true });
    git(source, "worktree", "add", "-q", "-b", "task-1", checkout);
    await writeFile(path.join(checkout, "app.txt"), "two\n");
    await writeFile(path.join(checkout, "new.txt"), "from the task\n");
    const saved = session(source) as { metadata: { backgroundTasks: { worktree: { path: string } }[]; backgroundArtifacts: { worktree: { path: string } }[] } };
    saved.metadata.backgroundTasks[0]!.worktree.path = checkout;
    saved.metadata.backgroundArtifacts[0]!.worktree.path = checkout;
    const omega = (file: string, text: string) => writeFile(path.join(source, ".omega", file), text);
    await omega("chat-sessions.json", JSON.stringify([saved]));
    await omega("chat.config.json", JSON.stringify({ model: "echo", apiKey: SECRET }));
    await omega("hooks.json", JSON.stringify({ hooks: { Stop: [{ command: "npm test" }] } }));
    await omega("skills/review/SKILL.md", "---\nname: review\n---\nNever print a password: ask.\n");
    await omega("skills/review/run.sh", "#!/bin/sh\n");
    await chmod(path.join(source, ".omega", "skills", "review", "run.sh"), 0o755);
    await omega("skills/review/notes.md", `the key is ${SECRET}\n`);
    await omega("tool-permissions.json", "{}");
    await omega("local-diagnostics.json", "{}");
    return { source, target, archive, checkout, git };
  }

  it("restores chats, tasks with their changes, settings and skills in another folder, and lists what to link again", async () => {
    const { source, target, archive, checkout, git } = await project();
    const exported = await exportWholeProject(archive, source, { extraReadDirs: ["/srv/shared docs"], extraWritableDirs: [path.join(source, "packages")], env: {} });
    expect(exported).toMatchObject({ sessions: 1, files: 3, worktrees: 1, folders: 2 });
    const text = await readFile(archive, "utf8");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(checkout);
    expect((await stat(archive)).mode & 0o777).toBe(0o600);
    const left = exported.leftOut.map(({ what }) => what);
    expect(left).toEqual(expect.arrayContaining([".omega/skills/review/notes.md", ".omega/tool-permissions.json", ".omega/local-diagnostics.json"]));

    const { staleTasks, whole } = await importProjectArchive(archive, target);
    expect(staleTasks).toBe(1);
    expect(whole).toMatchObject({ files: 3, worktrees: 1, relink: [{ path: "/srv/shared docs", access: "read", isHere: false }, { path: path.join(target, "packages"), access: "write", isHere: false }] });
    expect(await readFile(path.join(target, ".omega", "skills", "review", "SKILL.md"), "utf8")).toContain("password: ask");
    expect((await stat(path.join(target, ".omega", "skills", "review", "run.sh"))).mode & 0o100).toBe(0o100);
    const [restored] = JSON.parse(await readFile(path.join(target, ".omega", "chat-sessions.json"), "utf8")) as { metadata: { backgroundTasks: Record<string, any>[]; backgroundArtifacts: Record<string, any>[] } }[];
    const task = restored!.metadata.backgroundTasks[0]!;
    expect(task).toMatchObject({ id: "task-1", status: "stale", recoveryPatch: { files: 2 } });
    expect(task).not.toHaveProperty("worktree");
    expect(restored!.metadata.backgroundArtifacts[0]!.recoveryPatch).toEqual(task.recoveryPatch);
    // The patch gives the task's work in a fresh copy of the repository.
    const copy = path.join(target, "copy");
    git(target, "clone", "-q", source, copy);
    git(copy, "apply", task.recoveryPatch.path);
    expect([await readFile(path.join(copy, "app.txt"), "utf8"), await readFile(path.join(copy, "new.txt"), "utf8")]).toEqual(["two\n", "from the task\n"]);
  });

  it("gives back every file and patch byte for byte, and leaves the project as it was", async () => {
    const { source, target, archive } = await project();
    const hard = "tokens: 12\npassword: ask the user\n\ttab \u00e9 \u{1F600} \u2028 end\r\nAuthorization: Basic <your key>\n";
    await writeFile(path.join(source, ".omega", "AGENTS.md"), hard);
    const before = (await readdir(path.join(source, ".omega"), { recursive: true })).sort();
    const exported = await exportWholeProject(archive, source, { env: {} });
    expect((await readdir(path.join(source, ".omega"), { recursive: true })).filter((file) => file !== "background-recovery").sort()).toEqual(before);
    await importProjectArchive(archive, target);
    const isLeftOut = exported.leftOut.some(({ what }) => what === ".omega/AGENTS.md");
    const came = await readFile(path.join(target, ".omega", "AGENTS.md"), "utf8").catch(() => undefined);
    expect(came).toBe(isLeftOut ? undefined : hard);
    for (const file of ["hooks.json", "skills/review/SKILL.md", "skills/review/run.sh"])
      expect(await readFile(path.join(target, ".omega", file)), file).toEqual(await readFile(path.join(source, ".omega", file)));
  });

  it("reads no file that a saved patch only leads to", async () => {
    const { source, archive, checkout } = await project();
    await rm(checkout, { recursive: true });
    const recovery = path.join(source, ".omega", "background-recovery");
    await mkdir(recovery);
    const outside = path.join(path.dirname(source), "private.txt");
    await writeFile(outside, "only for me\n");
    await symlink(outside, path.join(recovery, "task-1.patch"));
    const file = path.join(source, ".omega", "chat-sessions.json");
    const saved = JSON.parse(await readFile(file, "utf8")) as { metadata: { backgroundTasks: Record<string, unknown>[] } }[];
    saved[0]!.metadata.backgroundTasks[0]!.recoveryPatch = { path: path.join(recovery, "task-1.patch"), files: 1, bytes: 12, createdAt: "2026-12-20T00:00:00.000Z" };
    await writeFile(file, JSON.stringify(saved));
    const exported = await exportWholeProject(archive, source, { env: {} });
    expect(exported.worktrees).toBe(0);
    expect(await readFile(archive, "utf8")).not.toContain("only for me");
  });

  it("keeps out, by name, a task's changes that hold a key", async () => {
    const { source, archive, checkout } = await project();
    await writeFile(path.join(checkout, "new.txt"), `${SECRET}\n`);
    const exported = await exportWholeProject(archive, source, { env: {} });
    expect(exported.worktrees).toBe(0);
    expect(exported.leftOut).toContainEqual({ what: "the changes of the background task task-1", why: "they hold a key or a password" });
    expect(await readFile(archive, "utf8")).not.toContain(SECRET);
  });

  it("takes from an archive no file that an export does not make, and overwrites none", async () => {
    const { source, target, archive } = await project();
    await exportWholeProject(archive, source, { env: {} });
    const good = JSON.parse(await readFile(archive, "utf8")) as Record<string, any>;
    const tryFile = async (file: string): Promise<unknown> => {
      const bad = path.join(path.dirname(archive), "bad.json");
      await writeFile(bad, JSON.stringify({ ...good, files: [{ path: file, text: "x" }] }));
      return importProjectArchive(bad, target).then(() => "taken", (error: Error) => error.message);
    };
    for (const file of ["../evil", "skills/../../evil", "/etc/evil", "skills\\..\\evil", "tool-permissions.json", "chat.config.json", "approvals/x", "skills/", "hooks.json/x", "skills/a\u0000b"])
      expect(await tryFile(file), file).toContain("archive contains invalid files");
    await mkdir(path.join(target, ".omega", "skills", "review"), { recursive: true });
    await writeFile(path.join(target, ".omega", "skills", "review", "SKILL.md"), "mine");
    await expect(importProjectArchive(archive, target)).rejects.toThrow("refusing to overwrite existing .omega/skills/review/SKILL.md");
    expect(await readdir(path.join(target, ".omega"))).toEqual(["skills"]);
    expect(await readFile(path.join(target, ".omega", "skills", "review", "SKILL.md"), "utf8")).toBe("mine");
  });

  it("writes through no link that lies in the new folder", async () => {
    const { source, target, archive } = await project();
    await exportWholeProject(archive, source, { env: {} });
    const outside = path.join(path.dirname(target), "outside");
    await mkdir(outside);
    await mkdir(path.join(target, ".omega"));
    await symlink(outside, path.join(target, ".omega", "skills"));
    await expect(importProjectArchive(archive, target)).rejects.toThrow();
    expect(await readdir(outside)).toEqual([]);
  });

  it("is made with --full, which says in words what is in it; without it the archive is the one it was", async () => {
    const { source, target, archive } = await project();
    const lines: string[] = [];
    const print = (line: string): void => void lines.push(line);
    expect(await projectArchiveCommand(["export", archive, "--full"], { cwd: source, print })).toBe(0);
    expect(lines.join("\n")).toContain("1 chat, 3 files of .omega, the changes of 1 background task, 0 extra folders.");
    expect(lines.join("\n")).toContain(".omega/skills/review/notes.md: it holds a key or a password");
    expect(await projectArchiveCommand(["import", archive], { cwd: target, print })).toBe(0);
    expect(lines.at(-1)).toContain("/resume-task <id>");
    const plain = `${archive}.plain`;
    expect(await projectArchiveCommand(["export", plain], { cwd: source, print })).toBe(0);
    expect(Object.keys(JSON.parse(await readFile(plain, "utf8")) as object).sort()).toEqual(["config", "createdAt", "protocol", "sessions", "sourceProject"]);
    expect(JSON.parse(await readFile(plain, "utf8"))).toMatchObject({ protocol: "omega-project-snapshot/v1" });
  });
});
