import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { expectGrowthWithLength } from "./growth-with-length.fixture.js";
import { SkillRegistry } from "./skills.js";
import {
  FileCapabilityPackInstallStore,
  FileCapabilityPackMutationJournal,
  applyCapabilityPackInstall,
  createCapabilityPackInstallPlan,
  createCapabilityPackInstallRecord,
  createCapabilityPackProvenanceAttestation,
  inferCapabilityPackSource,
  readCapabilityPackFromDirectory,
  registerCapabilityPackSkills,
  rollbackCapabilityPackAppliedFiles,
  summarizeCapabilityPackActivationEvidence,
  summarizeCapabilityPackInstallRecord,
  verifyCapabilityPackProvenanceAttestation,
  verifyCapabilityPackAppliedFiles
} from "./capability-packs.js";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("capability packs", () => {
  it("normalizes frontmatter skills into governed Omega skill manifests", async () => {
    const root = await tempRoot("procedure-pack");
    await writeSkill(
      root,
      "context-save/SKILL.md",
      `---
name: context-save
version: 1.2.3
description: |
  Save working context for a future agent session.
allowed-tools:
  - Bash
  - Read
  - AskUserQuestion
triggers:
  - save progress
---

# Context Save

Capture git state, decisions, and next steps.
`
    );

    const pack = await readCapabilityPackFromDirectory({
      root,
      source: "procedure-pack",
      sourceVersion: "git:abc123",
      provenance: { repository: "source://pack-family-reference", revision: "abc123" }
    });

    expect(pack.id).toMatch(/^procedure-pack\.omega-procedure-pack-/);
    expect(pack.skills).toHaveLength(1);
    expect(pack.integrity).toMatchObject({
      algorithm: "sha256",
      sourceFiles: [
        expect.objectContaining({
          path: "context-save/SKILL.md"
        })
      ]
    });
    expect(pack.integrity.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(pack.skills[0]?.manifest).toMatchObject({
      name: "procedure-pack.context-save",
      version: "1.2.3",
      description: "Save working context for a future agent session."
    });
    expect(pack.skills[0]?.triggers).toEqual(["save progress"]);
    expect(pack.permissionDiff).toMatchObject({
      baseline: "empty_omega_workspace",
      terminalAccess: true,
      filesystemWrite: false,
      mappingReviewRequired: true,
      requiresApproval: true,
      risk: "high"
    });
    // AskUserQuestion has no Omega tool (approval is the run's gate, not a tool), so it stays external.
    expect(pack.permissionDiff.omegaToolNames).toEqual(expect.arrayContaining(["terminal_exec", "file_read", "external.askuserquestion"]));
    expect(pack.permissionDiff.omegaToolNames).not.toContain("approval_request");
    expect(pack.permissionDiff.mappingAssumptions).toEqual(expect.arrayContaining(["Bash -> terminal_exec"]));

    const blockedPlan = createCapabilityPackInstallPlan(pack);
    expect(blockedPlan.status).toBe("blocked");
    expect(blockedPlan.activationMode).toBe("discover_review_only");
    expect(blockedPlan.gates.filter((gate) => gate.required && !gate.passed).map((gate) => gate.name)).toEqual(
      expect.arrayContaining(["provenance_verified_or_trusted_local", "permission_diff_reviewed", "doctor_passed", "eval_passed"])
    );
  });

  it("maps a pack's calendar, mail and docs tools to no Omega tool, because none ships", async () => {
    const root = await tempRoot("procedure-pack");
    await writeSkill(
      root,
      "inbox/SKILL.md",
      `---
name: inbox
version: 1.0.0
description: Triage the inbox and the calendar.
allowed-tools:
  - Calendar
  - Gmail
  - Docs
---

# Inbox
`
    );
    const pack = await readCapabilityPackFromDirectory({ root, source: "procedure-pack", sourceVersion: "git:inbox1" });
    expect(pack.permissionDiff.omegaToolNames).toEqual(["external.calendar", "external.gmail", "external.docs"]);
    // The account flag still comes from the pack's own tool names.
    expect(pack.permissionDiff.accountOrNetworkAccess).toBe(true);
  });

  it("creates an installable plan only after activation evidence is present", async () => {
    const root = await tempRoot("operator-skills-pack");
    await writeSkill(
      root,
      "skills/verification-before-completion/SKILL.md",
      `---
name: verification-before-completion
description: Evidence before completion claims.
---

# Verification Before Completion

Run the proving command before making the claim.
`
    );

    const pack = await readCapabilityPackFromDirectory({ root, source: "operator-skills-pack", sourceVersion: "git:def456" });
    const readyPlan = createCapabilityPackInstallPlan(pack, {
      provenanceVerified: true,
      permissionDiffReviewed: true,
      memorySeedDiffReviewed: true,
      doctorPassed: true,
      evalPassed: true,
      rollbackRef: "skillpack_rollback_001"
    });

    expect(readyPlan.status).toBe("ready");
    expect(readyPlan.activationMode).toBe("installable");

    const registry = registerCapabilityPackSkills(new SkillRegistry(), pack, readyPlan);
    expect(registry.get("operator-skills-pack.verification-before-completion")?.instructions).toContain("Run the proving command");
  });

  it("uses signed provenance attestations and command reports as activation evidence", async () => {
    const root = await tempRoot("signed-pack");
    await writeSkill(
      root,
      "skills/signed-evidence/SKILL.md",
      `---
name: signed-evidence
description: Require signed provenance and command evidence.
---

# Signed Evidence

Keep capability-pack activation evidence inspectable.
`
    );
    const pack = await readCapabilityPackFromDirectory({
      root,
      source: "procedure-pack",
      sourceVersion: "git:signed001",
      repository: "https://github.com/example/signed-pack"
    });
    const attestation = createCapabilityPackProvenanceAttestation(pack, {
      issuer: "unit-test-reviewer",
      signingKey: "test-provenance-secret",
      keyId: "unit-test-key",
      statement: "Reviewed source tree and normalized manifest fingerprint."
    });
    const verification = verifyCapabilityPackProvenanceAttestation(pack, attestation, {
      signingKey: "test-provenance-secret",
      requireSignature: true
    });
    const doctorReport = {
      label: "doctor" as const,
      passed: true,
      source: "unit-test",
      fingerprint: pack.integrity.fingerprint,
      results: [
        {
          label: "doctor" as const,
          command: "omega capability-packs doctor",
          cwd: pack.source.root,
          exitCode: 0,
          signal: null,
          durationMs: 12,
          stdout: "doctor ok",
          stderr: "",
          outputTruncated: false
        }
      ]
    };
    const evalReport = {
      label: "eval" as const,
      passed: true,
      source: "unit-test",
      fingerprint: pack.integrity.fingerprint,
      results: [
        {
          label: "eval" as const,
          command: "omega capability-packs eval",
          cwd: pack.source.root,
          exitCode: 0,
          signal: null,
          durationMs: 18,
          stdout: "eval ok",
          stderr: "",
          outputTruncated: false
        }
      ]
    };

    const plan = createCapabilityPackInstallPlan(pack, {
      provenanceAttestation: attestation,
      provenanceAttestationVerification: verification,
      permissionDiffReviewed: true,
      memorySeedDiffReviewed: true,
      doctorReport,
      evalReport,
      rollbackRef: "rollback-signed-001"
    });

    expect(verification).toMatchObject({ ok: true, signatureVerified: true });
    expect(plan.status).toBe("ready");
    expect(summarizeCapabilityPackActivationEvidence(plan.evidence)).toMatchObject({
      provenanceVerified: true,
      doctorPassed: true,
      evalPassed: true,
      provenanceAttestation: {
        id: attestation.id,
        verification: {
          ok: true,
          signatureVerified: true
        }
      },
      doctorReport: {
        label: "doctor",
        passed: true
      },
      evalReport: {
        label: "eval",
        passed: true
      }
    });

    const tampered = {
      ...attestation,
      subject: {
        ...attestation.subject,
        fingerprint: "0".repeat(64)
      }
    };
    const tamperedVerification = verifyCapabilityPackProvenanceAttestation(pack, tampered, {
      signingKey: "test-provenance-secret",
      requireSignature: true
    });
    expect(tamperedVerification.ok).toBe(false);
    expect(tamperedVerification.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(["fingerprint_mismatch", "signature_mismatch"])
    );
  });

  describe("doctor and eval evidence is bound to the pack", () => {
    async function boundPack() {
      const root = await tempRoot("bound-pack");
      await writeSkill(root, "skills/bound/SKILL.md", `---
name: bound
description: Bind command reports to the pack.
---

# Bound

Keep reports tied to bytes.
`);
      return readCapabilityPackFromDirectory({ root, source: "procedure-pack", sourceVersion: "git:bound001", repository: "https://github.com/example/bound" });
    }
    const run = (label: "doctor" | "eval", cwd: string) => ({
      label, command: "true", cwd, exitCode: 0, signal: null, durationMs: 1, stdout: "", stderr: "", outputTruncated: false
    });
    const evidenceWith = (pack: Awaited<ReturnType<typeof boundPack>>, fingerprint: string | undefined) => ({
      provenanceVerified: true,
      permissionDiffReviewed: true,
      memorySeedDiffReviewed: true,
      doctorReport: { label: "doctor" as const, passed: true, results: [run("doctor", pack.source.root)], ...(fingerprint !== undefined ? { fingerprint } : {}) },
      evalReport: { label: "eval" as const, passed: true, results: [run("eval", pack.source.root)], ...(fingerprint !== undefined ? { fingerprint } : {}) },
      rollbackRef: "rb-bound"
    });

    it("a doctor or eval report without the pack fingerprint does not pass its gate", async () => {
      const pack = await boundPack();
      const plan = createCapabilityPackInstallPlan(pack, evidenceWith(pack, undefined));
      expect(plan.gates.find((item) => item.name === "doctor_passed")?.passed).toBe(false);
      expect(plan.gates.find((item) => item.name === "eval_passed")?.passed).toBe(false);
      expect(plan.status).toBe("blocked");
    });

    it("a report bound to another pack's fingerprint does not pass", async () => {
      const pack = await boundPack();
      const plan = createCapabilityPackInstallPlan(pack, evidenceWith(pack, "0".repeat(64)));
      expect(plan.status).toBe("blocked");
    });

    it("gates record basis: a bound report is 'report', a doctorPassed flag is 'attested'", async () => {
      const pack = await boundPack();
      const bound = createCapabilityPackInstallPlan(pack, evidenceWith(pack, pack.integrity.fingerprint));
      expect(bound.status).toBe("ready");
      expect(bound.gates.find((item) => item.name === "doctor_passed")).toMatchObject({ passed: true, basis: "report" });
      expect(bound.sourceFingerprint).toBe(pack.integrity.fingerprint);
      expect(summarizeCapabilityPackActivationEvidence(bound.evidence, bound.sourceFingerprint)).toMatchObject({ doctorBasis: "report", evalBasis: "report" });
      const attested = createCapabilityPackInstallPlan(pack, { ...evidenceWith(pack, undefined), doctorReport: undefined, evalReport: undefined, doctorPassed: true, evalPassed: true });
      expect(attested.gates.find((item) => item.name === "doctor_passed")).toMatchObject({ passed: true, basis: "attested" });
      expect(summarizeCapabilityPackActivationEvidence(attested.evidence, attested.sourceFingerprint)).toMatchObject({ doctorBasis: "attested", evalBasis: "attested" });
    });
  });

  it("persists install transactions and rollback manifests", async () => {
    const root = await tempRoot("expert");
    await writeSkill(
      root,
      "skills/expert-guidelines/SKILL.md",
      `---
name: expert-guidelines
version: 1.0.0
description: Surgical coding guidelines.
---

# Expert Guidelines

Think before coding.
`
    );
    const pack = await readCapabilityPackFromDirectory({
      root,
      source: "expert-guidelines-pack",
      sourceVersion: "git:expert001",
      provenance: { repository: "source://expert-guidelines-reference", revision: "expert001" }
    });
    const plan = createCapabilityPackInstallPlan(pack, {
      provenanceVerified: true,
      permissionDiffReviewed: true,
      memorySeedDiffReviewed: true,
      doctorPassed: true,
      evalPassed: true,
      rollbackRef: "rollback-expert-001"
    });
    const storePath = path.join(root, ".omega/skillpacks/installations.json");
    const store = new FileCapabilityPackInstallStore(storePath);
    const saved = await store.save(createCapabilityPackInstallRecord({ pack, plan, metadata: { source: "unit-test" } }));

    expect(saved.status).toBe("installed");
    expect(saved.rollback).toMatchObject({
      ref: "rollback-expert-001",
      packId: pack.id,
      permissionBaseline: "empty_omega_workspace",
      memorySeedScope: "pack_scoped_until_reviewed"
    });
    expect(saved.rollback.skillNames).toEqual(["expert-guidelines-pack.expert-guidelines"]);
    expect((await new FileCapabilityPackInstallStore(storePath).list()).map((record) => record.id)).toEqual([saved.id]);

    const rolledBack = await new FileCapabilityPackInstallStore(storePath).rollback(saved.id, { reason: "test rollback" });
    expect(rolledBack.status).toBe("rolled_back");
    expect(summarizeCapabilityPackInstallRecord(rolledBack)).toMatchObject({
      id: saved.id,
      status: "rolled_back",
      metadata: { source: "unit-test", reason: "test rollback" }
    });
  });

  it("applies reviewed capability packs atomically and removes applied files on rollback", async () => {
    const root = await tempRoot("applied-pack");
    const workspaceRoot = await tempRoot("workspace");
    await writeSkill(
      root,
      "skills/review-loop/SKILL.md",
      `---
name: review-loop
version: 1.0.0
description: Keep review loops evidence-backed.
---

# Review Loop

Check the evidence before activation.
`
    );

    const pack = await readCapabilityPackFromDirectory({
      root,
      source: "operator-skills-pack",
      sourceVersion: "git:applied001",
      provenance: { repository: "source://operator-skills-reference", revision: "applied001" }
    });
    const plan = createCapabilityPackInstallPlan(pack, {
      provenanceVerified: true,
      permissionDiffReviewed: true,
      memorySeedDiffReviewed: true,
      doctorPassed: true,
      evalPassed: true,
      rollbackRef: "rollback-applied-001"
    });
    const storePath = path.join(workspaceRoot, ".omega/skillpacks/installations.json");
    const saved = await new FileCapabilityPackInstallStore(storePath).save(createCapabilityPackInstallRecord({ pack, plan }));

    const applied = await applyCapabilityPackInstall(saved, { workspaceRoot });

    expect(applied.installedRoot).toBe(path.join(workspaceRoot, ".omega", "skillpacks", saved.id));
    expect(applied.digest?.value).toMatch(/^[a-f0-9]{64}$/);
    expect(applied.files.map((file) => file.kind)).toEqual(["manifest", "rollback", "skill-manifest", "skill-instructions"]);
    expect(applied.files.every((file) => /^[a-f0-9]{64}$/.test(file.sha256))).toBe(true);
    await expect(readFile(path.join(applied.installedRoot, "pack.manifest.json"), "utf8")).resolves.toContain(saved.id);
    await expect(readFile(path.join(applied.installedRoot, "skills/operator-skills-pack-review-loop/SKILL.md"), "utf8")).resolves.toContain(
      "Check the evidence"
    );
    await expect(verifyCapabilityPackAppliedFiles(saved, { workspaceRoot })).resolves.toMatchObject({ ok: true });

    const removed = await rollbackCapabilityPackAppliedFiles(saved, { workspaceRoot });

    expect(removed.installedRoot).toBe(applied.installedRoot);
    await expect(stat(applied.installedRoot)).rejects.toThrow();
  });

  it("refuses rollback paths outside the workspace skillpack root", async () => {
    const root = await tempRoot("rollback-guard");
    const workspaceRoot = await tempRoot("workspace-guard");
    const outsideRoot = await tempRoot("outside-guard");
    const outsideFile = path.join(outsideRoot, "keep.txt");
    await writeFile(outsideFile, "do not remove", "utf8");
    await writeSkill(
      root,
      "skills/guarded/SKILL.md",
      `---
name: guarded
description: Guard rollback roots.
---

# Guarded

Keep rollback bounded to the workspace.
`
    );
    const pack = await readCapabilityPackFromDirectory({ root, source: "local", sourceVersion: "git:guard001" });
    const plan = createCapabilityPackInstallPlan(
      pack,
      {
        provenanceVerified: true,
        permissionDiffReviewed: true,
        memorySeedDiffReviewed: true,
        doctorPassed: true,
        evalPassed: true,
        rollbackRef: "rollback-guard"
      },
      { requireProvenance: false }
    );
    const saved = await new FileCapabilityPackInstallStore(path.join(workspaceRoot, ".omega/skillpacks/installations.json")).save(
      createCapabilityPackInstallRecord({ pack, plan })
    );
    const maliciousRecord = {
      ...saved,
      rollback: {
        ...saved.rollback,
        installedRoot: outsideRoot
      }
    };

    await expect(rollbackCapabilityPackAppliedFiles(maliciousRecord, { workspaceRoot })).rejects.toThrow(
      /outside workspace skillpacks directory/
    );
    await expect(readFile(outsideFile, "utf8")).resolves.toBe("do not remove");
  });

  it("detects dirty applied roots before rollback removes them", async () => {
    const root = await tempRoot("dirty-applied-pack");
    const workspaceRoot = await tempRoot("dirty-workspace");
    await writeSkill(
      root,
      "skills/dirty-guard/SKILL.md",
      `---
name: dirty-guard
description: Detect dirty applied roots.
---

# Dirty Guard

Keep applied roots immutable after review.
`
    );
    const pack = await readCapabilityPackFromDirectory({ root, source: "operator-skills-pack", sourceVersion: "git:dirty001" });
    const plan = createCapabilityPackInstallPlan(pack, {
      provenanceVerified: true,
      permissionDiffReviewed: true,
      memorySeedDiffReviewed: true,
      doctorPassed: true,
      evalPassed: true,
      rollbackRef: "rollback-dirty-001"
    });
    const saved = await new FileCapabilityPackInstallStore(path.join(workspaceRoot, ".omega/skillpacks/installations.json")).save(
      createCapabilityPackInstallRecord({ pack, plan })
    );
    const applied = await applyCapabilityPackInstall(saved, { workspaceRoot });
    const skillPath = path.join(applied.installedRoot, "skills/operator-skills-pack-dirty-guard/SKILL.md");
    await writeFile(skillPath, "# Tampered\n", "utf8");

    const verification = await verifyCapabilityPackAppliedFiles(saved, { workspaceRoot });

    expect(verification.ok).toBe(false);
    expect(verification.issues.map((issue) => issue.code)).toEqual(expect.arrayContaining(["hash_mismatch", "root_digest_mismatch"]));
    await expect(rollbackCapabilityPackAppliedFiles(saved, { workspaceRoot })).rejects.toThrow(/dirty capability-pack applied root/);

    const forced = await rollbackCapabilityPackAppliedFiles(saved, { workspaceRoot, skipIntegrityCheck: true });
    expect(forced.verification?.ok).toBe(false);
    await expect(stat(applied.installedRoot)).rejects.toThrow();
  });

  it("keeps an append-only hash-linked mutation journal", async () => {
    const root = await tempRoot("journal-pack");
    const workspaceRoot = await tempRoot("journal-workspace");
    await writeSkill(
      root,
      "skills/journaled/SKILL.md",
      `---
name: journaled
description: Journal capability-pack mutations.
---

# Journaled

Record every reviewed mutation.
`
    );
    const pack = await readCapabilityPackFromDirectory({ root, source: "operator-skills-pack", sourceVersion: "git:journal001" });
    const plan = createCapabilityPackInstallPlan(pack, {
      provenanceVerified: true,
      permissionDiffReviewed: true,
      memorySeedDiffReviewed: true,
      doctorPassed: true,
      evalPassed: true,
      rollbackRef: "rollback-journal-001"
    });
    const saved = await new FileCapabilityPackInstallStore(path.join(workspaceRoot, ".omega/skillpacks/installations.json")).save(
      createCapabilityPackInstallRecord({ pack, plan })
    );
    const applied = await applyCapabilityPackInstall(saved, { workspaceRoot });
    const journalPath = path.join(workspaceRoot, ".omega/skillpacks/journal.jsonl");
    const journal = new FileCapabilityPackMutationJournal(journalPath);

    const installEntry = await journal.append({
      kind: "install_recorded",
      installId: saved.id,
      packId: saved.pack.id,
      sourceFingerprint: saved.pack.integrity.fingerprint,
      actor: "unit-test",
      payload: { status: saved.status }
    });
    const applyEntry = await journal.append({
      kind: "apply_completed",
      installId: saved.id,
      packId: saved.pack.id,
      sourceFingerprint: saved.pack.integrity.fingerprint,
      actor: "unit-test",
      payload: {
        installedRoot: applied.installedRoot,
        digest: applied.digest?.value ?? null
      }
    });

    expect(applyEntry.previousHash).toBe(installEntry.hash);
    await expect(journal.verify()).resolves.toMatchObject({
      ok: true,
      entries: [expect.objectContaining({ kind: "install_recorded" }), expect.objectContaining({ kind: "apply_completed" })]
    });

    const raw = await readFile(journalPath, "utf8");
    await writeFile(journalPath, raw.replace("apply_completed", "rollback_completed"), "utf8");

    const tampered = await journal.verify();
    expect(tampered.ok).toBe(false);
    expect(tampered.issues.map((issue) => issue.code)).toEqual(expect.arrayContaining(["hash_mismatch"]));
    await expect(
      journal.append({
        kind: "verify_completed",
        installId: saved.id,
        packId: saved.pack.id,
        payload: { ok: false }
      })
    ).rejects.toThrow(/corrupt capability-pack journal/);
  });

  it("fails closed on empty install store files", async () => {
    const root = await tempRoot("empty-store");
    const storePath = path.join(root, ".omega/skillpacks/installations.json");
    await mkdir(path.dirname(storePath), { recursive: true });
    await writeFile(storePath, "", "utf8");

    await expect(new FileCapabilityPackInstallStore(storePath).list()).rejects.toThrow();
  });

  it("keeps mutating brain skills pack-scoped until memory review", async () => {
    const root = await tempRoot("memory-pack");
    await writeSkill(
      root,
      "skills/media-ingest/SKILL.md",
      `---
name: media-ingest
version: 1.0.0
description: Ingest media into the brain.
tools:
  - search
  - put_page
  - add_link
mutating: true
writes_pages: true
writes_to:
  - concepts/
  - sources/
---

# Media Ingest Skill

Preserve raw source files and create brain pages.
`
    );

    const pack = await readCapabilityPackFromDirectory({ root, source: "memory-pack", sourceVersion: "git:memory-pack123" });

    // A memory write maps onto the memory tool that ships, `memory_remember`.
    expect(pack.permissionDiff.omegaToolNames).toEqual(expect.arrayContaining(["memory_search", "memory_remember"]));
    expect(pack.permissionDiff.memoryWritePaths).toEqual(["concepts/", "sources/"]);
    expect(pack.memorySeedDiff).toMatchObject({
      seeds: 0,
      directiveLikeSeeds: 0,
      packScopedUntilReviewed: true,
      potentialWritePaths: ["concepts/", "sources/"]
    });
    expect(createCapabilityPackInstallPlan(pack, { provenanceVerified: true }).gates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "memory_seed_diff_reviewed",
          passed: false
        })
      ])
    );
  });

  it("infers known source families and falls back to agent guide files", async () => {
    expect(inferCapabilityPackSource("/tmp/research/repos/personal-agent-pack")).toBe("personal-agent-pack");
    expect(inferCapabilityPackSource("/tmp/research/repos/expert-guidelines-pack")).toBe("expert-guidelines-pack");
    expect(inferCapabilityPackSource("/tmp/custom-pack")).toBe("local");

    const root = await tempRoot("custom-pack");
    await writeFile(
      path.join(root, "AGENTS.md"),
      "# Custom Agent Guide\n\nFollow local review rules.\n",
      "utf8"
    );

    const pack = await readCapabilityPackFromDirectory({ root, trustedLocal: true });
    expect(pack.source.kind).toBe("local");
    expect(pack.skills[0]?.manifest.name).toMatch(/^local\.omega-custom-pack-/);
    expect(pack.skills[0]?.frontmatterInferred).toBe(true);
    expect(pack.skills[0]?.manifest.metadata).toMatchObject({ frontmatterInferred: true });

    const trustedLocalPlan = createCapabilityPackInstallPlan(
      pack,
      {
        permissionDiffReviewed: true,
        memorySeedDiffReviewed: true,
        doctorPassed: true,
        evalPassed: true,
        rollbackRef: "rollback-local"
      },
      { trustLocalSources: true, requirePinnedSource: false }
    );
    expect(trustedLocalPlan.status).toBe("ready");
  });
});

async function tempRoot(name: string): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), `omega-${name}-`));
  tempRoots.push(root);
  return root;
}

async function writeSkill(root: string, relativePath: string, content: string): Promise<void> {
  const fullPath = path.join(root, relativePath);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content, "utf8");
}

describe("long capability pack front matter", () => {
  it("reads a value after many blanks in time that grows with its length", async () => {
    const root = await tempRoot("long-value");
    await expectGrowthWithLength(async (size) => {
      await writeSkill(root, "skills/long/SKILL.md", `---\nname: ${" ".repeat(size)}x\u2028y\n---\nbody`);
      await readCapabilityPackFromDirectory({ root, source: "local", trustedLocal: true });
    }, 2_000);
  }, 30_000);
});
