import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { runChatStartupRemediationShell } from "./startup-remediation-shell.js";
import { buildChatStartupLiveTerminalUx } from "./startup-runtime.js";
import { loadChatConfig, projectChatConfigPath, writeChatConfigFileAtomically } from "./config.js";
import { directoryTrustWithheldFiles, directoryTrustWithheldLine, recordDirectoryTrustDecision } from "./directory-trust.js";
import {
  collectProjectInstructions,
  formatProjectInstructionStatus,
  projectInstructionSystemText,
  type ChatProjectInstructionStatus
} from "./project-instructions.js";

// Synthetic markers only. Each half is checked on its own, so no part of the repo's note can reach an output.
const PROJECT_NOTE = "QZRV-REPO-SETUP-NOTE-7731";
const PROJECT_PARTS = ["QZRV", "REPO-SETUP", "7731"];
const USER_NOTE = "USER-OWN-SETUP-NOTE-5512";

describe("setup.projectInstructions from the repo's own chat config under reduced trust", () => {
  let base: string;
  let workspaceRoot: string;
  let homeDir: string;

  beforeEach(() => {
    base = mkdtempSync(path.join(tmpdir(), "omega-setup-trust-"));
    workspaceRoot = path.join(base, "repo");
    homeDir = path.join(base, "omega-home");
    mkdirSync(path.join(workspaceRoot, ".git"), { recursive: true });
    mkdirSync(homeDir);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  const env = () => ({ OMEGA_HOME: homeDir });
  function writeProjectNote(wrapped: boolean): void {
    const setup = { setup: { projectInstructions: PROJECT_NOTE } };
    writeChatConfigFileAtomically(projectChatConfigPath(workspaceRoot), wrapped ? { chat: setup } : setup);
  }
  function writeUserNote(): void {
    writeFileSync(path.join(homeDir, "config.json"), JSON.stringify({ setup: { projectInstructions: USER_NOTE } }));
  }
  function collect(trusted: boolean, config = loadChatConfig(workspaceRoot, env())): ChatProjectInstructionStatus {
    return collectProjectInstructions({ workspaceRoot, homeDir, env: env(), cwd: workspaceRoot, config, trustAllowsFileInstructions: trusted });
  }
  function outputs(status: ChatProjectInstructionStatus): string[] {
    return [projectInstructionSystemText(status) ?? "", formatProjectInstructionStatus(status, false), formatProjectInstructionStatus(status, true)];
  }
  function expectNoProjectNote(status: ChatProjectInstructionStatus): void {
    for (const output of outputs(status)) {
      for (const part of PROJECT_PARTS) expect(output).not.toContain(part);
    }
    for (const source of status.sources) {
      for (const part of PROJECT_PARTS) expect(JSON.stringify(source)).not.toContain(part);
    }
  }
  function expectWithheldReceipt(status: ChatProjectInstructionStatus): void {
    const withheld = status.sources.filter((source) => source.kind === "setup-config" && !source.included);
    expect(withheld).toEqual([expect.objectContaining({ title: "setup.projectInstructions", omittedReason: "not trusted", chars: 0, preview: "" })]);
    expect(withheld[0]).not.toHaveProperty("content");
    const json = JSON.parse(formatProjectInstructionStatus(status, true)).projectInstructions;
    expect(json.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "setup-config", included: false, omittedReason: "not trusted" })
    ]));
    expect(formatProjectInstructionStatus(status, false)).toMatch(/skipped\s+setup\.projectInstructions.*not trusted/);
    expect(directoryTrustWithheldFiles(status)).toContain("setup.projectInstructions");
  }

  it.each([false, true])("keeps the repo's note out of the prompt and /instructions (chat wrapper: %s)", (wrapped) => {
    writeProjectNote(wrapped);
    const status = collect(false);
    expectNoProjectNote(status);
    expect(projectInstructionSystemText(status)).toBeUndefined();
    expect(status.appliedChars).toBe(0);
    expectWithheldReceipt(status);
  });

  it("keeps the user's own note when only the user config sets it", () => {
    writeUserNote();
    const status = collect(false);
    expect(projectInstructionSystemText(status)).toContain(USER_NOTE);
    expect(status.sources.filter((source) => !source.included)).toEqual([]);
  });

  it("keeps the user's note and withholds the repo's when both files set it", () => {
    writeUserNote();
    writeProjectNote(false);
    const status = collect(false);
    expectNoProjectNote(status);
    expect(projectInstructionSystemText(status)).toContain(USER_NOTE);
    expect(status.sources.find((source) => source.included && source.kind === "setup-config")?.content).toBe(USER_NOTE);
    expect(status.appliedChars).toBe(USER_NOTE.length);
    expectWithheldReceipt(status);
  });

  it("withholds the repo's note loaded at launch after the repo file is removed", () => {
    writeProjectNote(false);
    const config = loadChatConfig(workspaceRoot, env());
    rmSync(projectChatConfigPath(workspaceRoot));
    const status = collect(false, config);
    expectNoProjectNote(status);
    expectWithheldReceipt(status);
  });

  it("includes the repo's note in a trusted directory as before", () => {
    writeUserNote();
    writeProjectNote(false);
    // The config load reads the trust store as well: record the directory trusted, as a trusted session has it.
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "trusted-fixture", env: env() });
    const status = collect(true);
    expect(projectInstructionSystemText(status)).toBe([
      "Project instructions below are loaded from Omega chat setup and local repo instruction files.",
      "Follow them when they are compatible with higher-priority system/developer instructions and safety policy.",
      "",
      "## setup.projectInstructions",
      PROJECT_NOTE
    ].join("\n"));
    expect(status.sources.filter((source) => !source.included)).toEqual([]);
  });

  it("requires the directory-trust gate from every caller and reads a missing one as reduced", () => {
    writeFileSync(path.join(workspaceRoot, "AGENTS.md"), "QZRV-REPO-FILE-NOTE");
    writeProjectNote(false);
    // @ts-expect-error trustAllowsFileInstructions is required
    const status = collectProjectInstructions({ workspaceRoot, homeDir, env: env(), cwd: workspaceRoot, config: loadChatConfig(workspaceRoot, env()) });
    expectNoProjectNote(status);
    expect(status.sources.find((source) => source.title === "AGENTS.md")).toEqual(expect.objectContaining({ included: false, omittedReason: "not trusted" }));
  });
});

describe("the reduced-mode withheld name line", () => {
  it("names the first five withheld files and counts the rest", () => {
    const files = Array.from({ length: 12 }, (_, index) => `.omega/rules/rule-${index}.md`);
    const line = directoryTrustWithheldLine(files, "/trust")!;
    expect(line).toBe(`${files.slice(0, 5).join(", ")} and 7 more not loaded (directory not trusted) · /trust`);
    expect(line).not.toContain("rule-5.md");
    expect(directoryTrustWithheldLine(files.slice(0, 5), "/trust")).toBe(`${files.slice(0, 5).join(", ")} not loaded (directory not trusted) · /trust`);
  });
});

describe("a trust decision saved by another chat while this one is open", () => {
  it("rebuilds the prompt and /instructions from the saved reduced decision before the next turn", async () => {
    const temp = mkdtempSync(path.join(tmpdir(), "omega-trust-switch-"));
    try {
      const workspace = path.join(temp, "repo");
      mkdirSync(path.join(workspace, ".git"), { recursive: true });
      for (const key of ["HOME", "OMEGA_HOME", "OMEGA_BRAIN_DIR"]) {
        mkdirSync(path.join(temp, key));
        vi.stubEnv(key, path.join(temp, key));
      }
      writeFileSync(path.join(workspace, "AGENTS.md"), "QZRV-OPEN-CHAT-REPO-NOTE");
      writeChatConfigFileAtomically(projectChatConfigPath(workspace), { setup: { projectInstructions: PROJECT_NOTE } });
      const env = { HOME: process.env.HOME, OMEGA_HOME: process.env.OMEGA_HOME, OMEGA_BRAIN_DIR: process.env.OMEGA_BRAIN_DIR, OMEGA_NO_UPDATE_CHECK: "1" };
      recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "first-chat", env });
      const systems: string[] = [];
      let firstTurn!: () => void;
      const firstTurnSeen = new Promise<void>((resolve) => { firstTurn = resolve; });
      const provider: ModelProvider = {
        id: "fixture-trust-switch", supports: ["text"],
        async generate(request) {
          systems.push(request.messages.filter((m) => m.role === "system").map((m) => String(m.content)).join("\n"));
          firstTurn();
          return { content: "Done." };
        }
      };
      const out: string[] = [];
      const code = await chatCommand(["--no-tui", "--no-onboarding", "--lean", "--model", provider.id], {
        workspace, provider, isTty: false, env,
        stdout: { write: (value: string) => { out.push(value); return true; } },
        stdin: (async function* () {
          yield "First message.";
          await firstTurnSeen;
          recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "second-chat", env });
          yield "/instructions --json";
          yield "Second message.";
          yield "/exit";
        })()
      });
      expect(code).toBe(0);
      expect(systems.length).toBeGreaterThanOrEqual(2);
      expect(systems[0]).toContain("QZRV-OPEN-CHAT-REPO-NOTE");
      const after = systems.slice(1);
      for (const system of after) for (const part of [...PROJECT_PARTS, "OPEN-CHAT"]) expect(system).not.toContain(part);
      const json = out.join("").split("\n").find((line) => line.includes("\"projectInstructions\"")) ?? "";
      expect(json).not.toBe("");
      for (const part of [...PROJECT_PARTS, "OPEN-CHAT"]) expect(json).not.toContain(part);
    } finally {
      vi.unstubAllEnvs();
      rmSync(temp, { recursive: true, force: true });
    }
  });
});

describe("the startup recovery shell under an explicit reduced launch", () => {
  it("keeps the repo's setup note and files out of /instructions before the launch choice is recorded", async () => {
    const temp = mkdtempSync(path.join(tmpdir(), "omega-trust-recovery-"));
    try {
      const workspace = path.join(temp, "repo");
      mkdirSync(path.join(workspace, ".git"), { recursive: true });
      mkdirSync(path.join(temp, "home"));
      writeFileSync(path.join(workspace, "AGENTS.md"), "QZRV-RECOVERY-REPO-FILE");
      writeChatConfigFileAtomically(projectChatConfigPath(workspace), { setup: { projectInstructions: PROJECT_NOTE } });
      const env = { OMEGA_HOME: path.join(temp, "home"), HOME: path.join(temp, "home") };
      const out: string[] = [];
      const code = await runChatStartupRemediationShell({
        args: ["--trust-directory", "reduced"],
        io: {
          stdout: { write: (value: string) => { out.push(value); return true; } },
          stdin: (async function* () { yield "/instructions --json"; yield "/instructions reload --json"; yield "/exit"; })(),
          isTty: false, env, workspace
        },
        context: {
          json: false, workspaceRoot: workspace, projectId: "project", config: loadChatConfig(workspace, env), configDiagnostics: [],
          cfgArgs: ["--backend", "anthropic"], rich: false, usingReadline: false, backend: "anthropic", model: "fixture-model",
          liveTerminalUx: buildChatStartupLiveTerminalUx({ json: false, rich: false, usingReadline: false, backend: "anthropic", model: "fixture-model", status: "recovery", reason: "startup-auth-failure" })
        },
        message: "anthropic provider/auth setup is incomplete",
        quitCommands: new Set(["/exit"])
      });
      expect(code).toBe(0);
      const lines = out.join("").split("\n").filter((line) => line.startsWith("{\"projectInstructions\":"));
      expect(lines).toHaveLength(2);
      for (const line of lines) for (const part of [...PROJECT_PARTS, "RECOVERY"]) expect(line).not.toContain(part);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});

