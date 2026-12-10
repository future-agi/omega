import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  codeWorkerContinuityBaseDir,
  codeWorkerContinuityMailboxSnapshot,
  codeWorkerContinuityMailboxStorePath,
  codeWorkerContinuitySessionId,
  codeWorkerContinuitySourceCommandArgs,
  codeWorkerContinuityStorePath,
  codeWorkerHasResumeFlag,
  codeWorkerSkipAutoResume
} from "./code-worker-continuity.js";

describe("code-worker continuity helpers", () => {
  it("resolves default and overridden continuity paths", () => {
    const cwd = path.join(tmpdir(), "omega cwd");
    const baseDir = codeWorkerContinuityBaseDir(["--sandbox-root", "workspace"], cwd);

    expect(baseDir).toBe(path.resolve("workspace"));
    expect(codeWorkerContinuityStorePath([], baseDir)).toBe(path.join(baseDir, ".omega", "delegated-work.json"));
    expect(codeWorkerContinuityMailboxStorePath([], baseDir)).toBe(path.join(baseDir, ".omega", "agent-mailboxes.json"));
    expect(codeWorkerContinuityStorePath(["--worker-session-store", "sessions.json"], baseDir)).toBe("sessions.json");
    expect(codeWorkerContinuityMailboxStorePath(["--agent-mailbox-store", "mailbox.json"], baseDir)).toBe("mailbox.json");
    expect(codeWorkerContinuitySessionId([])).toBe("omega-code-worker-continuity");
    expect(codeWorkerContinuitySessionId(["--continuity-session-id", "custom-session"])).toBe("custom-session");
  });

  it("generates local and hosted source command args without leaking secrets", () => {
    expect(codeWorkerContinuitySourceCommandArgs({
      serverUrl: undefined,
      serverApiKeyEnv: undefined,
      sessionId: "session one",
      storePath: "stores/delegated work.json",
      mailboxStorePath: "stores/mailbox.json"
    })).toBe(" --store \"stores/delegated work.json\" --mailbox-store stores/mailbox.json --mailbox-session-id \"session one\"");

    expect(codeWorkerContinuitySourceCommandArgs({
      serverUrl: "http://127.0.0.1:8787",
      serverApiKeyEnv: "OMEGA_SERVER_KEY",
      sessionId: "session one",
      storePath: "ignored.json",
      mailboxStorePath: "ignored-mailbox.json"
    })).toBe(" --server http://127.0.0.1:8787 --server-api-key-env OMEGA_SERVER_KEY --mailbox-session-id \"session one\"");
  });

  it("detects explicit resume and skip-auto-resume flags", () => {
    expect(codeWorkerHasResumeFlag(["--resume-interactive-session", "latest"])).toBe(true);
    expect(codeWorkerHasResumeFlag(["--task", "continue"])).toBe(false);
    expect(codeWorkerSkipAutoResume(["--fresh"])).toBe(true);
    expect(codeWorkerSkipAutoResume(["--no-auto-resume"])).toBe(true);
    expect(codeWorkerSkipAutoResume(["--task", "continue"])).toBe(false);
  });

  it("returns undefined for a missing continuity mailbox session", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-continuity-missing-"));
    try {
      await expect(codeWorkerContinuityMailboxSnapshot(path.join(tmp, "agent-mailboxes.json"), "missing-session")).resolves.toBeUndefined();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
