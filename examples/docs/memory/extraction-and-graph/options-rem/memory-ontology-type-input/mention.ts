// MemoryOntologyTypeInput: what `typeMention` may look at. `name` and `kind` describe the mention;
// `context` and `at` say where it was found, which is where cue words are looked for.
import { compileMemoryOntology, type MemoryOntologyTypeInput } from "@omega/memory";

const ops = compileMemoryOntology({
  id: "ops",
  version: "1",
  relationTypes: [],
  entityTypes: [
    { id: "service", label: "Service", description: "A deployed service.", cues: ["deploy"] },
    { id: "file", label: "File", description: "A file in a repository.", surfaceKinds: ["path"] }
  ]
});
const note = `Atlas was renamed last spring.${" ".repeat(70)}Tonight we deploy Atlas again.`;

export async function main() {
  const type = (input: MemoryOntologyTypeInput) => {
    const { typeId, evidence } = ops.typeMention(input);
    return `${typeId ?? "untyped"} (${evidence})`;
  };
  const second = note.indexOf("Atlas", 1);
  return {
    noContext: type({ name: "Atlas", kind: "proper" }), // (1)
    firstMention: type({ name: "Atlas", kind: "proper", context: note }), // (2)
    secondMention: type({ name: "Atlas", kind: "proper", context: note, at: second }),
    asPath: type({ name: "src/atlas.ts", kind: "path" }), // (3)
    asProper: type({ name: "src/atlas.ts", kind: "proper" })
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
