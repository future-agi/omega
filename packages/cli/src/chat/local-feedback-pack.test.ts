import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  loadLocalDiagnostics,
  recordDiagnosticEvent,
  setLocalDiagnosticsConsent,
  type LocalDiagnosticsSnapshot
} from "./local-diagnostics.js";
import { buildFeedbackPack, writeFeedbackPack } from "./local-feedback-pack.js";

const SECRETS = {
  anthropicKey: "sk-ant-api03-abcdEFGH1234567890ijklMNOP",
  bearer: "abc123.def456.ghi789",
  homePath: "/Users/alice/secrets/creds.json",
  username: "alice"
};

describe("local feedback pack — redacted export", () => {
  let workspaceRoot: string;
  let home: string;
  let env: NodeJS.ProcessEnv;
  const at = new Date("2026-07-05T12:00:00.000Z");

  beforeEach(() => {
    workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-pack-ws-"));
    home = mkdtempSync(path.join(tmpdir(), "omega-pack-home-"));
    env = { OMEGA_HOME: home };
  });

  afterEach(() => {
    rmSync(workspaceRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  function diagnosticsWith(): LocalDiagnosticsSnapshot {
    setLocalDiagnosticsConsent({ workspaceRoot, enabled: true, env, now: () => at });
    recordDiagnosticEvent({ workspaceRoot, kind: "crash", summary: "turn crashed", detail: "stack", env, now: () => at });
    return loadLocalDiagnostics(workspaceRoot, env);
  }

  it("re-redacts a ledger entry written before a key shape was known", () => {
    const key = "sk-" + "proj-" + "Zq8vT3xL".repeat(5); // gitleaks:allow -- fixture
    const diagnostics = diagnosticsWith();
    const legacy: LocalDiagnosticsSnapshot = {
      ...diagnostics,
      entries: diagnostics.entries.map((entry) => ({ ...entry, detail: `404 model not found for key ${key}` }))
    };
    const pack = buildFeedbackPack({ workspaceRoot, feedbackItems: [], diagnostics: legacy, now: at });
    expect(JSON.stringify(pack)).not.toContain("Zq8vT3xL".repeat(3).slice(0, 20));
  });

  it("redacts every free-text field and NO secret survives in the serialized pack", () => {
    const pack = buildFeedbackPack({
      workspaceRoot,
      feedbackItems: [
        { id: "fb-1", text: `login broke, my key is ${SECRETS.anthropicKey}`, createdAt: at.toISOString() },
        { id: "fb-2", text: `path ${SECRETS.homePath}`, createdAt: at.toISOString() }
      ],
      diagnostics: diagnosticsWith(),
      now: at,
      session: { id: "sess-1", model: "gemini-3.5-flash", provider: `Bearer ${SECRETS.bearer}` }
    });

    const serialized = JSON.stringify(pack);
    expect(serialized).not.toContain(SECRETS.anthropicKey);
    expect(serialized).not.toContain(SECRETS.bearer);
    expect(serialized).not.toContain(SECRETS.username);
    expect(pack.posture).toEqual({ phoneHome: false, storedLocally: true, uploaded: false });
    expect(pack.redaction.applied).toBe(true);
    expect(pack.redaction.redactedFields).toBeGreaterThanOrEqual(3);
    expect(pack.feedback[0]?.text).toBe("[redacted]");
  });

  it("stamps a stable sha256 integrity hash over the canonical content", () => {
    const input = {
      workspaceRoot,
      feedbackItems: [{ id: "fb-1", text: "plain note", createdAt: at.toISOString() }],
      diagnostics: loadLocalDiagnostics(workspaceRoot, env),
      now: at
    } as const;
    const a = buildFeedbackPack(input);
    const b = buildFeedbackPack(input);
    expect(a.integrity.algorithm).toBe("sha256");
    expect(a.integrity.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.integrity.hash).toBe(b.integrity.hash);
  });

  it("writes a timestamped pack file under .omega/ (0600) that the operator can inspect", () => {
    const written = writeFeedbackPack({
      workspaceRoot,
      feedbackItems: [{ id: "fb-1", text: "note", createdAt: at.toISOString() }],
      diagnostics: loadLocalDiagnostics(workspaceRoot, env),
      now: at
    });
    expect(written.relativePath.startsWith(".omega/feedback-pack-")).toBe(true);
    expect(statSync(written.absolutePath).mode & 0o777).toBe(0o600);
    const onDisk = JSON.parse(readFileSync(written.absolutePath, "utf8")) as { protocol: string; integrity: { hash: string } };
    expect(onDisk.protocol).toBe("omega-local-feedback-pack/v1");
    expect(onDisk.integrity.hash).toBe(written.pack.integrity.hash);
  });
});
