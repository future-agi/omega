// FrameworkBundleFileOptions: where each file of the bundle goes, and whether a manifest is written.
import { agent, createOmega, type FrameworkBundleFileOptions } from "@omega/core";

const support = agent({
  name: "Support",
  instructions: "Answer questions about the refund policy.",
  model: "openai:gpt-4o-mini"
});
const app = createOmega({ agents: [support] });

export async function main() {
  const prepare = (files: FrameworkBundleFileOptions) =>
    app.prepareFramework({ name: "Support Desk", files });

  // {}: every path starts at the bundle root, and the manifest is omega.framework.json.
  const atRoot = await prepare({});
  // basePath: every path starts with it. Leading and trailing slashes are dropped.
  const underBase = await prepare({ basePath: "/dist/support-desk/" });
  // manifestPath: the manifest's own name, inside basePath.
  const renamed = await prepare({ basePath: "dist/support-desk", manifestPath: "bundle.json" });
  // includeManifest: false writes the other files only, so there is nothing to check them against.
  const bare = await prepare({ includeManifest: false });

  const paths = (prepared: typeof bare) => prepared.files.map((file) => file.path);
  return {
    atRoot: paths(atRoot),
    underBase: paths(underBase),
    renamed: paths(renamed),
    renamedManifest: renamed.manifest?.content,
    noManifest: { paths: paths(bare), manifest: bare.manifest },
    checked: bare.check !== undefined
  };
}

if (process.argv[1] === import.meta.filename) await main();
