import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { capabilityPacksCommand } from "./capability-packs-command.js";

/**
 * F-035: the fingerprint `inspect` prints covers the source version, so an `--expected-fingerprint`
 * only matches an `install` run with the same `--source-version`. The help must offer
 * `--source-version` on `inspect` and say so.
 */
describe("capability-packs help: --source-version and the fingerprint", () => {
  let omegaHome: string | undefined;
  let previousOmegaHome: string | undefined;

  beforeEach(async () => {
    // Keep the journal's off-site height record out of the developer's real ~/.omega.
    previousOmegaHome = process.env.OMEGA_HOME;
    omegaHome = await mkdtemp(path.join(tmpdir(), "omega-capability-packs-help-home-"));
    process.env.OMEGA_HOME = omegaHome;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (previousOmegaHome === undefined) {
      delete process.env.OMEGA_HOME;
    } else {
      process.env.OMEGA_HOME = previousOmegaHome;
    }
    if (omegaHome !== undefined) {
      await rm(omegaHome, { recursive: true, force: true });
    }
  });

  async function captureStdout(run: () => Promise<number>): Promise<{ code: number; text: string }> {
    let text = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    });
    try {
      const code = await run();
      return { code, text };
    } finally {
      spy.mockRestore();
    }
  }

  it("the inspect usage offers --source-version and the help says the fingerprint covers it", async () => {
    const { code, text } = await captureStdout(() => capabilityPacksCommand(["--help"]));
    expect(code).toBe(0);
    const inspectLine = text.split("\n").find((line) => line.includes("omega capability-packs inspect"));
    expect(inspectLine).toBeDefined();
    expect(inspectLine).toContain("[--source-version git:<sha>]");
    expect(text).toMatch(/fingerprint covers the source version/);
    expect(text).toMatch(/inspect run with the same --source-version/);
  });

  it("the fingerprint from inspect --source-version X is accepted by install --source-version X", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-capability-packs-fingerprint-"));
    try {
      const packRoot = path.join(tmp, "operator-skills-pack");
      await mkdir(path.join(packRoot, "skills/verification-skill"), { recursive: true });
      await writeFile(
        path.join(packRoot, "skills/verification-skill/SKILL.md"),
        `---
name: verification-skill
description: Verify capability pack fingerprints.
allowed-tools:
  - Read
triggers:
  - verify capability pack
---

# Verification Skill

Keep activation evidence visible.
`,
        "utf8"
      );
      const sourceVersion = "git:abc1234";
      const inspected = await captureStdout(() =>
        capabilityPacksCommand(["inspect", packRoot, "--source", "operator-skills-pack", "--source-version", sourceVersion, "--json"])
      );
      expect(inspected.code).toBe(0);
      const fingerprint = (JSON.parse(inspected.text) as { pack: { integrity: { fingerprint: string } } }).pack.integrity.fingerprint;
      expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);

      // Control: the fingerprint of the SAME pack inspected without --source-version is a different
      // value, which is why the help must tell operators to inspect with the install's --source-version.
      const unpinned = await captureStdout(() =>
        capabilityPacksCommand(["inspect", packRoot, "--source", "operator-skills-pack", "--json"])
      );
      const unpinnedFingerprint = (JSON.parse(unpinned.text) as { pack: { integrity: { fingerprint: string } } }).pack.integrity.fingerprint;
      expect(unpinnedFingerprint).not.toBe(fingerprint);

      const installed = await captureStdout(() =>
        capabilityPacksCommand([
          "install",
          packRoot,
          "--source",
          "operator-skills-pack",
          "--source-version",
          sourceVersion,
          "--expected-fingerprint",
          fingerprint,
          "--permission-reviewed",
          "--memory-reviewed",
          "--run-doctor",
          "--doctor-command",
          "true",
          "--run-eval",
          "--eval-command",
          "true",
          "--rollback-ref",
          sourceVersion,
          "--store",
          path.join(tmp, "installations.json"),
          "--journal",
          path.join(tmp, "journal.jsonl"),
          "--json"
        ])
      );
      expect(installed.code).toBe(0);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
