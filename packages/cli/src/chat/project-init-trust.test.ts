import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { directoryTrustAllowsRelaxations, recordDirectoryTrustDecision } from "./directory-trust.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers } from "./tui/types.js";

const roots: string[] = [];
const markers = ["INIT_AGENTS_UNTRUSTED_MARKER", "INIT_CLAUDE_UNTRUSTED_MARKER", "INIT_OMEGA_UNTRUSTED_MARKER"];
const instructionFiles = ["AGENTS.md", "CLAUDE.md", ".omega/instructions.md"];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(trusted: boolean) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-init-trust-"));
  roots.push(root);
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  mkdirSync(home);
  mkdirSync(path.join(workspace, ".omega"), { recursive: true });
  vi.stubEnv("OMEGA_HOME", home);
  for (const [index, file] of instructionFiles.entries()) {
    writeFileSync(path.join(workspace, file), `${markers[index]}\n`);
  }
  writeFileSync(path.join(workspace, "package.json"), '{"name":"init-trust-fixture"}\n');
  const decide = (allow: boolean) => recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision: allow ? "trusted" : "reduced",
    sessionId: "init-trust-fixture",
    env: process.env
  });
  decide(trusted);
  expect(directoryTrustAllowsRelaxations({ workspaceRoot: workspace, env: process.env })).toBe(trusted);
  const memory = new InMemoryMemoryStore();
  const generate = vi.fn(async () => ({ content: "Unexpected model turn" }));
  const provider: ModelProvider = { id: "fixture-init", supports: ["text"], generate };
  return { workspace, memory, provider, generate, decide };
}

async function assertSummary(memory: InMemoryMemoryStore, includesExcerpts: boolean) {
  const records = (await memory.list("workspace")).filter((record) => record.metadata?.kind === "project-init");
  expect(records).toHaveLength(1);
  const summary = records[0]!.content;
  // Directory trust controls excerpts, not the names-only structure scan or manifest signals.
  expect(summary).toContain("AGENTS.md");
  expect(summary).toContain("CLAUDE.md");
  expect(summary).toContain("directories: (none).");
  expect(summary).toContain("init-trust-fixture");
  // The real chat sandbox already forbids .omega reads even when trusted. The sandbox-seam test
  // separately covers all three instruction paths when the sandbox itself allows those reads.
  for (const [index, marker] of markers.entries()) {
    if (includesExcerpts && index < 2) expect(summary).toContain(marker);
    else expect(summary).not.toContain(marker);
  }
}

const cases = [
  { name: "reduced directory withholds instruction excerpts", initialTrusted: false, downgrade: false, includesExcerpts: false },
  { name: "trusted directory keeps instruction excerpts", initialTrusted: true, downgrade: false, includesExcerpts: true },
  { name: "a downgrade after startup applies to the next init", initialTrusted: true, downgrade: true, includesExcerpts: false }
];

describe("/init names what is at the top of the project", () => {
  it.each(["folder", "file"])("leaves out .omega and a .git that is a %s, and calls no folder a file", async (git) => {
    const f = fixture(true);
    const at = (...names: string[]) => path.join(f.workspace, ...names);
    if (git === "folder") mkdirSync(at(".git"));
    else writeFileSync(at(".git"), "gitdir: ../elsewhere\n");
    // The chat may list neither .ssh nor read .env.
    for (const folder of ["src", "omega", ".github", ".ssh"]) mkdirSync(at(folder));
    for (const file of [".env", ".gitignore", ".omega-notes.md"]) writeFileSync(at(file), "own\n");
    const output: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await chatCommand(["--json", "--model", "fixture-init", "--session", "init-names", "--no-society-auto"], {
      workspace: f.workspace, memory: f.memory, provider: f.provider, env: process.env, isTty: false,
      stdin: (async function* () { yield "/init --json"; yield "/exit"; })(),
      stdout: { write: (chunk: string) => { output.push(chunk); return true; } }
    });
    const line = output.join("").split("\n").find((text) => text.startsWith('{"init":"ok"'));
    const { projectInit } = JSON.parse(line ?? "{}");
    const listed = (kind: string) =>
      new RegExp(`Top-level ${kind}: (.*)`, "u").exec(projectInit.writes.agentsMd.preview)?.[1]?.split(", ").sort();
    expect(listed("directories")).toEqual([".github", ".ssh", "omega", "src"]);
    expect(listed("files")).toEqual([".env", ".gitignore", ".omega-notes.md", "AGENTS.md", "CLAUDE.md", "package.json"]);
  }, 60_000);
});

describe("/init uses the session directory-trust decision", () => {
  for (const scenario of cases) {
    it(`line mode: ${scenario.name}`, async () => {
      const f = fixture(scenario.initialTrusted);
      const output: string[] = [];
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      async function* lines() {
        if (scenario.downgrade) f.decide(false);
        yield "/init --json";
        yield "/exit";
      }
      await chatCommand(["--json", "--model", "fixture-init", "--session", "init-line", "--no-society-auto"], {
        workspace: f.workspace,
        memory: f.memory,
        provider: f.provider,
        env: process.env,
        isTty: false,
        stdin: lines(),
        stdout: { write: (chunk: string) => { output.push(chunk); return true; } }
      });
      await assertSummary(f.memory, scenario.includesExcerpts);
      const receiptLine = output.join("").split("\n").find((line) => line.startsWith('{"init":"ok"'));
      expect(receiptLine).toBeDefined();
      expect(JSON.parse(receiptLine!).projectInit.writes.memory.status).toBe("created");
      if (!scenario.includesExcerpts) {
        for (const marker of markers) expect(receiptLine).not.toContain(marker);
      }
      expect(f.generate).not.toHaveBeenCalled();
    }, 60_000);

    it(`TUI path: ${scenario.name}`, async () => {
      const f = fixture(scenario.initialTrusted);
      const messages: string[] = [];
      const controller = createLiveTuiController({
        workspaceRoot: f.workspace,
        args: ["--model", "fixture-init", "--session", "init-tui", "--max-retries", "0", "--no-society-auto"],
        io: { workspace: f.workspace, memory: f.memory, provider: f.provider, env: process.env }
      });
      const handlers: TuiEventHandlers = {
        onMessage: (message) => { messages.push(message.text); },
        onStreamDelta: () => {},
        onStreamEnd: () => {},
        onTool: () => {},
        onThinking: () => {},
        onStatus: () => {},
        onApproval: (request) => { void controller.resolveApproval(request.id, "deny"); },
        onModelOptions: () => {},
        onSocietyTree: () => {},
        onExit: () => {}
      };
      try {
        await controller.start(handlers);
        if (scenario.downgrade) f.decide(false);
        expect(controller.dispatchSlash).toBeTypeOf("function");
        controller.dispatchSlash!("/init --json");
        await vi.waitFor(() => expect(messages.some((message) => message.includes('"projectInit"')), messages.join("\n")).toBe(true), { timeout: 20_000 });
        await assertSummary(f.memory, scenario.includesExcerpts);
        const receiptText = messages.find((message) => message.includes('"projectInit"'))!;
        expect(JSON.parse(receiptText).projectInit.writes.memory.status).toBe("created");
        if (!scenario.includesExcerpts) {
          for (const marker of markers) expect(receiptText).not.toContain(marker);
        }
        expect(f.generate).not.toHaveBeenCalled();
      } finally {
        controller.stop();
      }
    }, 60_000);
  }
});
