// The capability packs section, as CI runs it: inspect a pack of two SKILL.md files, see the plan
// blocked, install it with the evidence each gate asks for, check and tamper with the applied files,
// and roll it back. Every command runs in a temporary directory with its own OMEGA_HOME.
import { cp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { omegaCli } from "../plugins/cli.ts";

export const PACK = fileURLToPath(new URL("./support-pack", import.meta.url));
export const SKILLS = [
  fileURLToPath(new URL("./support-pack/refunds/SKILL.md", import.meta.url)),
  fileURLToPath(new URL("./support-pack/escalations/SKILL.md", import.meta.url))
];

export async function main(dir: string) {
  await cp(PACK, join(dir, "support-pack"), { recursive: true });
  const omega = omegaCli(dir, join(dir, "home"));
  const packs = (...args: string[]) => omega(["capability-packs", ...args]);
  const pin = ["--source-version", "git:4f2a9c1"];

  const inspected = await packs("inspect", "support-pack", ...pin, "--json");
  const { id, skills, integrity, permissionDiff } = inspected.json.pack;
  console.log(`inspect: ${id}, ${skills} skills, risk ${permissionDiff.risk}`);
  console.log(`  tool mapping to review: ${permissionDiff.mappingAssumptions}`);
  const planned = await packs("plan", "support-pack", ...pin, "--json");
  const failed = planned.json.plan.gates.filter((gate: { passed: boolean }) => !gate.passed);
  console.log(`plan: ${planned.json.plan.status}; ${failed.length} gates open`);

  const installed = await packs(
    "install", "support-pack", ...pin,
    "--expected-fingerprint", integrity.fingerprint,
    "--permission-reviewed", "--memory-reviewed",
    "--run-doctor", "--doctor-command", "test -f refunds/SKILL.md",
    "--run-eval", "--eval-command", "grep -q refund refunds/SKILL.md",
    "--rollback-ref", "rollback:support-pack-1.1", "--apply", "--json"
  );
  const installId = installed.json.record.id;
  console.log(`install: exit ${installed.exit}, ${installed.json.record.status}`);
  console.log(`  applied files: ${installed.json.applied.files.length}`);
  const listed = await omega(["skill", "list", "--json"]);
  const names = listed.json.skills.map((skill: { name: string }) => skill.name).join(", ");
  console.log(`skill list: ${names}`);

  const clean = await packs("verify", installId, "--json");
  console.log(`verify: exit ${clean.exit}`);
  const applied = join(dir, ".omega/skillpacks", installId, "skills/local-refunds/skill.json");
  await writeFile(applied, "{}\n");
  const dirty = await packs("verify", installId, "--json");
  const codes = dirty.json.verification.issues.map((issue: { code: string }) => issue.code);
  console.log(`verify after an edit: exit ${dirty.exit}, ${codes.join(", ")}`);
  const refused = await packs("rollback", installId, "--apply");
  console.log(`rollback --apply: exit ${refused.exit}, refused`);
  const forced = await packs("rollback", installId, "--apply", "--force", "--json");
  console.log(`rollback --apply --force: exit ${forced.exit}, ${forced.json.record.status}`);
  const journal = await packs("journal", "--json");
  const { entries, attested } = journal.json.verification;
  const kinds = entries.map((entry: { kind: string }) => entry.kind).join(", ");
  console.log(`journal: exit ${journal.exit}, attested ${attested}`);
  console.log(`  ${kinds}`);
  return { inspected, planned, installed, listed, dirty, forced, journal };
}
