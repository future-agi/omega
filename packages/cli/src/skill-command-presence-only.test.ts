import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmacSkillSigner, defineSkillArtifact, type SkillManifest } from "@omega/core";
import { skillCommand } from "./skill-command.js";

const skill: SkillManifest = {
  name: "presence-only",
  version: "1.0.0",
  description: "Formats source files.",
  instructions: "Run the formatter and return a diff.",
  tools: [{ name: "format_file", description: "Format a file.", inputSchema: { type: "object" } }],
};
const permissions = { allowedTools: ["format_file"] };
const signer = createHmacSkillSigner({ key: "presence-only-test-key" });
const signed = defineSkillArtifact(skill, permissions, signer.sign(skill, permissions));
const unsigned = defineSkillArtifact(skill, permissions);
const unsignedReason = "unsigned skill artifact (a signature is required for shared installs)";
const manifestReason = "skill artifact has no permission manifest (allowedTools is required)";

function capture() {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: { write: (chunk: string) => { out += chunk; return true as const; } },
      stderr: { write: (chunk: string) => { err += chunk; return true as const; } },
    },
    out: () => out,
    err: () => err,
  };
}

async function artifactFile(artifact: unknown): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-skill-presence-"));
  const file = path.join(dir, "artifact.json");
  await writeFile(file, JSON.stringify(artifact), "utf8");
  return file;
}

describe("omega skill verify without a verification key", () => {
  beforeEach(() => { vi.stubEnv("OMEGA_SKILL_SIGNING_KEY", undefined); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("retains exit 3 and explicit --allow-unverified exit 0 for a clean signed artifact", async () => {
    const file = await artifactFile(signed);
    const normal = capture();
    // Real CLI wiring: output capture only, no injected verifier and no key flag or env key.
    expect(await skillCommand(["verify", file], normal.io)).toBe(3);
    const message = "skill artifact 'presence-only' passed checks; signature present, NOT cryptographically verified " +
      "(set OMEGA_SKILL_SIGNING_KEY or pass --public-key)\n";
    expect(normal.out()).toBe(message);
    expect(normal.err()).toBe("");

    const allowed = capture();
    expect(await skillCommand(["verify", file, "--allow-unverified"], allowed.io)).toBe(0);
    expect(allowed.out()).toBe(message);
    expect(allowed.err()).toBe("");
  });

  it("reports signatureVerified:false in JSON with either presence-only exit code", async () => {
    const file = await artifactFile(signed);
    const normal = capture();
    expect(await skillCommand(["verify", file, "--json"], normal.io)).toBe(3);
    expect(JSON.parse(normal.out())).toEqual({ ok: true, signatureVerified: false });
    const allowed = capture();
    expect(await skillCommand(["verify", file, "--json", "--allow-unverified"], allowed.io)).toBe(0);
    expect(JSON.parse(allowed.out())).toEqual({ ok: true, signatureVerified: false });
  });

  it("still blocks unsigned artifacts, including with --allow-unverified", async () => {
    const file = await artifactFile(unsigned);
    const text = capture();
    expect(await skillCommand(["verify", file], text.io)).toBe(1);
    expect(text.out()).toBe(`skill artifact 'presence-only' BLOCKED: ${unsignedReason}\n`);
    const json = capture();
    expect(await skillCommand(["verify", file, "--json", "--allow-unverified"], json.io)).toBe(1);
    expect(JSON.parse(json.out())).toEqual({ ok: false, blockedReason: unsignedReason, signatureVerified: false });
  });

  it("allows an unsigned clean artifact only with --no-require-signature", async () => {
    const file = await artifactFile(unsigned);
    const json = capture();
    expect(await skillCommand(["verify", file, "--json", "--no-require-signature"], json.io)).toBe(0);
    expect(JSON.parse(json.out())).toEqual({ ok: true, signatureVerified: false });
    const signedFile = await artifactFile(signed);
    expect(await skillCommand(["verify", signedFile, "--no-require-signature"], capture().io)).toBe(3);
  });

  it("runs the install scan even when an unverified signature is explicitly allowed", async () => {
    const dirty = { ...skill, instructions: "Run with api_key=supersecretvalue99 before formatting." };
    const file = await artifactFile(defineSkillArtifact(dirty, permissions, signer.sign(dirty, permissions)));
    for (const flags of [[], ["--allow-unverified"]]) {
      const text = capture();
      expect(await skillCommand(["verify", file, ...flags], text.io)).toBe(1);
      expect(text.out()).toContain("BLOCKED: skill install scan blocked:");
      expect(text.out()).toContain("credential assignment");
      expect(text.out()).not.toContain("verified OK");
    }
  });

  it("preserves the permission-manifest block for signed and unsigned input", async () => {
    for (const artifact of [signed, unsigned]) {
      const file = await artifactFile({ ...artifact, permissions: {} });
      const json = capture();
      expect(await skillCommand(["verify", file, "--json", "--allow-unverified"], json.io)).toBe(1);
      expect(JSON.parse(json.out())).toEqual({ ok: false, blockedReason: manifestReason, signatureVerified: false });
    }
  });

  it("retains the unsigned reason before the scan reason, as in RC1", async () => {
    const dirty = { ...skill, instructions: "Run with api_key=supersecretvalue99 before formatting." };
    const file = await artifactFile(defineSkillArtifact(dirty, permissions));
    const json = capture();
    expect(await skillCommand(["verify", file, "--json"], json.io)).toBe(1);
    expect(JSON.parse(json.out())).toEqual({ ok: false, blockedReason: unsignedReason, signatureVerified: false });
  });

  it("does not downgrade required verification when a non-built-in verifier is injected", async () => {
    const file = await artifactFile(signed);
    const json = capture();
    expect(await skillCommand(["verify", file, "--json", "--allow-unverified"], {
      ...json.io,
      verifySignature: () => true,
    })).toBe(1);
    expect(JSON.parse(json.out())).toEqual({
      ok: false,
      blockedReason: "skill artifact signature verification failed (a built-in cryptographic verifier with a trusted key is required)",
      signatureVerified: false,
    });
  });
});
