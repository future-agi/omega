// OmegaPrepareFrameworkOptions: whether the bundle becomes files (`files`) and whether those files are
// checked against the manifest (`check`).
import { agent, createOmega } from "@omega/core";

const support = agent({
  name: "Support",
  instructions: "Answer questions about the refund policy.",
  model: "openai:gpt-4o-mini"
});
const app = createOmega({ agents: [support] });

export async function main() {
  const checked = await app.prepareFramework({ name: "Desk" }); // (1)
  const unchecked = await app.prepareFramework({ name: "Desk", check: false });
  const inMemory = await app.prepareFramework({ name: "Desk", files: false }); // (2)

  let refused = "";
  try {
    await app.prepareFramework({ name: "Desk", files: false, check: true }); // (3)
  } catch (error) {
    refused = (error as Error).message;
  }

  const summary = (prepared: typeof checked) => ({
    files: prepared.files.length,
    manifest: prepared.manifest !== undefined,
    check: prepared.check?.passed,
    agents: prepared.bundle.agentSpecs.length
  });
  return {
    checked: summary(checked),
    unchecked: summary(unchecked),
    inMemory: summary(inMemory),
    refused
  };
}

if (process.argv[1] === import.meta.filename) await main();
