import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  createOmegaTerminalWorkerProfile,
  omegaTerminalWorkerProfileToJson
} from "@omega/code-worker-adapter";
import {
  codeWorkerAgentFromArgs,
  type CodeWorkerChatTaskIo,
  codeWorkerTaskFromArgs,
  terminalWorkerProfileFromArgs
} from "./code-worker-chat-setup.js";

describe("code-worker chat setup", () => {
  it("resolves tasks from direct args, files, stdin, and positional fallback", async () => {
    expect(await codeWorkerTaskFromArgs(["--task", "direct task", "ignored positional"], {})).toBe("direct task");

    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-task-"));
    try {
      const taskPath = path.join(tmp, "task.txt");
      await writeFile(taskPath, "task from file", "utf8");
      expect(await codeWorkerTaskFromArgs(["--task-file", taskPath, "ignored positional"], {})).toBe("task from file");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }

    const stdin = new PassThrough();
    const stdinTask = codeWorkerTaskFromArgs(["--stdin"], {
      stdin: stdin as unknown as NonNullable<CodeWorkerChatTaskIo["stdin"]>
    });
    stdin.end("task from stdin");
    await expect(stdinTask).resolves.toBe("task from stdin");

    expect(await codeWorkerTaskFromArgs([
      "--model",
      "gpt-test",
      "--sandbox-root",
      "/tmp/omega-workspace",
      "--server-url",
      "http://127.0.0.1:8787",
      "positional task"
    ], {})).toBe("positional task");
  });

  it("never takes --forged-tool-store's value as the task (lead ruling 155, R-3)", async () => {
    expect(await codeWorkerTaskFromArgs(["--forged-tool-store", "forged-tools.json", "the task"], {})).toBe("the task");
    expect(await codeWorkerTaskFromArgs(["--forge-governed", "--forged-tool-store", "shared.json", "--no-forge-tools", "the task"], {})).toBe("the task");
  });

  it("parses terminal worker profiles from profile flags", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-profile-"));
    try {
      const profile = createOmegaTerminalWorkerProfile({
        profileId: "profile-1",
        runtimeId: "runtime-1",
        adapterId: "adapter-1",
        command: "omega-code-worker",
        args: ["chat"]
      });
      const profilePath = path.join(tmp, "profile.json");
      await writeFile(profilePath, `${JSON.stringify(omegaTerminalWorkerProfileToJson(profile), null, 2)}\n`, "utf8");

      await expect(terminalWorkerProfileFromArgs(["--profile", profilePath])).resolves.toMatchObject({
        profileId: "profile-1",
        runtimeContract: expect.objectContaining({
          runtimeId: "runtime-1"
        }),
        adapterManifest: expect.objectContaining({
          adapterId: "adapter-1"
        })
      });
      await expect(terminalWorkerProfileFromArgs([])).resolves.toBeUndefined();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("builds code-worker agent specs with defaults, profile metadata, and supervisor tools", () => {
    const profile = createOmegaTerminalWorkerProfile({
      profileId: "profile-1",
      command: "omega-code-worker",
      args: ["chat"]
    });
    const agent = codeWorkerAgentFromArgs([
      "--agent-id",
      "agent:custom-worker",
      "--name",
      "Custom Worker",
      "--instructions",
      "Follow the local proof ritual.",
      "--temperature",
      "0.2",
      "--server",
      "http://127.0.0.1:8787",
      "--write-memory",
      "--sandbox-root",
      "/tmp/omega-workspace",
      "--inherit-env"
    ], "provider-1", profile);

    expect(agent).toMatchObject({
      id: "agent:custom-worker",
      name: "Custom Worker",
      model: "provider-1",
      temperature: 0.2,
      tools: [
        "terminal.exec",
        "terminal.read_file",
        "terminal.write_file",
        "terminal.list_files",
        "code_worker.ask_supervisor"
      ],
      memory: {
        enabled: true,
        scopes: ["session"],
        writeUserMessages: true,
        writeAssistantMessages: true,
        tags: ["code-worker", "terminal"]
      },
      learning: {
        mode: "candidate",
        scopes: ["session"],
        minConfidence: 0.7
      },
      sandbox: {
        mode: "local",
        root: "/tmp/omega-workspace",
        inheritEnv: true
      },
      metadata: {
        surface: "omega-code-worker-chat",
        noUiPrototype: true,
        terminalWorkerProfileId: "profile-1"
      }
    });
    expect(agent.instructions).toContain("terminal-native software engineering agent");
    expect(agent.instructions).toContain("Follow the local proof ritual.");
  });

  // Live 10-13: Llama 3.3 70B (Together) ran GNU `sed -i 's/a/b/' price.js` six times on macOS, where BSD sed
  // reads the script as the backup suffix and exits 1, then reported the rename as done; Gemini 2.5 Flash printed
  // the edited file in its reply and never wrote it. Both runs left the file unchanged.
  it("names the shell's platform so a model writes commands that run there", () => {
    const mac = codeWorkerAgentFromArgs([], "provider-1", undefined, "darwin").instructions;
    expect(mac).toContain("macOS");
    expect(mac).toContain("sed -i ''");
    const linux = codeWorkerAgentFromArgs([], "provider-1", undefined, "linux").instructions;
    expect(linux).toContain("Linux");
    expect(linux).not.toContain("sed -i ''");
  });

  it("says an edit counts only when a tool wrote it, and a non-zero exit code is a failure", () => {
    const instructions = codeWorkerAgentFromArgs([], "provider-1", undefined, "linux").instructions;
    expect(instructions).toContain("terminal.write_file");
    expect(instructions).toMatch(/code shown only in your answer changes nothing/i);
    expect(instructions).toMatch(/non-zero exit code means the command failed/i);
  });

  it("omits supervisor tooling without mailbox or server transport", () => {
    const agent = codeWorkerAgentFromArgs([], "provider-1", undefined);
    expect(agent.tools).toEqual([
      "terminal.exec",
      "terminal.read_file",
      "terminal.write_file",
      "terminal.list_files"
    ]);
    expect(agent.memory?.writeUserMessages).toBe(false);
    expect(agent.sandbox).toMatchObject({
      root: ".",
      inheritEnv: false
    });
  });

  it("defaults read-only tool fan-out to 4 and honors a --tool-concurrency override", () => {
    expect(codeWorkerAgentFromArgs([], "provider-1", undefined).toolConcurrency).toBe(4);
    expect(codeWorkerAgentFromArgs(["--tool-concurrency", "2"], "provider-1", undefined).toolConcurrency).toBe(2);
    // Sub-1 values fall back to the safe default rather than disabling/clamping oddly.
    expect(codeWorkerAgentFromArgs(["--tool-concurrency", "0"], "provider-1", undefined).toolConcurrency).toBe(4);
  });

  it("enables supervisor tooling for server-url aliases and rejects invalid temperatures", () => {
    expect(codeWorkerAgentFromArgs([
      "--server-url",
      "http://127.0.0.1:8787"
    ], "provider-1", undefined).tools).toContain("code_worker.ask_supervisor");

    expect(() => codeWorkerAgentFromArgs([
      "--temperature",
      "warm"
    ], "provider-1", undefined)).toThrow("Expected numeric value for --temperature (the value given is not shown).");
  });
});
