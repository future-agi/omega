// The skills and forge section of the MCP page: what `/skills` lists from a project's .omega/skills/
// folder, and what `/forge` reports with and without `--forge-tools`. The project holds one SKILL.md
// and one signed skill artifact. Run from the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/skills.ts
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHmacSkillSigner, defineSkill, defineSkillArtifact, permissionManifestFromSkill } from "@omega/core";
import { ChatSession, at, makeWorkspace, type ChatRecord, type Workspace } from "./chat-driver.ts";

export const SKILL_MD = "---\nname: triage\ndescription: Triage new issues by label.\n---\nLabel each new issue.\n";

/** A skill artifact with a permission manifest and an HMAC signature, as `omega skill verify` checks. */
export function signedArtifact() {
  const skill = defineSkill({
    name: "release-notes",
    version: "1.0.0",
    description: "Draft release notes from merged changes.",
    instructions: "List user-visible changes, newest first."
  });
  const permissions = permissionManifestFromSkill(skill);
  const provenance = createHmacSkillSigner({ key: "docs-signing-key" }).sign(skill, permissions);
  return defineSkillArtifact(skill, permissions, provenance);
}

function project(): Workspace {
  const ws = makeWorkspace({ files: { ".omega/skills/triage/SKILL.md": SKILL_MD } });
  mkdirSync(join(ws.project, ".omega", "skills"), { recursive: true });
  writeFileSync(join(ws.project, ".omega", "skills", "release-notes.json"), JSON.stringify(signedArtifact(), null, 2));
  return ws;
}

async function commands(ws: Workspace, args: string[], lines: string[]) {
  const chat = ChatSession.start(ws, args);
  try {
    const out: { line: string; record: ChatRecord }[] = [];
    for (const line of lines) out.push({ line, record: await chat.command(line) });
    return out;
  } finally {
    await chat.close();
  }
}

export async function main() {
  const ws = project();
  try {
    const plain = await commands(ws, ["--backend", "echo"], ["/skills", "/forge"]);
    const forging = await commands(ws, ["--backend", "echo", "--forge-tools"], ["/forge"]);
    return { plain, forging };
  } finally {
    ws.cleanup();
  }
}

interface SkillRow {
  readonly name: string;
  readonly path: string;
  readonly trust: string;
  readonly verification: { readonly ok: boolean; readonly blockedReason?: string };
  readonly activationPlan: { readonly activationSupportedNow: boolean; readonly unsupportedReason: string };
}

/** The lines the page prints. */
export function describe(run: Awaited<ReturnType<typeof main>>): string[] {
  const [skills, forgeOff] = run.plain.map((entry) => entry.record);
  const [forgeOn] = run.forging.map((entry) => entry.record);
  const rows = at(skills, "skills.inventory.rows") as SkillRow[];
  const out = ["$ omega chat"];
  rows.forEach((row, index) => {
    const lead = index === 0 ? "/skills " : "        ";
    const state = row.verification.ok ? "signature and permission manifest present" : row.verification.blockedReason;
    out.push(`${lead}${row.path}: ${state}`);
    out.push(`          activate from chat: ${row.activationPlan.activationSupportedNow}`);
  });
  out.push(`/forge  enabled ${at(forgeOff, "forge.enabled")}; ${at(forgeOff, "forge.howToEnable")}`);
  out.push("$ omega chat --forge-tools");
  out.push(`/forge  enabled ${at(forgeOn, "forge.enabled")}; tools ${(at(forgeOn, "forge.tools") as string[]).join(", ")}`);
  out.push(`        ${at(forgeOn, "forge.adoptionModel")}`);
  return out;
}

if (process.argv[1] === import.meta.filename) {
  for (const line of describe(await main())) console.log(line);
}
