// Tutorial "Give an agent skills, and keep only the ones that help", step 4: install a skill that
// comes from someone else only behind gates, each passed with your evidence: a version label, the
// exact files you reviewed, a permission review, checks that passed, and a rollback reference.
import {
  createCapabilityPackInstallPlan,
  readCapabilityPackFromDirectory,
  registerCapabilityPackSkills,
  SkillRegistry,
  type CapabilityPackInstallPlan,
  type CapabilityPackManifest
} from "@future-agi/omega-core";
import { SALES_ANALYTICS } from "./01-read-the-skill.ts";

/** Read the pack, labelled with the version you reviewed: here, an example commit. Nothing fetches it. */
export function readPinned(root: string) {
  return readCapabilityPackFromDirectory({ root, sourceVersion: "git:4f2a9c1" }); // (1)
}

/** What a reviewer signs off on after reading the files. */
export interface Review {
  readonly fingerprint: string;
  readonly tools: readonly string[];
}

export function review(pack: CapabilityPackManifest): Review {
  return { fingerprint: pack.integrity.fingerprint, tools: pack.permissionDiff.mappingAssumptions };
}

export const openGates = (plan: CapabilityPackInstallPlan) =>
  plan.gates.filter((gate) => gate.required && !gate.passed).map((gate) => gate.name);

/** Install the pack only when every gate passes. `admitted` is step 3's verdict on its skills. */
export async function install(root: string, reviewed: Review, admitted: boolean) {
  const pack = await readPinned(root);
  const whole = pack.skills.every((skill) => !skill.manifest.metadata?.instructionsTruncated);
  const plan = createCapabilityPackInstallPlan(pack, {
    provenanceVerified: pack.integrity.fingerprint === reviewed.fingerprint, // (1)
    permissionDiffReviewed: true, // (2)
    memorySeedDiffReviewed: true,
    doctorPassed: whole, // (3)
    evalPassed: admitted, // (4)
    rollbackRef: "skills@git:3e1d7b0" // (5)
  });
  if (plan.status !== "ready") return { plan };
  return { plan, skills: registerCapabilityPackSkills(new SkillRegistry(), pack, plan) };
}

export async function main(root = SALES_ANALYTICS, admitted = true) {
  const pack = await readPinned(root);
  const strict = createCapabilityPackInstallPlan(pack); // (1)
  console.log(`no evidence: ${strict.status}, gates open:`);
  for (const gate of openGates(strict)) console.log(`  ${gate}`);

  const reviewed = review(pack); // (2)
  console.log(`reviewed: ${pack.skills.length} skill, tool mapping ${reviewed.tools.join(", ")}`);
  const { plan, skills } = await install(root, reviewed, admitted);
  const names = skills?.list().map((skill) => skill.name).join(", ");
  console.log(`with evidence: ${plan.status}, installed ${names}`);
  return { reviewed, plan, skills };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
