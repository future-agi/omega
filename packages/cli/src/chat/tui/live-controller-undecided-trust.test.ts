import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { admitAndSignSkill, installSkill } from "../skills-registry.js";
import { createLiveTuiController } from "./live-controller.js";

const SKILL_NAME = "synthetic-tui-skill";
const SKILL_DESCRIPTION = "Synthetic TUI skill marker.";
const SESSION_ID = "tui-trust-notice-skills";

let scratch: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  if (scratch !== undefined) {
    rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
  }
});

async function startTui(decision?: "trusted") {
  scratch = mkdtempSync(path.join(tmpdir(), "omega-tui-trust-"));
  const workspaceRoot = path.join(scratch, "workspace");
  mkdirSync(workspaceRoot);
  vi.stubEnv("OMEGA_HOME", path.join(scratch, "omega-home"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(scratch, "brain"));
  vi.stubEnv("OMEGA_SKILL_SIGNING_KEY", undefined);
  const env = process.env;

  const signed = admitAndSignSkill({ name: SKILL_NAME, version: "1.0.0", description: SKILL_DESCRIPTION }, undefined, env);
  if (!signed.ok) throw new Error(signed.blockedReason);
  const installed = installSkill({ workspaceRoot, sessionId: SESSION_ID, artifact: signed.artifact, env });
  if (!installed.ok) throw new Error(installed.reason);
  if (decision !== undefined) {
    recordDirectoryTrustDecision({ workspaceRoot, decision, sessionId: SESSION_ID, env });
  }

  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate: async () => ({ content: "Synthetic TUI reply." })
  };
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot, env },
    args: ["--model", provider.id, "--session", SESSION_ID, "--max-retries", "0", "--no-society-auto"],
    workspaceRoot
  });
  const messages: string[] = [];
  try {
    await controller.start({
      onMessage: ({ text }) => { messages.push(text); },
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: () => {},
      onApproval: () => {},
      onModelOptions: () => {},
      onExit: () => {}
    });
    return { messages, skills: controller.listLearnedSkills?.() };
  } finally {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
}

it("an undecided directory shows the reduced-trust notice and withholds stored skills", async () => {
  expect(await startTui()).toEqual({
    messages: expect.arrayContaining([expect.stringContaining("running REDUCED")]),
    skills: [expect.stringContaining("Stored skills: none loaded; this directory runs reduced")]
  });
}, 30_000);

it("control: a trusted directory loads stored skills without a reduced-trust notice", async () => {
  const { messages, skills } = await startTui("trusted");
  expect(messages.join("\n")).not.toContain("running REDUCED");
  expect(skills).toEqual(expect.arrayContaining([expect.stringContaining(`${SKILL_NAME} — ${SKILL_DESCRIPTION}`)]));
}, 30_000);
