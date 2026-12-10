// The code behind "Package an agent as a framework bundle". Each `### Step` on the page includes one
// contiguous line range of this file, in page order.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { agent, createOmega } from "@omega/core";

// Step 1: register the agent on an app.
export const support = agent({
  name: "Support",
  instructions: "Answer questions about the refund policy in one or two sentences.",
  model: "openai:gpt-4o-mini"
});

export const app = createOmega({ agents: [support] });

// Step 2: prepare the bundle.
export function prepare() {
  return app.prepareFramework({
    name: "Support Desk", // (1)
    version: "1.0.0",
    cases: [
      { id: "gift-return", input: "Can I return a gift?", expectedOutputContains: "30 days" } // (2)
    ],
    files: { basePath: ".omega/framework/support-desk" } // (3)
  });
}

// Step 3: write the files.
export async function main(root = process.cwd()) {
  const prepared = await prepare();
  if (prepared.check?.passed !== true) throw new Error("The bundle failed its own check."); // (1)
  for (const file of prepared.files) {
    const target = join(root, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(file.content, null, 2)}\n`);
  }
  console.log(`wrote ${prepared.files.length} files; manifest: ${prepared.manifest?.path}`);
  return prepared;
}

if (process.argv[1] === import.meta.filename) await main();
