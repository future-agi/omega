// MemoryOntologyEntityTypeSpec: how `patterns`, `cues`, `surfaceKinds` and declaration order decide
// a mention's type. Evidence is ranked, not added up: a pattern beats a cue beats a surface kind.
import { compileMemoryOntology, type MemoryOntologyEntityTypeSpec } from "@omega/memory";

const service: MemoryOntologyEntityTypeSpec = {
  id: "service",
  label: "Service",
  description: "A deployed service.",
  patterns: ["-svc$"], // (1)
  cues: ["deploy"] // (2)
};
const team: MemoryOntologyEntityTypeSpec = {
  id: "team",
  label: "Team",
  description: "A group of people.",
  cues: ["deploy", "on call"]
};
const file: MemoryOntologyEntityTypeSpec = {
  id: "file",
  label: "File",
  description: "A file in a repository.",
  surfaceKinds: ["path"] // (3)
};

export async function main() {
  const spec = { id: "ops", version: "1", relationTypes: [] };
  const serviceFirst = compileMemoryOntology({ ...spec, entityTypes: [service, team, file] });
  const teamFirst = compileMemoryOntology({ ...spec, entityTypes: [team, service, file] }); // (4)

  const context = "Atlas will deploy billing-svc tonight.";
  const type = (ontology: typeof serviceFirst, name: string, kind = "proper" as const) => {
    const at = context.indexOf(name);
    const { typeId, evidence } = ontology.typeMention({ name, kind, context, at });
    return `${typeId ?? "untyped"} (${evidence})`;
  };
  const far = `Atlas${" ".repeat(70)}deploy`; // (5)
  return {
    pattern: type(serviceFirst, "billing-svc"),
    cueServiceFirst: type(serviceFirst, "Atlas"),
    cueTeamFirst: type(teamFirst, "Atlas"),
    path: serviceFirst.typeMention({ name: "src/app.ts", kind: "path" }).typeId,
    noEvidence: serviceFirst.typeMention({ name: "Zeta", kind: "proper" }).typeId ?? "untyped",
    outsideWindow: serviceFirst.typeMention({ name: "Atlas", kind: "proper", context: far, at: 0 })
      .typeId ?? "untyped"
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
