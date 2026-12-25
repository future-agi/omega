// `/restart` starts the same chat again with this process's own file; what it carries, and when it stays. The line that
// tells an open chat about an installed version is in update-watch.test.ts. No test starts a chat.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message } from "@omega/core";
import type { ChatSettingsNow } from "./cd-settings.js";
import { takeChatRelaunch, type ChatRelaunchRequest } from "./chat-relaunch.js";
import {
  createRestartSlashCommand,
  restartArgs,
  type RestartSlashCommandInput,
  type RunningBeside,
  stillRunningLine,
} from "./restart-surface.js";

const roots: string[] = [];
afterEach(() => {
  takeChatRelaunch();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const HISTORY = [{ role: "user", content: "hello" }] as unknown as readonly Message[];
const NOW: ChatSettingsNow = { mode: "default", launchMode: "default", browser: "auto" };

async function restart(overrides: Partial<RestartSlashCommandInput> = {}): Promise<{
  text: string;
  request: ChatRelaunchRequest | undefined;
  workspace: string;
  again: () => Promise<{ text: string; request: ChatRelaunchRequest | undefined }>;
}> {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-restart-")));
  roots.push(workspace);
  const entry = path.join(workspace, "omega-launch.cjs");
  writeFileSync(entry, "");
  let text = "";
  const io = { stdout: { write: (value: string) => ((text += value), true) } };
  const command = createRestartSlashCommand({
    io,
    json: false,
    isTty: true,
    workspaceRoot: workspace,
    launchArgs: ["--backend", "openai", "--continue"],
    getRoute: () => ({ backend: "openai", model: "gpt-large" }),
    getSettings: () => NOW,
    getSessionId: () => "s1",
    getHistory: () => HISTORY,
    persistCurrent: async () => ({ saved: true }),
    entry: () => entry,
    env: { OMEGA_HOME: path.join(workspace, "home") },
    ...overrides,
  });
  await command.run("/restart", undefined as never);
  const again = async (): Promise<{ text: string; request: ChatRelaunchRequest | undefined }> => {
    text = "";
    await command.run("/restart", undefined as never);
    return { text, request: takeChatRelaunch() };
  };
  return { text, request: takeChatRelaunch(), workspace, again };
}

describe("/restart", () => {
  it("starts the same session in the same folder, on the provider and model in use", async () => {
    const { text, request, workspace } = await restart({
      getRoute: () => ({ backend: "anthropic", model: "claude-large" }),
    });
    expect(text).toBe("  Restarting Omega on this chat…\n");
    expect(request?.cwd).toBe(process.cwd());
    expect(request?.args).toEqual([
      ...["--backend", "anthropic", "--model", "claude-large"],
      ...["--workspace", workspace, "--session", "s1"],
    ]);
    expect(request?.keptBackend).toBe(true); // not the word the person typed
    expect(request?.carried).toEqual({ mode: "default" });
    expect(request?.note).toBeUndefined();
  });

  it("keeps the other flags, and replaces what names the folder, the chat and the model", () => {
    const typed = [
      ...["--worktree", "side", "--session=old", "--model", "small", "--verbose"],
      ...["--trust-directory", "trusted", "--continue=work", "--token-budget", "9"],
    ];
    const at = { workspace: "/w", sessionId: "s1" };
    const kept = ["--verbose", "--trust-directory", "trusted", "--token-budget", "9"];
    const end = ["--workspace", "/w", "--session", "s1"];
    const route = { backend: "openai", model: "gpt-large" };
    const named = ["--backend", "openai", "--model", "gpt-large"];
    expect(restartArgs(typed, { ...at, route })).toEqual([...kept, ...named, ...end]);
    expect(restartArgs(typed, { ...at, route, autoModel: true })).toEqual([
      ...[...kept, "--model", "auto"],
      ...end,
    ]);
    expect(restartArgs(typed, at)).toEqual(["--model", "small", ...kept, ...end]);
  });

  it("takes no value for a flag, whatever it is called", () => {
    const at = { workspace: "/w", sessionId: "s1" };
    const end = ["--workspace", "/w", "--session", "s1"];
    const route = { backend: "openai", model: "m1" };
    const named = ["--backend", "openai", "--model", "m1"];
    const kept = ["--project", "openai", "--user", "m1", "--max-turns", "5"];
    expect(restartArgs(kept, { ...at, route })).toEqual([...kept, ...named, ...end]);
    expect(
      restartArgs(["--model", "auto", "--effort", "auto", "--max-turns", "5"], {
        ...at,
        autoModel: true,
      }),
    ).toEqual(["--effort", "auto", "--max-turns", "5", "--model", "auto", ...end]);
  });

  it("does not send the first message and its files again", () => {
    const at = { workspace: "/w", sessionId: "s1" };
    const end = ["--workspace", "/w", "--session", "s1"];
    const first = ["--image", "a.png", "--attach=notes.md", "--onboarding", "--max-turns", "5"];
    expect(restartArgs([...first, "look at this"], at)).toEqual(["--max-turns", "5", ...end]);
    expect(restartArgs([...first, "--", "--session is text"], at)).toEqual([
      ...["--max-turns", "5"],
      ...end,
    ]);
  });

  it("carries the mode, the effort and the counted money", async () => {
    const { request } = await restart({
      getSettings: () => ({ ...NOW, mode: "plan", effort: "high", spentUsd: 0.25 }),
    });
    expect(request?.carried).toEqual({ mode: "plan", spentUsd: 0.25 });
    expect(request?.args).toContain("--effort");
  });

  it("full access goes along only when the chat was started with it", async () => {
    const launchArgs = ["--dangerously-allow-all-tools"];
    const on = { ...NOW, mode: "full-access" } as const;
    const inside = await restart({ launchArgs, getSettings: () => on });
    expect(inside.request?.args).not.toContain(launchArgs[0]);
    expect(inside.request?.carried).toEqual({ mode: "default" });
    expect(inside.request?.note).toContain("it ended with the restart");
    const started = await restart({
      launchArgs,
      getSettings: () => ({ ...on, launchMode: "full-access" }),
    });
    expect(started.request?.args).toContain(launchArgs[0]);
    expect(started.request?.carried).toEqual({});
    const off = await restart({
      launchArgs,
      getSettings: () => ({ ...NOW, launchMode: "full-access" }),
    });
    expect(off.request?.args).not.toContain(launchArgs[0]); // taken away in the chat: it does not come back
  });

  it("says what still runs and ends nothing before /restart is typed again", async () => {
    let now: RunningBeside = { agents: ["bg-1"], commands: [] };
    let ended = 0;
    const running = (): RunningBeside => now;
    const endCommands = async (): Promise<void> => void (ended += 1);
    const one = await restart({ running, endCommands });
    expect(one.text).toBe(
      "  1 background agent is still working. Restart ends it. Type /restart again to go on.\n",
    );
    expect([one.request, ended]).toEqual([undefined, 0]);
    now = { agents: ["bg-1"], commands: ["job-1", "job-2"] }; // two commands began meanwhile: they were not in that line
    const more = await one.again();
    expect(more.text).toBe(
      "  1 background agent and 2 commands are still working. Restart ends them. Type /restart again to go on.\n",
    );
    expect([more.request, ended]).toEqual([undefined, 0]);
    now = { agents: [], commands: ["job-1", "job-2"] }; // the agent is done
    const go = await one.again();
    expect(go.text).toBe("  Restarting Omega on this chat…\n");
    expect(go.request).toBeDefined();
    expect(ended).toBe(1);

    expect(stillRunningLine({ agents: [], commands: ["job-1"] })).toContain(
      "1 command is still working.",
    );
    expect(stillRunningLine({ agents: [], commands: [] })).toBeUndefined();
    now = { agents: [], commands: [] };
    expect((await restart({ running, endCommands })).request).toBeDefined(); // nothing runs: at once
    now = { agents: ["bg-1"], commands: [] };
    expect((await restart({ running, json: true })).text).toContain("not-a-terminal");
  });

  it("says it again when another one works, also when the number is the same", async () => {
    let now: RunningBeside = { agents: ["bg-1"], commands: [] };
    const running = (): RunningBeside => now;
    const first = await restart({ running });
    now = { agents: ["bg-2"], commands: [] }; // bg-1 is done, and bg-2 was never named
    const other = await first.again();
    expect(other.text).toContain("1 background agent is still working.");
    expect(other.request).toBeUndefined();
    expect((await first.again()).request).toBeDefined();
  });

  it("changes nothing in a script, when the chat cannot be saved, or when its own file is gone", async () => {
    const script = await restart({ json: true });
    expect(JSON.parse(script.text)).toEqual({
      restart: { restarted: false, reason: "not-a-terminal" },
    });
    const pipe = await restart({ isTty: false });
    const unsaved = await restart({
      persistCurrent: async () => ({ saved: false, warning: "disk full" }),
    });
    expect(unsaved.text).toBe(
      "  Not restarted: this chat could not be saved (disk full). Nothing has changed.\n",
    );
    const gone = await restart({ entry: () => "/nowhere/omega-launch.cjs" });
    expect(gone.text).toContain("Close this chat and run omega again.");
    for (const { request } of [script, pipe, unsaved, gone]) expect(request).toBeUndefined();
    // Nothing was said yet, so nothing can be lost.
    const empty = await restart({
      getHistory: () => [],
      persistCurrent: async () => ({ saved: false }),
    });
    expect(empty.request).toBeDefined();
  });
});
