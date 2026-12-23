import { existsSync, statSync } from "node:fs";
import { parseStudioProjectManifest, STUDIO_PROJECT_MANIFEST_FILE } from "@omega/studio-protocol";
import path from "node:path";
import { discoverStudioProject } from "@omega/studio";
import { bundleSecretFiles, readBundleInput, requireBundleInput } from "./bundle-secret-files.js";

const isRelativePath = (value: string): boolean => /^(?:\.{1,2})[\\/]/u.test(value);

/** A credential is not a manifest, dependency input, executable, or env file for the image. */
export function discoverBundleProject(
  location: string, excluded: ReturnType<typeof bundleSecretFiles>, options?: Parameters<typeof discoverStudioProject>[1]
): ReturnType<typeof discoverStudioProject> {
  if (!excluded) return discoverStudioProject(location, options);
  const root = statSync(location).isFile() ? path.dirname(location) : location;
  function requireInput(file: string) {
    requireBundleInput(path.resolve(root, file), undefined, excluded);
  }
  // These inputs may be parsed or copied into a separate dependency-image build context.
  requireInput(location);
  for (const file of ["omega.studio.json", "langgraph.json", "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml",
    "yarn.lock", "pyproject.toml", "requirements.txt", "requirements.lock"]) requireInput(file);
  // Discovery and the CLI's project description can open a root langgraph.json and foreign-source
  // configs named by the manifest. Check those references before letting either reader see the file.
  const manifest = path.join(root, STUDIO_PROJECT_MANIFEST_FILE);
  if (existsSync(manifest)) {
    let parsed: ReturnType<typeof parseStudioProjectManifest>;
    const text = readBundleInput(manifest);
    try { parsed = parseStudioProjectManifest(JSON.parse(text)); }
    catch { return discoverStudioProject(location, options); } // preserve normal invalid-manifest diagnostics
    for (const ref of (Object.hasOwn(parsed, "foreignSources") ? parsed.foreignSources : undefined) ?? []) requireInput(ref.path);
  }
  const source = discoverStudioProject(location, options);
  if (Object.hasOwn(source, "env") && typeof source.env === "string") requireInput(source.env);
  for (const entry of source.declarations) {
    if (entry.type === "json") requireInput(entry.filePath);
    if (entry.type === "module") {
      requireInput(entry.modulePath);
      if (Object.hasOwn(entry, "env") && typeof entry.env === "string") requireInput(entry.env);
    }
  }
  for (const bridge of (Object.hasOwn(source, "bridges") ? source.bridges : undefined) ?? []) {
    const program = bridge.argv[0] ?? "";
    if (isRelativePath(program)) requireInput(path.resolve(bridge.cwd, program));
  }
  if (Object.hasOwn(source, "langgraphSelection") && source.langgraphSelection) {
    requireInput(source.langgraphSelection.config);
    requireInput(source.langgraphSelection.module);
  }
  for (const selection of (Object.hasOwn(source, "langgraphSelections") ? source.langgraphSelections : undefined) ?? []) requireInput(selection.module);
  if (Object.hasOwn(source, "langgraphHttpApp") && source.langgraphHttpApp) requireInput(source.langgraphHttpApp.module);
  return source;
}
