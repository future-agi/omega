/** A handed over task runs in the hosted sandbox with its files, and they are no part of its patch. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Sandbox, SandboxCommandResult, SandboxRunCommand } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Of, type PreparedAttachment } from "./browser-upload-attachments.js";
import { createHostedSessionHandoffFire } from "./session-handoff-hosted.js";
import {
  drainPendingSessionHandoffs,
  fileSessionHandoffStore,
  stageSessionHandoffAttachments,
} from "./session-handoff.js";

const SHA = "117de3b62ed28db979b242e92c4b3fd61e8a3e26";
const NOW = 1_750_000_000_000;
const roots: string[] = [];
const folder = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-hosted-files-"));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Files and `sh` are real, in a folder of its own; `git` and `omega` only say that they went well. */
class FolderSandbox implements Sandbox {
  readonly mode = "remote" as const;
  readonly at = folder();
  readonly commands: SandboxRunCommand[] = [];
  constructor(private readonly isAway: () => boolean) {}
  async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    this.commands.push(command);
    const ok = (stdout: string) => ({ stdout, stderr: "", exitCode: 0, timedOut: false });
    if (command.command === "omega") return ok('{"run":{"id":"run-42"}}\n');
    if (command.command === "git")
      return ok(
        command.args?.[0] === "rev-parse" ? `${SHA}\n` : command.args?.[0] === "diff" ? "a\n" : "",
      );
    const cwd = path.join(this.at, command.cwd ?? ".");
    const done = spawnSync(command.command, [...(command.args ?? [])], { cwd, encoding: "utf8" });
    return {
      stdout: done.stdout,
      stderr: done.stderr,
      exitCode: done.status ?? 1,
      timedOut: false,
    };
  }
  async writeFile(file: string, content: string): Promise<void> {
    if (this.isAway()) throw new TypeError("fetch failed");
    mkdirSync(path.dirname(path.join(this.at, file)), { recursive: true });
    writeFileSync(path.join(this.at, file), content);
  }
  async readFile(): Promise<string> {
    return "";
  }
  async listFiles(): Promise<string[]> {
    return [];
  }
}

const bytes = Uint8Array.from([137, 80, 0, 255, 10, 13]);
const shot: PreparedAttachment = {
  name: "my shot.png",
  mimeType: "image/png",
  bytes,
  sha256: sha256Of(bytes),
};

describe.runIf(process.platform === "linux")("a hosted task with files", () => {
  it("has them byte for byte before it runs, after a dropped connection too", async () => {
    const workspaceRoot = folder();
    const store = fileSessionHandoffStore(workspaceRoot, {
      env: { ...process.env, OMEGA_HOME: folder() },
    });
    store.append({
      sessionId: "s",
      projectId: "p",
      instruction: "look",
      target: "hosted",
      turns: 1,
      transcriptDigest: "d",
      repositoryUrl: "https://git.example.test/team/app.git",
      commitSha: SHA,
      attachments: stageSessionHandoffAttachments(workspaceRoot, [shot]),
    });
    let isAway = true;
    const made: FolderSandbox[] = [];
    const fire = createHostedSessionHandoffFire({
      workspaceRoot,
      sandboxFactory: async () => {
        const one = new FolderSandbox(() => isAway);
        made.push(one);
        return one;
      },
    });
    expect(await drainPendingSessionHandoffs({ store, now: NOW, fire })).toMatchObject({
      retrying: 1,
    });
    expect(made[0]!.commands.some((command) => command.command === "omega")).toBe(false);
    isAway = false;
    expect(await drainPendingSessionHandoffs({ store, now: NOW + 60_000, fire })).toMatchObject({
      completed: 1,
    });

    const place = ".omega-artifacts/handoff-attachments/1-my shot.png";
    expect(readFileSync(path.join(made[1]!.at, "handoff-repo", place))).toEqual(Buffer.from(bytes));
    const omega = made[1]!.commands.find((command) => command.command === "omega")!;
    expect(omega.args![omega.args!.indexOf("--input") + 1]).toBe(
      `look\n\n[Files that came with this task: 1. ${place} (image/png)]`,
    );
    const staged = made[1]!.commands.find((command) => command.args?.[0] === "add")!;
    expect(staged.args).toContain(":(exclude).omega-artifacts/handoff-attachments");
  });
});
