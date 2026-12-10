// A top-level langgraph.json `webhooks` key (LangGraph Platform's webhook URL policy and templated delivery headers) is not
// applied by Omega, so a project that sets it is refused by name when it loads, for Python graphs as for JavaScript ones. It is
// never accepted and ignored, never left as a project that quietly does not run, and the refusal never echoes a value.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { describeLangGraph } from "../langgraph/config.js";
import { discoverStudioProject } from "./manifest.js";

const SENTINEL = "synthetic-webhooks-value-https://hooks.example.invalid/secret-path";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function project(graph: string, file: string, webhooks: unknown): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-webhooks-")));
  roots.push(root);
  writeFileSync(path.join(root, file), `throw new Error("metadata must not import")\n`);
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: graph }, webhooks }));
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }));
  return root;
}
function refusal(root: string): string {
  let error: unknown;
  try { discoverStudioProject(root); } catch (caught) { error = caught; }
  expect(error, "a project with a webhooks key must be refused when it loads, not accepted").toBeInstanceOf(Error);
  return (error as Error).message;
}
const SETTINGS = [{ url: { allowed_domains: [SENTINEL] }, headers: { "x-key": "${{ env.LG_WEBHOOK_KEY }}" }, env_prefix: "LG_WEBHOOK_" }, {}, { url: SENTINEL }];

describe("a top-level webhooks key is refused by name", () => {
  it.each(SETTINGS.map((value, index) => [index, value] as const))("a Python graph project that sets webhooks (variant %i) is refused, and the value is not echoed", (_index, value) => {
    const root = project("./graph.py:graph", "graph.py", value);
    const message = refusal(root);
    expect(message).toContain('sets "webhooks"');
    expect(message).toContain("which Omega does not apply");
    expect(message).not.toContain(SENTINEL);
    expect(message).not.toContain("LG_WEBHOOK_");
    expect(existsSync(path.join(root, "executed"))).toBe(false);
  });

  it("a JavaScript graph project that sets webhooks is refused the same way", () => {
    const root = project("./agent.mjs:selected", "agent.mjs", { url: SENTINEL });
    const message = refusal(root);
    expect(message).toContain("webhooks");
    expect(message).not.toContain(SENTINEL);
  });

  it("describeLangGraph refuses the key with the same fixed sentence for either language", () => {
    for (const graph of ["./graph.py:graph", "./agent.mjs:selected"]) {
      expect(() => describeLangGraph({ graphs: { agent: graph }, webhooks: { url: SENTINEL } }, "langgraph.json"))
        .toThrow('langgraph.json sets "webhooks": webhook settings, which Omega does not apply.');
    }
  });

  it("a Python project without webhooks still loads", () => {
    const root = project("./graph.py:graph", "graph.py", undefined);
    mkdirSync(path.join(root, "unused"));
    expect(() => discoverStudioProject(root)).not.toThrow();
  });
});
