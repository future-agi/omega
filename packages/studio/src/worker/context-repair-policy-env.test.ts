// The project's own promoted context repair policies as the default for a Studio worker: the helper that names
// them in the worker's environment. Deterministic: temp-dir files only.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as policies from "./context-repair-policies.js";

function helper(): (env: NodeJS.ProcessEnv, root: string, warn?: (line: string) => void) => Readonly<Record<string, string>> {
  const fn: unknown = Reflect.get(policies, "studioProjectContextRepairPolicyEnv");
  if (typeof fn !== "function") throw new Error("studioProjectContextRepairPolicyEnv is missing.");
  return fn as never;
}

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function project(files: readonly string[], contents = "{}"): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-studio-policy-env-"));
  roots.push(root);
  await mkdir(path.join(root, ".omega"), { recursive: true });
  for (const file of files) await writeFile(path.join(root, ".omega", file), contents);
  return root;
}

describe("studioProjectContextRepairPolicyEnv", () => {
  it("names the project's .omega/context-repair-policy-records.json and .omega/contexts.json when the environment names no policy store", async () => {
    const root = await project(["context-repair-policy-records.json", "contexts.json"]);
    expect(helper()({}, root)).toEqual({
      OMEGA_STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE: path.join(root, ".omega", "context-repair-policy-records.json"),
      OMEGA_STUDIO_CONTEXT_STORE: path.join(root, ".omega", "contexts.json")
    });
  });

  it("names only the policy records without a contexts.json, and nothing without a policy record file", async () => {
    const only = await project(["context-repair-policy-records.json"]);
    expect(helper()({}, only)).toEqual({
      OMEGA_STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE: path.join(only, ".omega", "context-repair-policy-records.json")
    });
    expect(helper()({}, await project([]))).toEqual({});
  });

  it("keeps an explicit policy store, applies none for an empty value, and keeps an explicit context store", async () => {
    const root = await project(["context-repair-policy-records.json", "contexts.json"]);
    expect(helper()({ OMEGA_STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE: "/elsewhere.json" }, root)).toEqual({});
    expect(helper()({ OMEGA_STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE: "" }, root)).toEqual({});
    expect(helper()({ OMEGA_STUDIO_CONTEXT_STORE: "/c.json" }, root)).toEqual({
      OMEGA_STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE: path.join(root, ".omega", "context-repair-policy-records.json")
    });
  });

  it("names no policy and says so once when the policy records file cannot be parsed, without printing its contents", async () => {
    const root = await project(["context-repair-policy-records.json", "contexts.json"], "{ \"secret-token\": ");
    const lines: string[] = [];
    expect(helper()({}, root, (line) => lines.push(line))).toEqual({});
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Context repair policy records at \.omega\/context-repair-policy-records\.json could not be read \(.+\); no policy applied\.$/u);
    expect(lines[0]).not.toContain("secret-token");
    expect(lines[0]).not.toContain(root);
  });

  it("names no policy and says so once when the policy records path is not a readable file", async () => {
    const root = await project([]);
    await mkdir(path.join(root, ".omega", "context-repair-policy-records.json"));
    const lines: string[] = [];
    expect(helper()({}, root, (line) => lines.push(line))).toEqual({});
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("could not be read");
  });

  it("does not warn for a readable file, a missing file or an explicit policy store", async () => {
    const lines: string[] = [];
    const warn = (line: string) => lines.push(line);
    const good = await project(["context-repair-policy-records.json"]);
    expect(Object.keys(helper()({}, good, warn))).toHaveLength(1);
    expect(helper()({}, await project([]), warn)).toEqual({});
    const bad = await project(["context-repair-policy-records.json"], "{");
    expect(helper()({ OMEGA_STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE: "" }, bad, warn)).toEqual({});
    expect(lines).toEqual([]);
  });
});
