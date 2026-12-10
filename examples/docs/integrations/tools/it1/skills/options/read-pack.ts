// ReadCapabilityPackOptions: where the SKILL.md files are read from, how much of them is read, and
// what the pack records about its source.
import { readCapabilityPackFromDirectory } from "@omega/core";

export async function main(root: string) {
  const pinned = await readCapabilityPackFromDirectory({
    root, // (1)
    source: "operator-skills-pack", // (2)
    sourceVersion: "2026.09.1", // (3)
    repository: "https://git.example.com/acme/support-skills",
    provenance: { commit: "4f1c2ab" },
    trustedLocal: false,
    maxFiles: 1, // (4)
    maxInstructionBytes: 60 // (5)
  });
  const [skill] = pinned.skills;
  console.log(`pack ${pinned.id} ${pinned.version}: ${skill?.manifest.name}`);
  console.log(`instructions: ${JSON.stringify(skill?.manifest.instructions)}`);
  console.log(`truncated: ${skill?.manifest.metadata?.instructionsTruncated}`);

  const shallow = await readCapabilityPackFromDirectory({ root, maxDepth: 0 }).catch(
    (error: Error) => error.message.split(" under ")[0] // (6)
  );
  console.log(`maxDepth 0: ${typeof shallow === "string" ? shallow : "loaded"}`);
  return pinned;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? ".");
