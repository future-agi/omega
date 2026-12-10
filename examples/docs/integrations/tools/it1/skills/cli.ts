// The script behind the Skills page's `omega skill` output block: it signs a skill artifact with
// HMAC and with Ed25519, then runs the checkout's built CLI in a fresh directory to verify them with
// and without a key. Each command and what it printed are printed.
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createEd25519SkillSigner, createHmacSkillSigner, defineSkillArtifact, permissionManifestFromSkill } from "@omega/core";
import { refunds } from "./options/skill-manifest.ts";

const CLI = fileURLToPath(new URL("../../../../../../packages/cli/dist/index.js", import.meta.url));
const DROPPED = /^(?:OMEGA_(?!STORE_KEY$)|GOOGLE_APPLICATION_CREDENTIALS$|.*_API_KEY$)/;
const KEY = "demo-signing-key";

export async function main(): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "omega-skill-cli-"));
  const permissions = permissionManifestFromSkill(refunds);
  const provenance = createHmacSkillSigner({ key: KEY }).sign(refunds, permissions);
  writeFileSync(join(dir, "refunds.artifact.json"), JSON.stringify(defineSkillArtifact(refunds, permissions, provenance)));
  // A publisher's Ed25519 key pair: the artifact carries the signature, the verifier holds only the public key.
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const published = createEd25519SkillSigner({ privateKey }).sign(refunds, permissions);
  writeFileSync(join(dir, "refunds.ed25519.json"), JSON.stringify(defineSkillArtifact(refunds, permissions, published)));
  writeFileSync(join(dir, "publisher.pub.pem"), publicKey.export({ type: "spki", format: "pem" }).toString());
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !DROPPED.test(key)) base[key] = value;
  Object.assign(base, { HOME: dir, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" });
  const runs: [string[], Record<string, string>][] = [
    [["skill", "verify", "refunds.artifact.json"], {}],
    [["skill", "verify", "refunds.artifact.json"], { OMEGA_SKILL_SIGNING_KEY: KEY }],
    [["skill", "verify", "refunds.artifact.json"], { OMEGA_SKILL_SIGNING_KEY: "another-key" }],
    [["skill", "verify", "refunds.ed25519.json", "--public-key", "publisher.pub.pem"], {}]
  ];
  const lines: string[] = [];
  try {
    for (const [args, extra] of runs) {
      const run = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env: { ...base, ...extra }, encoding: "utf8", timeout: 60_000 });
      const prefix = Object.keys(extra).length > 0 ? `OMEGA_SKILL_SIGNING_KEY=${extra.OMEGA_SKILL_SIGNING_KEY} ` : "";
      lines.push(`$ ${prefix}omega ${args.join(" ")}`, ...run.stdout.trimEnd().split("\n"), `(exit ${run.status})`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
