import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createChatShadowUndoBridge,
  loadChatDreamingPlaybookBriefing,
  recordChatDreamingEpisode,
  wrapProviderWithResilientFailover,
} from "./shadow-undo-wiring.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempGitRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-shadow-undo-wiring-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "app.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

describe("shadow-undo-wiring, resilient failover, and dreaming repo playbook", () => {
  it("checkpoints and restores working tree without touching HEAD or git stash", async () => {
    const dir = makeTempGitRepo();
    const headBefore = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
    const bridge = createChatShadowUndoBridge(dir);

    const cp = await bridge.checkpointBeforeMutation("turn-1");
    expect(cp).toBeDefined();

    writeFileSync(path.join(dir, "app.ts"), "export const v = 999;\n", "utf8");
    const listOut = await bridge.handleUndoCommand("list");
    expect(listOut.ok).toBe(true);
    expect(listOut.text).toContain("turn-1");

    const undoOut = await bridge.handleUndoCommand("last");
    expect(undoOut.ok).toBe(true);
    expect(readFileSync(path.join(dir, "app.ts"), "utf8")).toBe("export const v = 1;\n");
    const headAfter = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
    expect(headAfter).toBe(headBefore);
    const stash = execFileSync("git", ["stash", "list"], { cwd: dir, encoding: "utf8" }).trim();
    expect(stash).toBe("");
  });

  it("wraps providers with resilient failover when fallbacks are provided", async () => {
    const primary = {
      id: "primary",
      supports: ["text"],
      async generate() {
        const err = new Error("429 Too Many Requests");
        throw err;
      },
    };
    const backup = {
      id: "backup",
      supports: ["text"],
      async generate() {
        return {
          content: "recovered from backup",
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      },
    };
    const wrapped = await wrapProviderWithResilientFailover(primary as never, [backup as never]);
    const res = await wrapped.generate({ messages: [{ role: "user", content: "hi" }] } as never);
    expect(res.content).toBe("recovered from backup");
  });

  it("records and reloads Dreaming Repo Playbook briefing fail-soft", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-dream-playbook-"));
    tempDirs.push(dir);
    const ok1 = await recordChatDreamingEpisode(dir, {
      episodeId: "ep-1",
      timestamp: 1_766_620_800_000,
      repoRoot: dir,
      commands: [{ command: "pnpm test", exitCode: 0, category: "test" }],
      touchedFiles: ["src/auth.ts"],
      succeeded: true,
    });
    const ok2 = await recordChatDreamingEpisode(dir, {
      episodeId: "ep-2",
      timestamp: 1_766_620_860_000,
      repoRoot: dir,
      commands: [{ command: "pnpm test", exitCode: 0, category: "test" }],
      touchedFiles: ["src/auth.ts"],
      succeeded: true,
    });
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    const briefing = await loadChatDreamingPlaybookBriefing(dir, 1200);
    expect(briefing).toBeDefined();
    expect(briefing).toContain("pnpm test");
  });
});
