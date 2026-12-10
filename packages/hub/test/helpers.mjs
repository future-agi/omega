// Test helpers: a throwaway repository with entries copied from the fixtures.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));
export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** A temp repository root with `hub/` and the repository's prose rules. Call `cleanup()` after. */
export function tempRepo() {
  const root = mkdtempSync(path.join(tmpdir(), "omega-hub-test-"));
  mkdirSync(path.join(root, "hub"), { recursive: true });
  mkdirSync(path.join(root, "scripts", "docs", "gates"), { recursive: true });
  cpSync(path.join(REPO_ROOT, "scripts", "docs", "gates", "prose-rules.json"), path.join(root, "scripts", "docs", "gates", "prose-rules.json"));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** JSON merge patch: null deletes, objects merge, everything else replaces. */
export function mergePatch(target, patch) {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const out = target !== null && typeof target === "object" && !Array.isArray(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = mergePatch(out[key], value);
  }
  return out;
}

/** Copy the good fixture into `<root>/hub/<id>`, apply a case's manifest patch and files, return the folder. */
export function addEntry(root, id = "good", change = {}) {
  const dir = path.join(root, "hub", id);
  cpSync(path.join(FIXTURES, "good"), dir, { recursive: true });
  const manifestPath = path.join(dir, "omega.hub.json");
  const manifest = mergePatch({ ...JSON.parse(readFileSync(manifestPath, "utf8")), id }, change.manifest ?? {});
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  for (const [rel, content] of Object.entries(change.files ?? {})) {
    const file = path.join(dir, rel);
    if (content === null) rmSync(file, { force: true });
    else {
      const repeat = /^REPEAT:([\s\S]*):(\d+)$/.exec(content);
      writeFileSync(file, repeat ? repeat[1].repeat(Number(repeat[2])) : content);
    }
  }
  return dir;
}
