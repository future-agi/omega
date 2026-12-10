// OmegaPrepareFrameworkOptions: the bundle's identity (`id`, `name`, `description`, `version`,
// `metadata`).
import { agent, createOmega } from "@omega/core";

const support = agent({
  name: "Support",
  instructions: "Answer questions about the refund policy.",
  model: "openai:gpt-4o-mini"
});
const app = createOmega({ agents: [support] });

export async function main() {
  const named = await app.prepareFramework({ name: "Support Desk (EU)" }); // (1)

  const pinned = await app.prepareFramework({
    id: "support-eu", // (2)
    name: "Support Desk (EU)",
    description: "Refund answers for customers in the EU.",
    version: "2.1.0",
    metadata: { team: "support", ticket: "OPS-12" } // (3)
  });

  return { named: named.bundle, pinned: pinned.bundle, manifest: pinned.manifest?.content };
}

if (process.argv[1] === import.meta.filename) await main();
