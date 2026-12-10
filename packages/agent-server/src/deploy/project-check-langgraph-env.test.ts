import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkDeployProject, DeployProjectError } from "./project-check.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function project(module: string, code: string, env: string | Record<string, string>) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-check-langgraph-env-")));
  roots.push(root);
  writeFileSync(path.join(root, module), code);
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: `./${module}:graph` }, env }));
  return root;
}

describe.each([
  ["JavaScript", "agent.mjs", "export const graph = {};\n"],
  ["TypeScript", "agent.ts", "export const graph = {};\n"]
])("%s LangGraph local deploy precheck", (_language, module, code) => {
  it.each([false, true])("refuses a dotenv path with the inline-map remedy (file present: %s)", (present) => {
    const root = project(module, code, "runtime.vars");
    if (present) writeFileSync(path.join(root, "runtime.vars"), "OPENAI_API_KEY=synthetic-deploy-value\n");
    expect(() => checkDeployProject(root)).toThrow(DeployProjectError);
    expect(() => checkDeployProject(root)).toThrow(expect.objectContaining({
      langgraphJson: true,
      message: 'langgraph.json env names the dotenv file runtime.vars, which a local Docker bundle does not carry (it may hold secrets), so the deployed graphs cannot start. Fix: replace "env": "runtime.vars" with an inline map that declares each name, for example "env": {"OPENAI_API_KEY": ""}, then pass the values with --env NAME=value or --secret NAME.'
    }));
    if (present) {
      expect(checkDeployProject(root, undefined, { bundleOnly: true })).toMatchObject({ source: "foreign", bridge: true });
      expect(checkDeployProject(root, undefined, { controlPlane: true })).toMatchObject({ source: "foreign", bridge: true });
    }
  });

  it("accepts an inline declaration with an empty value", () => {
    const root = project(module, code, { OPENAI_API_KEY: "" });
    expect(checkDeployProject(root)).toMatchObject({ source: "foreign", bridge: true });
  });
});

describe("Python LangGraph local deploy precheck", () => {
  it("keeps a dotenv path for the Python bridge, whose project env values the deploy sends as secrets", () => {
    const root = project("agent.py", "graph = None\n", "runtime.vars");
    writeFileSync(path.join(root, "runtime.vars"), "OPENAI_API_KEY=synthetic-deploy-value\n");
    expect(checkDeployProject(root)).toMatchObject({ source: "foreign", bridge: true });
  });
});
