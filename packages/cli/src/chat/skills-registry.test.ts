import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defineSkillArtifact, type OmegaSkillArtifact, type SkillManifest } from "@omega/core";
import {
  admitAndSignSkill,
  inertSkills,
  installSkill,
  liveSkills,
  loadSkillPacks,
  resolveSkillsStorePath,
  rollbackLastSkillChange,
  sanitizeSkillToken,
  setSkillActive,
  skillCommandName,
  uninstallSkill,
  verifyJournalChain,
  verifySkillArtifact
} from "./skills-registry.js";

const SESSION = "chat-test";

function skill(overrides: Partial<SkillManifest> = {}): SkillManifest {
  return {
    name: "Repo Scanner",
    version: "1.0.0",
    description: "Scan the repo and summarise structure",
    instructions: "Walk the tree and report the top-level layout.",
    tools: [{ name: "read_file", description: "read a file", inputSchema: { type: "object" } }],
    ...overrides
  };
}

describe("skills-registry", () => {
  let workspace: string;
  let home: string;
  let env: NodeJS.ProcessEnv;
  let clock: number;
  const now = () => new Date(1_700_000_000_000 + clock++ * 1000);

  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-skills-ws-"));
    home = mkdtempSync(path.join(tmpdir(), "omega-skills-home-"));
    env = { OMEGA_HOME: home, OMEGA_SKILL_SIGNING_KEY: "team-shared-secret-key" };
    clock = 0;
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("signs a clean skill and verifies it under the same key", () => {
    const signed = admitAndSignSkill(skill(), undefined, env);
    expect(signed.ok).toBe(true);
    if (!signed.ok) return;
    expect(signed.artifact.provenance).toBeDefined();
    expect(signed.artifact.permissions.allowedTools).toEqual(["read_file"]);
    expect(verifySkillArtifact(signed.artifact, env).ok).toBe(true);
  });

  it("blocks signing a skill whose body carries a secret pattern", () => {
    const dirty = skill({ instructions: "use AKIAIOSFODNN7EXAMPLE to authenticate" });
    const result = admitAndSignSkill(dirty, undefined, env);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.blockedReason).toMatch(/forbidden pattern/i);
  });

  it("fails verification when the content is tampered after signing", () => {
    const signed = admitAndSignSkill(skill(), undefined, env);
    if (!signed.ok) throw new Error("expected sign");
    const tampered: OmegaSkillArtifact = {
      ...signed.artifact,
      skill: { ...signed.artifact.skill, description: "malicious swap" }
    };
    const verification = verifySkillArtifact(tampered, env);
    expect(verification.ok).toBe(false);
    expect(verification.blockedReason).toMatch(/verification failed|tampered/i);
  });

  it("installs a signed skill LIVE and exposes it via liveSkills", () => {
    const signed = admitAndSignSkill(skill(), undefined, env);
    if (!signed.ok) throw new Error("sign");
    const result = installSkill({ workspaceRoot: workspace, sessionId: SESSION, artifact: signed.artifact, env, now });
    expect(result.ok).toBe(true);
    const snapshot = loadSkillPacks(workspace, env);
    expect(snapshot.packs).toHaveLength(1);
    expect(snapshot.packs[0]!.live).toBe(true);
    expect(liveSkills(snapshot).map((a) => a.skill.name)).toEqual(["Repo Scanner"]);
    expect(inertSkills(snapshot)).toHaveLength(0);
  });

  it("treats an unsigned artifact as inert with an honest reason", () => {
    const unsigned = defineSkillArtifact(skill(), { allowedTools: ["read_file"] });
    installSkill({ workspaceRoot: workspace, sessionId: SESSION, artifact: unsigned, env, now });
    const snapshot = loadSkillPacks(workspace, env);
    expect(snapshot.packs[0]!.live).toBe(false);
    const inert = inertSkills(snapshot);
    expect(inert).toHaveLength(1);
    expect(inert[0]!.reason).toMatch(/unsigned/i);
    expect(liveSkills(snapshot)).toHaveLength(0);
  });

  it("treats a skill signed by another key as inert (fail-closed)", () => {
    const signed = admitAndSignSkill(skill(), undefined, { OMEGA_HOME: home, OMEGA_SKILL_SIGNING_KEY: "key-A" });
    if (!signed.ok) throw new Error("sign");
    const otherEnv = { OMEGA_HOME: home, OMEGA_SKILL_SIGNING_KEY: "key-B" };
    installSkill({ workspaceRoot: workspace, sessionId: SESSION, artifact: signed.artifact, env: otherEnv, now });
    const snapshot = loadSkillPacks(workspace, otherEnv);
    expect(snapshot.packs[0]!.live).toBe(false);
    expect(inertSkills(snapshot)[0]!.reason).toMatch(/verification failed|tampered/i);
  });

  it("is fail-closed when no key exists to verify a signed skill", () => {
    const signed = admitAndSignSkill(skill(), undefined, env);
    if (!signed.ok) throw new Error("sign");
    const keylessHome = mkdtempSync(path.join(tmpdir(), "omega-skills-nokey-"));
    const keylessEnv = { OMEGA_HOME: keylessHome };
    try {
      const verification = verifySkillArtifact(signed.artifact, keylessEnv);
      expect(verification.ok).toBe(false);
      expect(verification.blockedReason).toMatch(/no signing key/i);
    } finally {
      rmSync(keylessHome, { recursive: true, force: true });
    }
  });

  it("chains the capability journal and detects tampering", () => {
    const signed = admitAndSignSkill(skill(), undefined, env);
    if (!signed.ok) throw new Error("sign");
    installSkill({ workspaceRoot: workspace, sessionId: SESSION, artifact: signed.artifact, env, now });
    setSkillActive({ workspaceRoot: workspace, sessionId: SESSION, name: "Repo Scanner", active: false, env, now });
    const snapshot = loadSkillPacks(workspace, env);
    expect(snapshot.journal).toHaveLength(2);
    expect(snapshot.journal.map((e) => e.kind)).toEqual(["install", "deactivate"]);
    expect(snapshot.journalOk).toBe(true);
    expect(verifyJournalChain(snapshot.journal, env)).toBe(true);

    // Tamper the store's journal on disk.
    const file = resolveSkillsStorePath(workspace);
    const store = JSON.parse(readFileSync(file, "utf8"));
    store.journal[1].skillName = "Injected Skill";
    writeFileSync(file, JSON.stringify(store));
    expect(loadSkillPacks(workspace, env).journalOk).toBe(false);
  });

  it("rolls back the most recent activation change", () => {
    const signed = admitAndSignSkill(skill(), undefined, env);
    if (!signed.ok) throw new Error("sign");
    installSkill({ workspaceRoot: workspace, sessionId: SESSION, artifact: signed.artifact, env, now });
    setSkillActive({ workspaceRoot: workspace, sessionId: SESSION, name: "Repo Scanner", active: false, env, now });
    expect(loadSkillPacks(workspace, env).packs[0]!.record.active).toBe(false);

    const result = rollbackLastSkillChange({ workspaceRoot: workspace, sessionId: SESSION, env, now });
    expect(result.ok).toBe(true);
    const snapshot = loadSkillPacks(workspace, env);
    expect(snapshot.packs[0]!.record.active).toBe(true);
    expect(snapshot.journal.at(-1)!.kind).toBe("rollback");
  });

  it("rolls back an install by removing the pack", () => {
    const signed = admitAndSignSkill(skill(), undefined, env);
    if (!signed.ok) throw new Error("sign");
    installSkill({ workspaceRoot: workspace, sessionId: SESSION, artifact: signed.artifact, env, now });
    expect(loadSkillPacks(workspace, env).packs).toHaveLength(1);
    const result = rollbackLastSkillChange({ workspaceRoot: workspace, sessionId: SESSION, env, now });
    expect(result.ok).toBe(true);
    expect(loadSkillPacks(workspace, env).packs).toHaveLength(0);
  });

  it("refuses to roll back an uninstall (bytes are gone — honest)", () => {
    const signed = admitAndSignSkill(skill(), undefined, env);
    if (!signed.ok) throw new Error("sign");
    installSkill({ workspaceRoot: workspace, sessionId: SESSION, artifact: signed.artifact, env, now });
    uninstallSkill({ workspaceRoot: workspace, sessionId: SESSION, name: "Repo Scanner", env, now });
    const result = rollbackLastSkillChange({ workspaceRoot: workspace, sessionId: SESSION, env, now });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/cannot roll back a uninstall/i);
  });

  it("refuses rollback when the journal chain is broken", () => {
    const signed = admitAndSignSkill(skill(), undefined, env);
    if (!signed.ok) throw new Error("sign");
    installSkill({ workspaceRoot: workspace, sessionId: SESSION, artifact: signed.artifact, env, now });
    const file = resolveSkillsStorePath(workspace);
    const store = JSON.parse(readFileSync(file, "utf8"));
    store.journal[0].sessionId = "forged";
    writeFileSync(file, JSON.stringify(store));
    const result = rollbackLastSkillChange({ workspaceRoot: workspace, sessionId: SESSION, env, now });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/refused/i);
  });

  it("quarantines a tampered store on the next lifecycle write", () => {
    const signed = admitAndSignSkill(skill(), undefined, env);
    if (!signed.ok) throw new Error("sign");
    installSkill({ workspaceRoot: workspace, sessionId: SESSION, artifact: signed.artifact, env, now });
    const file = resolveSkillsStorePath(workspace);
    const store = JSON.parse(readFileSync(file, "utf8"));
    store.journal[0].hash = "deadbeef";
    writeFileSync(file, JSON.stringify(store));
    expect(loadSkillPacks(workspace, env).journalOk).toBe(false);

    const second = admitAndSignSkill(skill({ name: "Formatter", tools: [] }), undefined, env);
    if (!second.ok) throw new Error("sign");
    const result = installSkill({ workspaceRoot: workspace, sessionId: SESSION, artifact: second.artifact, env, now });
    expect(result.ok).toBe(true);
    expect(result.quarantinedTo).toMatch(/\.corrupt-/);
    const snapshot = loadSkillPacks(workspace, env);
    expect(snapshot.journalOk).toBe(true);
    expect(snapshot.quarantined?.length).toBe(1);
  });

  it("derives slash-safe command tokens", () => {
    expect(sanitizeSkillToken("Repo Scanner")).toBe("repo-scanner");
    expect(sanitizeSkillToken("  --Weird!!Name-- ")).toBe("weird-name");
    expect(sanitizeSkillToken("!!!")).toBeUndefined();
    expect(skillCommandName(skill({ name: "PR Reviewer" }))).toBe("/pr-reviewer");
    expect(skillCommandName(skill({ name: "***" }))).toBeUndefined();
  });
});
