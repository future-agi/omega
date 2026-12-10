// Metadata-only deploy eligibility: no bridge process or actual SDK is exercised here.
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkDeployProject } from "./project-check.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function project() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-check-python-activation-")));
  roots.push(root);
  return root;
}

describe("ordinary Python deploy activation", () => {
  it("admits a no-manifest Python candidate as foreign bridge eligibility not an init or ready agent", () => {
    const root = project();
    const text = `import synthetic_sdk\nopen(${JSON.stringify(path.join(root, "executed"))}, 'w').write('bad')\nraise RuntimeError('not imported')\n`;
    writeFileSync(path.join(root, "agent.py"), text);
    const result = checkDeployProject(root);
    expect(result).toMatchObject({ root, source: "foreign", bridge: true, entries: [], thirdPartyDependencies: [], stages: [], buildKey: false });
    expect(result.manifestPath).toBe(root);
    expect(readFileSync(path.join(root, "agent.py"), "utf8")).toBe(text);
    expect(readdirSync(root)).toEqual(["agent.py"]);
    expect(existsSync(path.join(root, "omega.studio.json"))).toBe(false);
    expect(existsSync(path.join(root, "executed"))).toBe(false);
  });

  it("admits a root LangGraph config and Node candidates while retaining the explicit-empty refusal", () => {
    const root = project();
    expect(() => checkDeployProject(root)).toThrow("nothing to deploy");
    writeFileSync(path.join(root, "agent.ts"), "throw Error('not executed');");
    expect(() => checkDeployProject(root)).not.toThrow();
    expect(checkDeployProject(root)).toMatchObject({ source: "foreign", bridge: true, entries: [] });
    writeFileSync(path.join(root, "agent.py"), "import synthetic_sdk\n");
    writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: "./agent.py:graph" } }));
    expect(checkDeployProject(root)).toMatchObject({ source: "foreign", bridge: true, entries: [] });
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [] }));
    expect(() => checkDeployProject(root)).toThrow("omega.studio.json lists no entries");
  });

  it("keeps native init and explicit bridge classifications unchanged", () => {
    const root = project();
    writeFileSync(path.join(root, "agent.py"), "import synthetic_sdk\n");
    writeFileSync(path.join(root, "omega.agent.json"), "{}");
    expect(checkDeployProject(root)).toMatchObject({ source: "init", entries: [{ id: "agent", kind: "agent" }] });
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], bridge: { command: ["python3", "agent.py"] } }));
    expect(checkDeployProject(root)).toMatchObject({ source: "manifest", bridge: true, entries: [] });
  });
});

describe("root LangGraph config in a deploy bundle", () => {
  it("refuses a root langgraph.json the bundle excludes before discovery reads it", async () => {
    const { discoverBundleProject } = await import("./project-bundle-source.js");
    const root = project();
    const config = path.join(root, "langgraph.json");
    writeFileSync(path.join(root, "agent.py"), "import synthetic_sdk\n");
    for (const text of [{ graphs: { agent: "./agent.py:graph" } }, { graphs: { agent: "./agent.py:graph" }, dependencies: ["."] }]) {
      writeFileSync(config, JSON.stringify(text));
      const excluded = (file: string): boolean => file === config;
      expect(() => discoverBundleProject(root, excluded), JSON.stringify(text)).toThrow("The project requires a file excluded from its bundle.");
    }
  });
});
